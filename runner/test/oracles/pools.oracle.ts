/*
 * This oracle owns Threadbear's pool selection, limit reset timing, multi-runner
 * shared-pool translation, folder matching, and pool-list validity, checked on
 * the values returned by `pickInPool`, `nextLogin`, `blockedUntil`, `backAt`,
 * `parseResetIn`, `fromShared`, `toShared`, `readShared`, `poolForFolder`,
 * `defaultPools`, `readPools`, and `validatePools` in `src/pools.ts`.
 *
 * ```ts
 * pickInPool(pool, accounts, { provider: 'claude', now })
 * // → highest-priority eligible login (main before backup, soonest weekly reset, most room, prefer, pool order)
 * nextLogin(pool, accounts, { accountId, provider }, now, dryUntil)
 * // → same-provider main → same-provider backup → other-provider main → other-provider backup → roomWait
 * blockedUntil(account, now, 'Quota resets in UTC. Your limit will reset in 2 hours!')
 * // → max future exhausted main-window reset, else now + 2h (order-independent over usage.windows)
 * blockedUntil(claudeAccountWithAFullWeek, now, "You've hit your individual spend limit")
 * // → now + 30m, not the weekly reset days away
 * backAt(blockedAccount, now, dryUntil)
 * // → never undefined and never < dryUntil when dryUntil > now and not signedOut/planEnded
 * toShared(fromShared(shared, accounts, runnerId), shared, accounts, runnerId)
 * // → preserves every runner's accountIds order, backup map, pinned twins, and unseen pools/members
 * poolForFolder([{ id: 'work', title: 'Work', accountIds: ['a'], folders: ['', ' ~/dev/work '] }], ' ~/dev/work/app ', '/Users/alex')
 * // → work (ignores blank folders, trims & expands ~, whole-component deepest match, first pool on tie)
 * validatePools(defaultPools(accounts, notes, folders), accounts)
 * // → { pools } (never an error); readPools drops blank/empty/duplicate entries or falls back to defaultPools
 * ```
 *
 * Why does a no-op save on one runner drop another login or scramble order? When
 * two runners each sign two local config folders into the same `(provider, email)`,
 * or when another login sits between two remote pinned twins, collapsing by email
 * and rewriting into a flat stream of seen slots drops the saving runner's own
 * twin, overwrites remote `backup` overrides, and groups remote twins together.
 * Similarly, sorting exhausted windows with `Date.parse(y) - Date.parse(x)` yields
 * `NaN` whenever one exhausted window has no `resetsAt`, making `blockedUntil`
 * depend on array order and drop valid future resets.
 *
 * Five moving parts govern pools: eligibility and tiering (main vs backup,
 * weekly reset, room floor of 1%), limit timing (exhausted/holding main windows,
 * active `dryUntil`, relative reset-duration parsing), multi-runner identity
 * mapping (email vs `(runnerId, accountId)` pins and per-member backup flags),
 * canonical POSIX path containment (tilde expansion, trimming, segment depth),
 * and pool-list sanitization (unique non-blank ids/titles, non-empty deduplicated
 * `accountIds`, built-in fallback).
 *
 * Laws (Decision by Mike Cann (GitHub mikecann), 2026-12-08):
 * 1. For every pool and eligibility state, `pickInPool` and `nextLogin` never
 *    select an excluded, signed-out, plan-ended, blocked, or sub-1%-room login,
 *    and choose the highest tier (same-provider main, same-provider backup,
 *    other-provider main, other-provider backup) with deterministic tie-breaking
 *    and `roomWait` fallback.
 * 2. For every account, clock `now`, optional `dryUntil`, and error message,
 *    `blockedUntil` and `backAt` are invariant to `usage.windows` order;
 *    `blockedUntil` uses the maximum future reset of exhausted main windows,
 *    else the duration the message names, else 30 minutes for a Claude login
 *    whose message says "individual spend limit" (a cap no usage window
 *    measures, so the weekly reset says nothing about it), else the tightest
 *    main window's future reset, else 30 minutes;
 *    `backAt` on a blocked active account with `dryUntil > now` never returns
 *    `undefined` or `< dryUntil`; and `parseResetIn` accepts trailing `!` and
 *    non-duration `, ...` clauses and skips earlier non-duration `resets in`
 *    clauses while clamping positive durations to `[1m, 7d]`.
 * 3. For every multi-runner shared pool list and set of runners, `readShared`
 *    trims/lowercases emails and drops blank folders/icons and invalid members,
 *    and a no-op save by any runner preserves every runner's `fromShared`
 *    `accountIds` order, `backup` map, pinned twins (local and remote), and
 *    unseen members/pools.
 * 4. For every pool list, `cwd`, and `home`, `poolForFolder` trims `cwd` and
 *    folders, expands `~`, ignores blank folders and blank `cwd`, matches only
 *    whole path components, and picks the deepest match (first pool on tie).
 * 5. For every account list, notes, folders, and raw pool config, `defaultPools`
 *    always passes `validatePools`, and `readPools` returns only valid non-blank
 *    unique pools with deduplicated non-empty `accountIds` (or falls back to
 *    `defaultPools`).
 *
 * Each property builds an independent reference model from primitive-leaf
 * fast-check histories resolved into concrete plans, runs the real production
 * functions in the driver, and compares every observation with `differs`.
 *
 * Limits:
 * - Does not prescribe whether `pickInPool` stays on a healthy `current` login
 *   marked as backup when a main login of the same provider is also eligible.
 * - Does not prescribe whether `roomWait` skips a departing login whose usage
 *   reading still reports `loginOk`.
 * - Does not cover locale-dependent prose formatting in `limitWhy`, `roomWord`,
 *   `poolLine`, `findPool`, `standInFor`, or `sameEmailWarnings`.
 */

import path from 'node:path';
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import type { Observation, Verdict } from '@tanstack/oracles';
import type { Account, Pool, Provider, UsageWindow, UsageWindowKind } from '../../src/protocol.ts';
import type { PoolMember, SharedPool } from '../../src/pools.ts';
import {
  backAt,
  blockedUntil,
  defaultPools,
  fromShared,
  loginOk,
  memberOf,
  nextLogin,
  parseResetIn,
  pickInPool,
  poolForFolder,
  poolProviders,
  readPools,
  readShared,
  toShared,
  validatePools,
  weeklyReset,
} from '../../src/pools.ts';

// Independent contract constants (never imported at runtime from production).
const MODEL_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'cursor', 'opencode', 'grok', 'antigravity'];
const MODEL_PROVIDER_NAMES: Record<Provider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  grok: 'Grok',
  antigravity: 'Gemini',
};
const MODEL_ACP_ACCOUNT_IDS: readonly string[] = ['cursor-main', 'opencode-main', 'grok-main', 'antigravity-main'];
const MODEL_MIN_ROOM_PERCENT = 1;
const MODEL_UNKNOWN_WAIT_MS = 30 * 60_000;
const MODEL_WAIT_SLACK_MS = 60_000;
const MODEL_MIN_RESET_IN_MS = 60_000;
const MODEL_MAX_RESET_IN_MS = 7 * 24 * 3600_000;
// Fixed historical epoch (far from real Date.now()) so dropping `now` is always caught.
const BASE_NOW = Date.parse('2020-06-15T12:00:00.000Z');
const AUTHORITY = 'Decision by Mike Cann (GitHub mikecann), 2026-12-08';

function observationOf(observations: ReadonlyArray<Observation>, checkpoint: string): Observation | undefined {
  return observations.find((o) => o.checkpoint === checkpoint);
}

function modelBackupDefault(provider: Provider): boolean {
  return provider === 'grok' || provider === 'opencode';
}

function modelIsBackup(pool: Pool, account: Account): boolean {
  const override = pool.backup?.[account.id];
  return typeof override === 'boolean' ? override : modelBackupDefault(account.provider);
}

function modelMainWindows(a: Account): UsageWindow[] {
  return (a.usage?.windows ?? []).filter((w) => w.kind === 'five_hour' || w.kind === 'weekly');
}

function modelAccountRoom(a: Account): number | undefined {
  const main = modelMainWindows(a);
  if (main.length === 0) return undefined;
  return Math.min(...main.map((w) => w.remainingPercent));
}

function modelLoginOut(a: Account): boolean {
  return Boolean(a.usage?.blocked || a.signedOut || a.planEnded);
}

function modelLoginOk(a: Account): boolean {
  if (modelLoginOut(a)) return false;
  const room = modelAccountRoom(a);
  return room === undefined || room >= MODEL_MIN_ROOM_PERCENT;
}

function modelWeeklyReset(a: Account, now: number): number {
  const w = a.usage?.windows.find((x) => x.kind === 'weekly');
  const t = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
  return Number.isFinite(t) && t > now ? Math.round(t / 60_000) : Infinity;
}

function modelTightestFutureReset(a: Account, now: number): number | undefined {
  const main = modelMainWindows(a);
  if (main.length === 0) return undefined;
  const exhausted = main.filter((w) => w.remainingPercent < 1);
  if (exhausted.length > 0) {
    const future = exhausted
      .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
      .filter((t) => Number.isFinite(t) && t > now);
    return future.length > 0 ? Math.max(...future) : undefined;
  }
  const minPct = Math.min(...main.map((w) => w.remainingPercent));
  const tightest = main.filter((w) => w.remainingPercent === minPct);
  const future = tightest
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
    .filter((t) => Number.isFinite(t) && t > now);
  return future.length > 0 ? Math.max(...future) : undefined;
}

function modelBackAt(a: Account, now: number, dryUntil?: number): number | undefined {
  if (a.signedOut || a.planEnded) return undefined;
  const main = modelMainWindows(a);
  const holding = main.filter((w) => w.remainingPercent < MODEL_MIN_ROOM_PERCENT);
  const activeDry = a.usage?.blocked && dryUntil !== undefined && Number.isFinite(dryUntil) && dryUntil > now ? dryUntil : undefined;
  if (holding.length === 0) {
    if (!a.usage?.blocked) return undefined;
    if (activeDry !== undefined) return activeDry;
    return modelTightestFutureReset(a, now);
  }
  const futureTimes = holding
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
    .filter((t) => Number.isFinite(t) && t > now);
  if (activeDry !== undefined) {
    return Math.max(activeDry, ...futureTimes);
  }
  return futureTimes.length === holding.length ? Math.max(...futureTimes) : undefined;
}

// ============================================================================
// Law 1: Failover tier & eligibility (pickInPool / nextLogin)
// ============================================================================

type FailoverAccountSpec = {
  providerIdx: number;
  backupOverride: 'default' | 'true' | 'false';
  signedOut: boolean;
  planEnded: boolean;
  hasUsage: boolean;
  blocked: boolean;
  fivePct: number | undefined;
  fiveResetDeltaMins: number | undefined;
  weekPct: number | undefined;
  weekResetDeltaMins: number | undefined;
  extraWindowPct: number | undefined;
  dryDeltaMins: number | undefined;
  inPool: boolean;
};

type FailoverHistory = {
  nowOffsetMins: number;
  accounts: FailoverAccountSpec[];
  queryProviderIdx: number;
  currentIdx: number | undefined;
  preferIdx: number | undefined;
  excludeMask: number;
  threadIdx: number;
  poolExtraMissingId: boolean;
  useFractionalFloor: boolean;
  hasBackupObj: boolean;
};

type FailoverPlan = {
  now: number;
  pool: Pool;
  accounts: Account[];
  pickOpts: { provider: Provider; exclude?: string[]; current?: string; prefer?: string; now: number };
  nextAccounts: Account[];
  liveThreadEligible: boolean;
  thread: { accountId: string; provider: Provider };
  dryMap: Record<string, number>;
};

const failoverAccountSpecArb: fc.Arbitrary<FailoverAccountSpec> = fc.record({
  providerIdx: fc.integer({ min: 0, max: MODEL_PROVIDERS.length - 1 }),
  backupOverride: fc.constantFrom('default' as const, 'true' as const, 'false' as const),
  signedOut: fc.boolean(),
  planEnded: fc.boolean(),
  hasUsage: fc.boolean(),
  blocked: fc.boolean(),
  fivePct: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
  fiveResetDeltaMins: fc.option(fc.integer({ min: -120, max: 600 }), { nil: undefined }),
  weekPct: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
  weekResetDeltaMins: fc.option(fc.integer({ min: -120, max: 10_080 }), { nil: undefined }),
  extraWindowPct: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
  dryDeltaMins: fc.option(fc.integer({ min: -60, max: 600 }), { nil: undefined }),
  inPool: fc.boolean(),
});

const failoverHistoryArb: fc.Arbitrary<FailoverHistory> = fc.record({
  nowOffsetMins: fc.integer({ min: 0, max: 10_000 }),
  accounts: fc.array(failoverAccountSpecArb, { minLength: 1, maxLength: 6 }),
  queryProviderIdx: fc.integer({ min: 0, max: MODEL_PROVIDERS.length - 1 }),
  currentIdx: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
  preferIdx: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
  excludeMask: fc.integer({ min: 0, max: 63 }),
  threadIdx: fc.integer({ min: 0, max: 5 }),
  poolExtraMissingId: fc.boolean(),
  useFractionalFloor: fc.boolean(),
  hasBackupObj: fc.boolean(),
});

function resolveFailover(h: FailoverHistory): FailoverPlan {
  const now = BASE_NOW + h.nowOffsetMins * 60_000;
  const iso = (deltaMins: number) => new Date(now + deltaMins * 60_000).toISOString();
  const accounts: Account[] = [];
  const poolIds: string[] = [];
  const backup: Record<string, boolean> = {};
  const dryMap: Record<string, number> = {};

  for (let i = 0; i < h.accounts.length; i++) {
    const spec = h.accounts[i]!;
    const provider = MODEL_PROVIDERS[spec.providerIdx]!;
    const id = `acct-${i}`;
    const windows: UsageWindow[] = [];
    if (spec.hasUsage) {
      if (spec.fivePct !== undefined) {
        const pct = h.useFractionalFloor && spec.fivePct === 0 ? 0.5 : spec.fivePct;
        windows.push({
          kind: 'five_hour',
          title: '5-hour',
          remainingPercent: pct,
          ...(spec.fiveResetDeltaMins !== undefined ? { resetsAt: iso(spec.fiveResetDeltaMins) } : {}),
        });
      }
      if (spec.weekPct !== undefined) {
        const pct = h.useFractionalFloor && spec.weekPct === 0 ? 0.9 : spec.weekPct;
        windows.push({
          kind: 'weekly',
          title: 'Weekly',
          remainingPercent: pct,
          ...(spec.weekResetDeltaMins !== undefined ? { resetsAt: iso(spec.weekResetDeltaMins) } : {}),
        });
      }
      if (spec.extraWindowPct !== undefined) {
        windows.push({
          kind: 'daily',
          title: 'Daily',
          remainingPercent: spec.extraWindowPct,
          resetsAt: iso(120),
        });
      }
    }
    const acct: Account = {
      id,
      provider,
      title: `${id}@example.com`,
      configDir: `/tmp/${id}`,
      ...(spec.signedOut ? { signedOut: true } : {}),
      ...(spec.planEnded ? { planEnded: true } : {}),
      ...(spec.hasUsage || spec.blocked
        ? {
            usage: {
              windows,
              readAt: new Date(now).toISOString(),
              source: 'live',
              ...(spec.blocked ? { blocked: true } : {}),
            },
          }
        : {}),
    };
    accounts.push(acct);
    if (spec.inPool) {
      poolIds.push(id);
      if (spec.backupOverride === 'true') backup[id] = true;
      else if (spec.backupOverride === 'false') backup[id] = false;
    }
    if (spec.dryDeltaMins !== undefined) {
      dryMap[id] = now + spec.dryDeltaMins * 60_000;
    }
  }

  if (poolIds.length === 0) {
    const first = h.accounts[0]!;
    poolIds.push('acct-0');
    if (first.backupOverride === 'true') backup['acct-0'] = true;
    else if (first.backupOverride === 'false') backup['acct-0'] = false;
  }
  if (h.poolExtraMissingId) {
    poolIds.push('ghost-missing');
  }

  const pool: Pool = {
    id: 'test-pool',
    title: 'Test Pool',
    accountIds: poolIds,
    ...(Object.keys(backup).length > 0 || h.hasBackupObj ? { backup } : {}),
  };

  const queryProvider = MODEL_PROVIDERS[h.queryProviderIdx]!;
  const exclude: string[] = [];
  for (let i = 0; i < accounts.length; i++) {
    if ((h.excludeMask & (1 << i)) !== 0) exclude.push(`acct-${i}`);
  }
  const prefer = h.preferIdx !== undefined && h.preferIdx < accounts.length ? `acct-${h.preferIdx}` : undefined;
  let current = h.currentIdx !== undefined && h.currentIdx < accounts.length ? `acct-${h.currentIdx}` : undefined;

  // Documented limit: do not prescribe whether pickInPool stays on a healthy
  // backup `current` when a main login of the same provider is also eligible.
  if (current !== undefined) {
    const currAcct = accounts.find((a) => a.id === current);
    if (currAcct && pool.accountIds.includes(currAcct.id) && currAcct.provider === queryProvider && !exclude.includes(currAcct.id)) {
      const currIsBackup = modelIsBackup(pool, currAcct);
      const hasHealthyMain = pool.accountIds.some((pid) => {
        const a = accounts.find((x) => x.id === pid);
        return a !== undefined && a.provider === queryProvider && !exclude.includes(a.id) && !modelIsBackup(pool, a) && modelLoginOk(a);
      });
      if (currIsBackup && modelLoginOk(currAcct) && hasHealthyMain) {
        current = undefined;
      }
    }
  }

  const threadIdx = h.threadIdx % accounts.length;
  const threadAcct = accounts[threadIdx]!;
  // When another login in the pool IS eligible, we can also check nextLogin with
  // the unblocked `accounts` so exclude: [thread.accountId] is exercised even when
  // the departing login's reading still looks healthy (no roomWait involved).
  const anotherEligible = pool.accountIds.some((pid) => {
    if (pid === threadAcct.id) return false;
    const a = accounts.find((x) => x.id === pid);
    return a !== undefined && modelLoginOk(a);
  });
  // Documented limit: when falling through to roomWait, the departing login is
  // marked blocked so roomWait does not encounter a stale loginOk departing login.
  const nextAccounts = accounts.map((a) =>
    a.id === threadAcct.id
      ? {
          ...a,
          usage: {
            windows: a.usage?.windows ?? [],
            readAt: a.usage?.readAt ?? new Date(now).toISOString(),
            source: a.usage?.source ?? ('live' as const),
            blocked: true,
          },
        }
      : a,
  );

  return {
    now,
    pool,
    accounts,
    pickOpts: {
      provider: queryProvider,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(current !== undefined ? { current } : {}),
      ...(prefer !== undefined ? { prefer } : {}),
      now,
    },
    nextAccounts,
    liveThreadEligible: anotherEligible,
    thread: { accountId: threadAcct.id, provider: threadAcct.provider },
    dryMap,
  };
}

function modelPickFromCandidates(
  candidates: Account[],
  opts: { provider: Provider; exclude?: string[]; current?: string; prefer?: string; now: number },
): string | undefined {
  const members = candidates.filter((a) => a.provider === opts.provider && !(opts.exclude ?? []).includes(a.id));
  const current = members.find((a) => a.id === opts.current);
  if (current && modelLoginOk(current)) return current.id;
  const preferred = members.find((a) => a.id === opts.prefer && !modelLoginOut(a));
  if (preferred && modelAccountRoom(preferred) === undefined) return preferred.id;

  const knownEligible = members.filter((a) => {
    if (modelLoginOut(a)) return false;
    const room = modelAccountRoom(a);
    return room !== undefined && room >= MODEL_MIN_ROOM_PERCENT;
  });
  if (knownEligible.length > 0) {
    let best = knownEligible[0]!;
    for (let i = 1; i < knownEligible.length; i++) {
      const a = knownEligible[i]!;
      const aReset = modelWeeklyReset(a, opts.now);
      const bReset = modelWeeklyReset(best, opts.now);
      const aRoom = modelAccountRoom(a)!;
      const bRoom = modelAccountRoom(best)!;
      const isBetter =
        aReset < bReset ||
        (aReset === bReset && (aRoom > bRoom || (aRoom === bRoom && a.id === opts.prefer && best.id !== opts.prefer)));
      if (isBetter) best = a;
    }
    return best.id;
  }
  return members.find((a) => !modelLoginOut(a) && modelAccountRoom(a) === undefined)?.id;
}

function modelPickInPool(plan: FailoverPlan): string | undefined {
  const members = plan.pool.accountIds
    .map((id) => plan.accounts.find((a) => a.id === id))
    .filter((a): a is Account => a !== undefined);
  const mains = members.filter((a) => !modelIsBackup(plan.pool, a));
  const backups = members.filter((a) => modelIsBackup(plan.pool, a));
  return modelPickFromCandidates(mains, plan.pickOpts) ?? modelPickFromCandidates(backups, plan.pickOpts);
}

function modelPoolProviders(pool: Pool, accounts: Account[]): Provider[] {
  const out: Provider[] = [];
  for (const id of pool.accountIds) {
    const a = accounts.find((x) => x.id === id);
    if (a && !out.includes(a.provider)) out.push(a.provider);
  }
  return out;
}

type ExpectedNextLogin = { accountId: string; provider: Provider } | { waitUntil: string; accountId?: string };

function modelNextLogin(plan: FailoverPlan, accounts: Account[]): ExpectedNextLogin {
  const members = plan.pool.accountIds
    .map((id) => accounts.find((a) => a.id === id))
    .filter((a): a is Account => a !== undefined);
  const mains = members.filter((a) => !modelIsBackup(plan.pool, a));
  const backups = members.filter((a) => modelIsBackup(plan.pool, a));

  const sameMain = modelPickFromCandidates(mains, {
    provider: plan.thread.provider,
    exclude: [plan.thread.accountId],
    now: plan.now,
  });
  if (sameMain) return { accountId: sameMain, provider: plan.thread.provider };

  const sameBackup = modelPickFromCandidates(backups, {
    provider: plan.thread.provider,
    exclude: [plan.thread.accountId],
    now: plan.now,
  });
  if (sameBackup) return { accountId: sameBackup, provider: plan.thread.provider };

  for (const tier of [mains, backups]) {
    for (const provider of modelPoolProviders(plan.pool, tier).filter((p) => p !== plan.thread.provider)) {
      const picked = modelPickFromCandidates(tier, { provider, now: plan.now });
      if (picked) return { accountId: picked, provider };
    }
  }

  let first: { at: number; id: string } | undefined;
  for (const a of members) {
    const at = modelBackAt(a, plan.now, plan.dryMap[a.id]);
    if (at !== undefined && (!first || at < first.at)) {
      first = { at, id: a.id };
    }
  }
  if (!first) return { waitUntil: new Date(plan.now + MODEL_UNKNOWN_WAIT_MS).toISOString() };
  return { waitUntil: new Date(first.at + MODEL_WAIT_SLACK_MS).toISOString(), accountId: first.id };
}

function makeSimpleAccountSpec(overrides: Partial<FailoverAccountSpec> = {}): FailoverAccountSpec {
  return {
    providerIdx: 0,
    backupOverride: 'default',
    signedOut: false,
    planEnded: false,
    hasUsage: true,
    blocked: false,
    fivePct: 80,
    fiveResetDeltaMins: 120,
    weekPct: 80,
    weekResetDeltaMins: 1440,
    extraWindowPct: undefined,
    dryDeltaMins: undefined,
    inPool: true,
    ...overrides,
  };
}

// Fixed far-future / far-past probe accounts for pickInPool default-now (Date.now()) check.
const DEFAULT_NOW_POOL: Pool = { id: 'default-now', title: 'DefaultNow', accountIds: ['past', 'later', 'sooner'] };
const DEFAULT_NOW_ACCOUNTS: Account[] = [
  {
    id: 'past',
    provider: 'claude',
    title: 'past',
    configDir: '/tmp/past',
    usage: {
      windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 90, resetsAt: '2000-01-01T00:00:00.000Z' }],
      readAt: '2000-01-01T00:00:00.000Z',
      source: 'live',
    },
  },
  {
    id: 'later',
    provider: 'claude',
    title: 'later',
    configDir: '/tmp/later',
    usage: {
      windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 90, resetsAt: '2099-01-01T00:00:00.000Z' }],
      readAt: '2020-01-01T00:00:00.000Z',
      source: 'live',
    },
  },
  {
    id: 'sooner',
    provider: 'claude',
    title: 'sooner',
    configDir: '/tmp/sooner',
    usage: {
      windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 20, resetsAt: '2098-01-01T00:00:00.000Z' }],
      readAt: '2020-01-01T00:00:00.000Z',
      source: 'live',
    },
  },
];

oracleProperty({
  id: 'pools-failover-tier-and-eligibility',
  owns: ['src/pools.ts#pickInPool', 'src/pools.ts#nextLogin'],
  law: {
    statement:
      'For every pool and eligibility state, pickInPool and nextLogin never pick an excluded, signed-out, plan-ended, blocked, or sub-1%-room login; pickInPool respects main-before-backup, healthy current stickiness, soonest future weekly reset, highest room, prefer, and unknown-room fallback; and nextLogin picks same-provider main, same-provider backup, other-provider main in pool order, other-provider backup in pool order, else roomWait.',
    authority: `runner/src/pools.ts, runner/test/unit/pools.test.ts, and ${AUTHORITY}`,
    limits:
      'Does not prescribe healthy backup current stickiness when a same-provider main login is also eligible, nor roomWait behavior when the departing login still has a stale loginOk reading.',
  },
  histories: {
    arbitrary: failoverHistoryArb,
    runs: 80,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      'same-provider-main',
      'same-provider-backup',
      'other-provider-main',
      'other-provider-backup',
      'wait-known-reset',
      'wait-unknown',
      'weekly-reset-tiebreak',
      'weekly-reset-order-and-prefer-tie',
      'current-sticky',
      'prefer-unknown-room',
      'ineligible-excluded',
    ],
    constructed: [
      {
        // Includes a healthy same-provider backup with BETTER reset/room AND a healthy departing login
        // so both main-over-backup filtering and exclude:[thread.accountId] are directly exercised.
        name: 'same-provider-main',
        enters: ['same-provider-main'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: undefined,
          excludeMask: 1 << 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 99, weekPct: 99, weekResetDeltaMins: 10 }),
            makeSimpleAccountSpec({ providerIdx: 0, backupOverride: 'true', fivePct: 95, weekPct: 95, weekResetDeltaMins: 20 }),
            makeSimpleAccountSpec({ providerIdx: 1, fivePct: 95, weekPct: 95 }),
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 1, weekPct: 1, weekResetDeltaMins: 500 }),
          ],
        }),
      },
      {
        name: 'same-provider-backup',
        enters: ['same-provider-backup'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: undefined,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, blocked: true, fivePct: 0 }),
            makeSimpleAccountSpec({ providerIdx: 0, backupOverride: 'true', fivePct: 35, weekPct: 35 }),
            makeSimpleAccountSpec({ providerIdx: 1, fivePct: 90, weekPct: 90 }),
          ],
        }),
      },
      {
        // Two healthy other-provider mains (codex then cursor) after grok backup to verify pool order.
        name: 'other-provider-main',
        enters: ['other-provider-main'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: undefined,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, blocked: true, fivePct: 0 }),
            makeSimpleAccountSpec({ providerIdx: 4, fivePct: 90, weekPct: 90 }), // grok = default backup
            makeSimpleAccountSpec({ providerIdx: 1, fivePct: 50, weekPct: 50, weekResetDeltaMins: 500 }), // codex = main 1
            makeSimpleAccountSpec({ providerIdx: 1, fivePct: 20, weekPct: 20, weekResetDeltaMins: 100 }), // codex = main 2 (sooner)
            makeSimpleAccountSpec({ providerIdx: 2, fivePct: 99, weekPct: 99 }), // cursor = main
          ],
        }),
      },
      {
        name: 'other-provider-backup',
        enters: ['other-provider-backup'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: undefined,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, blocked: true, fivePct: 0 }),
            makeSimpleAccountSpec({ providerIdx: 1, signedOut: true, fivePct: 80 }),
            makeSimpleAccountSpec({ providerIdx: 3, hasUsage: false }), // opencode = default backup, unknown room
            makeSimpleAccountSpec({ providerIdx: 4, fivePct: 70, weekPct: 70 }), // grok = default backup
          ],
        }),
      },
      {
        // Two logins with the exact same earliest backAt (45m) to pin first-wins tie-break in roomWait.
        name: 'wait-known-reset',
        enters: ['wait-known-reset'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: undefined,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, blocked: true, fivePct: 0, fiveResetDeltaMins: 180, weekPct: 50 }),
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 0, fiveResetDeltaMins: 45, weekPct: 50 }),
            makeSimpleAccountSpec({ providerIdx: 1, blocked: true, hasUsage: false, dryDeltaMins: 45 }),
          ],
        }),
      },
      {
        name: 'wait-unknown',
        enters: ['wait-unknown'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: undefined,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, blocked: true, hasUsage: false, dryDeltaMins: undefined }),
            makeSimpleAccountSpec({ providerIdx: 1, signedOut: true, fivePct: 0, fiveResetDeltaMins: 30 }),
            makeSimpleAccountSpec({ providerIdx: 2, planEnded: true, fivePct: 0, fiveResetDeltaMins: 15 }),
          ],
        }),
      },
      {
        // Exercises past reset, reset === now, missing weekly window, prefer with known room losing to sooner reset, and equal-minute tie.
        name: 'weekly-reset-tiebreak',
        enters: ['weekly-reset-tiebreak'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: 0,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 95, weekPct: 90, weekResetDeltaMins: -60 }), // past reset -> Infinity, preferred with known room!
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 95, weekPct: 90, weekResetDeltaMins: 0 }), // exact now -> Infinity!
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 95, weekPct: undefined, weekResetDeltaMins: undefined }), // no weekly window!
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 80, weekPct: 80, weekResetDeltaMins: 300 }), // winner is NOT last!
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 60, weekPct: 60, weekResetDeltaMins: 300 }), // same reset, lower room
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 99, weekPct: 99, weekResetDeltaMins: 500 }), // later reset, higher room
          ],
        }),
      },
      {
        // Winner is in the middle with prefer breaking an exact (reset, room) tie before a trailing equal candidate.
        name: 'weekly-reset-order-and-prefer-tie',
        enters: ['weekly-reset-order-and-prefer-tie'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: 1,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 70, weekPct: 70, weekResetDeltaMins: 200 }),
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 70, weekPct: 70, weekResetDeltaMins: 200 }), // prefer wins!
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 70, weekPct: 70, weekResetDeltaMins: 200 }), // trailing equal, not prefer
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 95, weekPct: 95, weekResetDeltaMins: 400 }), // later reset, higher room
          ],
        }),
      },
      {
        name: 'current-sticky',
        enters: ['current-sticky'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: 0,
          preferIdx: 1,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 1, weekPct: 1, weekResetDeltaMins: 5000 }), // exact 1% floor stays OK!
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 95, weekPct: 95, weekResetDeltaMins: 100 }),
          ],
        }),
      },
      {
        name: 'prefer-unknown-room',
        enters: ['prefer-unknown-room'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: undefined,
          preferIdx: 1,
          excludeMask: 0,
          useFractionalFloor: false,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 80, weekPct: 80, weekResetDeltaMins: 200 }),
            makeSimpleAccountSpec({ providerIdx: 0, hasUsage: false }),
          ],
        }),
      },
      {
        name: 'ineligible-excluded',
        enters: ['ineligible-excluded'],
        build: (base): FailoverHistory => ({
          ...base,
          queryProviderIdx: 0,
          threadIdx: 0,
          currentIdx: 0,
          preferIdx: 1,
          excludeMask: 1 << 4,
          useFractionalFloor: true,
          accounts: [
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 0, weekPct: 50 }), // 0.5% < 1%
            makeSimpleAccountSpec({ providerIdx: 0, signedOut: true, fivePct: 90 }),
            makeSimpleAccountSpec({ providerIdx: 0, planEnded: true, fivePct: 90 }),
            makeSimpleAccountSpec({ providerIdx: 0, blocked: true, fivePct: 90 }),
            makeSimpleAccountSpec({ providerIdx: 0, fivePct: 90, weekPct: 90 }), // excluded
          ],
        }),
      },
    ],
  },
  resolve: resolveFailover,
  model: (plan) => ({
    loginOks: plan.accounts.map((a) => modelLoginOk(a)),
    weeklyResets: plan.accounts.map((a) => modelWeeklyReset(a, plan.now)),
    providers: modelPoolProviders(plan.pool, plan.accounts),
    picked: modelPickInPool(plan),
    pickedDefaultNow: 'sooner',
    next: modelNextLogin(plan, plan.nextAccounts),
    nextLive: plan.liveThreadEligible ? modelNextLogin(plan, plan.accounts) : undefined,
  }),
  reached: (plan, _trace, expected) => {
    const reached = new Set<string>();
    const members = plan.pool.accountIds
      .map((id) => plan.nextAccounts.find((a) => a.id === id))
      .filter((a): a is Account => a !== undefined);
    if ('provider' in expected.next) {
      const chosen = members.find((a) => a.id === expected.next.accountId);
      if (chosen) {
        const sameProv = chosen.provider === plan.thread.provider;
        const backup = modelIsBackup(plan.pool, chosen);
        if (sameProv && !backup) reached.add('same-provider-main');
        else if (sameProv && backup) reached.add('same-provider-backup');
        else if (!sameProv && !backup) reached.add('other-provider-main');
        else reached.add('other-provider-backup');
      }
    } else if (expected.next.accountId !== undefined) {
      reached.add('wait-known-reset');
    } else {
      reached.add('wait-unknown');
    }
    if (plan.pickOpts.current !== undefined && expected.picked === plan.pickOpts.current) {
      const curr = plan.accounts.find((a) => a.id === plan.pickOpts.current);
      if (curr && modelLoginOk(curr)) reached.add('current-sticky');
    }
    if (plan.pickOpts.prefer !== undefined && expected.picked === plan.pickOpts.prefer) {
      const pref = plan.accounts.find((a) => a.id === plan.pickOpts.prefer);
      if (pref && modelAccountRoom(pref) === undefined) reached.add('prefer-unknown-room');
    }
    const eligibleMains = plan.pool.accountIds
      .map((id) => plan.accounts.find((a) => a.id === id))
      .filter(
        (a): a is Account =>
          a !== undefined &&
          a.provider === plan.pickOpts.provider &&
          !(plan.pickOpts.exclude ?? []).includes(a.id) &&
          !modelIsBackup(plan.pool, a) &&
          modelLoginOk(a) &&
          modelAccountRoom(a) !== undefined,
      );
    if (eligibleMains.length >= 2 && plan.pickOpts.current === undefined) {
      reached.add('weekly-reset-tiebreak');
      if (plan.pickOpts.prefer !== undefined && expected.picked === plan.pickOpts.prefer && eligibleMains.length >= 3) {
        reached.add('weekly-reset-order-and-prefer-tie');
      }
    }
    if (expected.picked === undefined) {
      const hasIneligible = plan.accounts.some(
        (a) => a.signedOut || a.planEnded || a.usage?.blocked || (modelAccountRoom(a) ?? 100) < MODEL_MIN_ROOM_PERCENT,
      );
      if (hasIneligible) reached.add('ineligible-excluded');
    }
    return reached;
  },
  driver: (plan, observe) => {
    try {
      observe('loginOks', plan.accounts.map((a) => loginOk(a)));
      observe('weeklyResets', plan.accounts.map((a) => weeklyReset(a, plan.now)));
      observe('providers', poolProviders(plan.pool, plan.accounts));
      observe('pickInPool', pickInPool(plan.pool, plan.accounts, plan.pickOpts));
      observe('pickDefaultNow', pickInPool(DEFAULT_NOW_POOL, DEFAULT_NOW_ACCOUNTS, { provider: 'claude' }));
      observe('nextLogin', nextLogin(plan.pool, plan.nextAccounts, plan.thread, plan.now, (id) => plan.dryMap[id]));
      if (plan.liveThreadEligible) {
        observe('nextLoginLive', nextLogin(plan.pool, plan.accounts, plan.thread, plan.now, (id) => plan.dryMap[id]));
      }
    } catch (err) {
      observe('error', err instanceof Error ? err.message : String(err));
    }
  },
  check: (plan, observations, expected): Verdict => {
    const err = observationOf(observations, 'error');
    if (err) return violation('error', `unexpected error: ${String(err.value)}`, 'failover tier and eligibility');
    return (
      differs('loginOks', 'failover tier and eligibility', observationOf(observations, 'loginOks')?.value, expected.loginOks) ??
      differs('weeklyResets', 'failover tier and eligibility', observationOf(observations, 'weeklyResets')?.value, expected.weeklyResets) ??
      differs('providers', 'failover tier and eligibility', observationOf(observations, 'providers')?.value, expected.providers) ??
      differs('pickInPool', 'failover tier and eligibility', observationOf(observations, 'pickInPool')?.value, expected.picked) ??
      differs('pickDefaultNow', 'failover tier and eligibility', observationOf(observations, 'pickDefaultNow')?.value, expected.pickedDefaultNow) ??
      differs('nextLogin', 'failover tier and eligibility', observationOf(observations, 'nextLogin')?.value, expected.next) ??
      (plan.liveThreadEligible
        ? differs('nextLoginLive', 'failover tier and eligibility', observationOf(observations, 'nextLoginLive')?.value, expected.nextLive)
        : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects wrong pickInPool account',
      law: 'failover tier and eligibility',
      history: { constructed: 'weekly-reset-tiebreak' },
      corrupt: (trace) =>
        trace.map((obs) => (obs.checkpoint === 'pickInPool' ? { ...obs, value: 'acct-0' } : obs)),
    },
    {
      name: 'rejects wrong nextLogin tier',
      law: 'failover tier and eligibility',
      history: { constructed: 'other-provider-main' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'nextLogin' ? { ...obs, value: { accountId: 'acct-1', provider: 'grok' } } : obs,
        ),
    },
  ],
});

// ============================================================================
// Law 2: Window-order-independent blockedUntil & backAt + parseResetIn
// ============================================================================

type WindowSpec = {
  kind: UsageWindowKind;
  pctMode: 'zero' | 'half' | 'one' | 'mid' | 'high';
  pctVal: number;
  resetKind: 'none' | 'invalid' | 'past' | 'now' | 'future';
  resetDeltaMins: number;
};

type MessageSpec = {
  prefixKind: 'none' | 'plain' | 'spend_limit' | 'earlier_resets_in_utc' | 'earlier_resets_in_invalid_unit' | 'earlier_resets_in_zero';
  verb: 'resets in' | 'reset in' | 'will reset in' | 'Will Resets In';
  durationKind:
    | 'none'
    | 'valid_single_d'
    | 'valid_single_h'
    | 'valid_single_m'
    | 'valid_single_s'
    | 'valid_compound_comma'
    | 'valid_compound_and'
    | 'valid_compound_comma_and'
    | 'valid_compact'
    | 'zero_duration'
    | 'huge_overflow'
    | 'bad_unit_months'
    | 'vague_words';
  d: number;
  h: number;
  m: number;
  s: number;
  suffixKind:
    | 'empty'
    | 'period'
    | 'bang'
    | 'question'
    | 'semicolon'
    | 'paren'
    | 'comma_try_again'
    | 'comma_and_try_again'
    | 'bad_or_so'
    | 'bad_comma_months'
    | 'bad_comma_and_months';
};

type WindowResetHistory = {
  // The login's provider: the spend-limit rule is Claude's alone.
  provider: 'claude' | 'codex';
  nowOffsetMins: number;
  signedOut: boolean;
  planEnded: boolean;
  blocked: boolean;
  windows: WindowSpec[];
  dryKind: 'none' | 'past' | 'now' | 'future' | 'infinity';
  dryDeltaMins: number;
  messageSpec: MessageSpec;
};

type WindowResetPlan = {
  now: number;
  account: Account;
  reversedAccount: Account;
  dryUntil: number | undefined;
  message: string;
  messageSpec: MessageSpec;
};

const windowSpecArb: fc.Arbitrary<WindowSpec> = fc.record({
  kind: fc.constantFrom('five_hour' as const, 'weekly' as const, 'weekly_model' as const, 'daily' as const, 'other' as const),
  pctMode: fc.constantFrom('zero' as const, 'half' as const, 'one' as const, 'mid' as const, 'high' as const),
  pctVal: fc.integer({ min: 0, max: 100 }),
  resetKind: fc.constantFrom('none' as const, 'invalid' as const, 'past' as const, 'now' as const, 'future' as const),
  resetDeltaMins: fc.integer({ min: 1, max: 10_080 }),
});

const messageSpecArb: fc.Arbitrary<MessageSpec> = fc.record({
  prefixKind: fc.constantFrom(
    'none' as const,
    'plain' as const,
    'spend_limit' as const,
    'earlier_resets_in_utc' as const,
    'earlier_resets_in_invalid_unit' as const,
    'earlier_resets_in_zero' as const,
  ),
  verb: fc.constantFrom('resets in' as const, 'reset in' as const, 'will reset in' as const, 'Will Resets In' as const),
  durationKind: fc.constantFrom(
    'none' as const,
    'valid_single_d' as const,
    'valid_single_h' as const,
    'valid_single_m' as const,
    'valid_single_s' as const,
    'valid_compound_comma' as const,
    'valid_compound_and' as const,
    'valid_compound_comma_and' as const,
    'valid_compact' as const,
    'zero_duration' as const,
    'huge_overflow' as const,
    'bad_unit_months' as const,
    'vague_words' as const,
  ),
  d: fc.integer({ min: 0, max: 12 }),
  h: fc.integer({ min: 0, max: 30 }),
  m: fc.integer({ min: 0, max: 90 }),
  s: fc.integer({ min: 0, max: 90 }),
  suffixKind: fc.constantFrom(
    'empty' as const,
    'period' as const,
    'bang' as const,
    'question' as const,
    'semicolon' as const,
    'paren' as const,
    'comma_try_again' as const,
    'comma_and_try_again' as const,
    'bad_or_so' as const,
    'bad_comma_months' as const,
    'bad_comma_and_months' as const,
  ),
});

const windowResetHistoryArb: fc.Arbitrary<WindowResetHistory> = fc.record({
  provider: fc.constantFrom('claude' as const, 'codex' as const),
  nowOffsetMins: fc.integer({ min: 0, max: 10_000 }),
  signedOut: fc.boolean(),
  planEnded: fc.boolean(),
  blocked: fc.boolean(),
  windows: fc.array(windowSpecArb, { minLength: 0, maxLength: 5 }),
  dryKind: fc.constantFrom('none' as const, 'past' as const, 'now' as const, 'future' as const, 'infinity' as const),
  dryDeltaMins: fc.integer({ min: 1, max: 10_080 }),
  messageSpec: messageSpecArb,
});

function buildMessageFromSpec(spec: MessageSpec): string {
  const prefix =
    spec.prefixKind === 'none'
      ? ''
      : spec.prefixKind === 'plain'
        ? 'Usage limit reached: Your limit '
        : spec.prefixKind === 'spend_limit'
          ? "You've hit your individual spend limit. Your limit "
          : spec.prefixKind === 'earlier_resets_in_utc'
          ? 'Quota resets in UTC. Your limit '
          : spec.prefixKind === 'earlier_resets_in_invalid_unit'
            ? 'Plan resets in 2 months. Your limit '
            : 'Counter resets in 0 seconds. Your limit ';

  if (spec.durationKind === 'none') {
    return spec.prefixKind === 'none' ? '' : `${prefix}exceeded.`;
  }

  let body: string;
  switch (spec.durationKind) {
    case 'valid_single_d':
      body = `${spec.d} ${spec.d === 1 ? 'day' : 'days'}`;
      break;
    case 'valid_single_h':
      body = `${spec.h} ${spec.h === 1 ? 'hour' : 'hours'}`;
      break;
    case 'valid_single_m':
      body = `${spec.m} ${spec.m === 1 ? 'minute' : 'minutes'}`;
      break;
    case 'valid_single_s':
      body = `${spec.s} ${spec.s === 1 ? 'second' : 'seconds'}`;
      break;
    case 'valid_compound_comma':
      body = `${spec.d} days, ${spec.h} hours`;
      break;
    case 'valid_compound_and':
      body = `${spec.m} mins and ${spec.s} secs`;
      break;
    case 'valid_compound_comma_and':
      body = `${spec.h} hr, and ${spec.m} min`;
      break;
    case 'valid_compact':
      body = `${spec.h}h${spec.m}m${spec.s}s`;
      break;
    case 'zero_duration':
      body = '0 hours, 0 minutes';
      break;
    case 'huge_overflow':
      body = `${'9'.repeat(320)} days`;
      break;
    case 'bad_unit_months':
      body = `${Math.max(1, spec.d)} months`;
      break;
    case 'vague_words':
      body = 'a few minutes or so';
      break;
  }

  let suffix: string;
  switch (spec.suffixKind) {
    case 'empty':
      suffix = '';
      break;
    case 'period':
      suffix = '.';
      break;
    case 'bang':
      suffix = '!';
      break;
    case 'question':
      suffix = '?';
      break;
    case 'semicolon':
      suffix = '; try later.';
      break;
    case 'paren':
      suffix = ').';
      break;
    case 'comma_try_again':
      suffix = ', please try again.';
      break;
    case 'comma_and_try_again':
      suffix = ', and please try again!';
      break;
    case 'bad_or_so':
      suffix = ' or so.';
      break;
    case 'bad_comma_months':
      suffix = ', 2 months.';
      break;
    case 'bad_comma_and_months':
      suffix = ', and 2 months.';
      break;
  }

  return `${prefix}${spec.verb} ${body}${suffix}`;
}

function modelParseResetInFromSpec(spec: MessageSpec): number | undefined {
  if (
    spec.durationKind === 'none' ||
    spec.durationKind === 'zero_duration' ||
    spec.durationKind === 'huge_overflow' ||
    spec.durationKind === 'bad_unit_months' ||
    spec.durationKind === 'vague_words'
  ) {
    return undefined;
  }
  if (
    spec.suffixKind === 'bad_or_so' ||
    spec.suffixKind === 'bad_comma_months' ||
    spec.suffixKind === 'bad_comma_and_months'
  ) {
    return undefined;
  }

  let totalMs = 0;
  switch (spec.durationKind) {
    case 'valid_single_d':
      totalMs = spec.d * 86_400_000;
      break;
    case 'valid_single_h':
      totalMs = spec.h * 3_600_000;
      break;
    case 'valid_single_m':
      totalMs = spec.m * 60_000;
      break;
    case 'valid_single_s':
      totalMs = spec.s * 1_000;
      break;
    case 'valid_compound_comma':
      totalMs = spec.d * 86_400_000 + spec.h * 3_600_000;
      break;
    case 'valid_compound_and':
      totalMs = spec.m * 60_000 + spec.s * 1_000;
      break;
    case 'valid_compound_comma_and':
      totalMs = spec.h * 3_600_000 + spec.m * 60_000;
      break;
    case 'valid_compact':
      totalMs = spec.h * 3_600_000 + spec.m * 60_000 + spec.s * 1_000;
      break;
  }
  if (totalMs <= 0) return undefined;
  return Math.min(MODEL_MAX_RESET_IN_MS, Math.max(MODEL_MIN_RESET_IN_MS, totalMs));
}

function resolveWindowReset(h: WindowResetHistory): WindowResetPlan {
  const now = BASE_NOW + h.nowOffsetMins * 60_000;
  const windows: UsageWindow[] = h.windows.map((w, idx) => {
    const pct =
      w.pctMode === 'zero'
        ? 0
        : w.pctMode === 'half'
          ? 0.5
          : w.pctMode === 'one'
            ? 1
            : w.pctMode === 'mid'
              ? Math.max(2, Math.min(50, w.pctVal))
              : Math.max(51, w.pctVal);
    const resetsAt =
      w.resetKind === 'none'
        ? undefined
        : w.resetKind === 'invalid'
          ? 'not-a-timestamp'
          : w.resetKind === 'past'
            ? new Date(now - w.resetDeltaMins * 60_000).toISOString()
            : w.resetKind === 'now'
              ? new Date(now).toISOString()
              : new Date(now + w.resetDeltaMins * 60_000).toISOString();
    return {
      kind: w.kind,
      title: `${w.kind}-${idx}`,
      remainingPercent: pct,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    };
  });

  const makeAcct = (ws: UsageWindow[]): Account => ({
    id: 'acct-w',
    provider: h.provider,
    title: 'acct-w@example.com',
    configDir: '/tmp/acct-w',
    ...(h.signedOut ? { signedOut: true } : {}),
    ...(h.planEnded ? { planEnded: true } : {}),
    ...(ws.length > 0 || h.blocked
      ? {
          usage: {
            windows: ws,
            readAt: new Date(now).toISOString(),
            source: 'live',
            ...(h.blocked ? { blocked: true } : {}),
          },
        }
      : {}),
  });

  const dryUntil =
    h.dryKind === 'none'
      ? undefined
      : h.dryKind === 'past'
        ? now - h.dryDeltaMins * 60_000
        : h.dryKind === 'now'
          ? now
          : h.dryKind === 'infinity'
            ? Infinity
            : now + h.dryDeltaMins * 60_000;

  return {
    now,
    account: makeAcct(windows),
    reversedAccount: makeAcct([...windows].reverse()),
    dryUntil,
    message: buildMessageFromSpec(h.messageSpec),
    messageSpec: h.messageSpec,
  };
}

function modelBlockedUntil(plan: WindowResetPlan): number {
  const exhausted = modelMainWindows(plan.account).filter((w) => w.remainingPercent < 1);
  const exhaustedFuture = exhausted
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
    .filter((t) => Number.isFinite(t) && t > plan.now);
  if (exhaustedFuture.length > 0) return Math.max(...exhaustedFuture);

  const parsed = modelParseResetInFromSpec(plan.messageSpec);
  if (parsed !== undefined) return plan.now + parsed;

  // Claude's individual spend limit is a cap no usage window measures, so a
  // window with room left says nothing about when it lifts (Decision by Mike
  // Cann (GitHub mikecann), 2026-12-11, taking PR 168).
  if (plan.account.provider === 'claude' && /individual spend limit/i.test(plan.message)) {
    return plan.now + MODEL_UNKNOWN_WAIT_MS;
  }

  const tightestFuture = modelTightestFutureReset(plan.account, plan.now);
  if (tightestFuture !== undefined) return tightestFuture;

  return plan.now + MODEL_UNKNOWN_WAIT_MS;
}

const DEFAULT_MSG_SPEC: MessageSpec = {
  prefixKind: 'plain',
  verb: 'will reset in',
  durationKind: 'valid_single_h',
  d: 0,
  h: 2,
  m: 0,
  s: 0,
  suffixKind: 'period',
};

oracleProperty({
  id: 'pools-window-order-and-reset-parsing',
  owns: ['src/pools.ts#blockedUntil', 'src/pools.ts#backAt', 'src/pools.ts#parseResetIn'],
  law: {
    statement:
      'For every account, clock now, optional dryUntil, and message: blockedUntil and backAt are invariant to usage.windows order; blockedUntil uses max future exhausted main-window reset, else now + parseResetIn(message), else now + 30m for a Claude login whose message says "individual spend limit", else tightest main-window future reset, else now + 30m; backAt on a blocked active account with dryUntil > now never returns undefined or < dryUntil; and parseResetIn handles trailing punctuation/clauses and skips earlier non-duration resets-in clauses while clamping positive durations to [1m, 7d].',
    authority: `runner/src/pools.ts, runner/test/unit/pools.test.ts, ${AUTHORITY}, and for the spend-limit clause Decision by Mike Cann (GitHub mikecann), 2026-12-11 (docs/guide.md, "If Claude reports an individual spend limit")`,
    limits: 'Does not cover locale-dependent prose formatting in limitWhy or roomWord, nor how long the runner waits after a second spend-limit refusal in a row (markRanDry).',
  },
  histories: {
    arbitrary: windowResetHistoryArb,
    runs: 80,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      'exhausted-no-reset-before-future',
      'blocked-holding-without-reset-with-dry',
      'blocked-holding-shorter-than-dry',
      'parse-trailing-bang',
      'parse-trailing-comma-clause',
      'parse-earlier-resets-in',
      'parse-clamped-min-max',
      'parse-invalid-rejected',
      'signed-out-or-plan-ended',
      'blocked-no-holding-fallback',
      'exact-boundaries',
      'pct-one-not-holding',
      'spend-limit-with-room',
      'spend-limit-other-provider',
    ],
    constructed: [
      {
        // Bug 2: 0% without resetsAt + 0.5% with future resetsAt (tests limitWindow out.reduce and order invariance).
        name: 'exhausted-no-reset-before-future',
        enters: ['exhausted-no-reset-before-future'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: false,
          planEnded: false,
          blocked: true,
          dryKind: 'none',
          messageSpec: { ...DEFAULT_MSG_SPEC, durationKind: 'none', prefixKind: 'none' },
          windows: [
            { kind: 'five_hour', pctMode: 'zero', pctVal: 0, resetKind: 'none', resetDeltaMins: 30 },
            { kind: 'weekly', pctMode: 'half', pctVal: 0, resetKind: 'future', resetDeltaMins: 180 },
          ],
        }),
      },
      {
        // Bug 3a: blocked + holding window without future resetsAt + active dryUntil > now returned undefined.
        name: 'blocked-holding-without-reset-with-dry',
        enters: ['blocked-holding-without-reset-with-dry'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: false,
          planEnded: false,
          blocked: true,
          dryKind: 'future',
          dryDeltaMins: 45,
          windows: [{ kind: 'five_hour', pctMode: 'zero', pctVal: 0, resetKind: 'none', resetDeltaMins: 10 }],
        }),
      },
      {
        // Bug 3b: blocked + holding window resetting sooner than dryUntil woke earlier than dryUntil.
        name: 'blocked-holding-shorter-than-dry',
        enters: ['blocked-holding-shorter-than-dry'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: false,
          planEnded: false,
          blocked: true,
          dryKind: 'future',
          dryDeltaMins: 120,
          windows: [{ kind: 'five_hour', pctMode: 'half', pctVal: 0, resetKind: 'future', resetDeltaMins: 15 }],
        }),
      },
      {
        // Bug 6a: trailing `!` rejected by parseResetIn.
        name: 'parse-trailing-bang',
        enters: ['parse-trailing-bang'],
        build: (base): WindowResetHistory => ({
          ...base,
          windows: [],
          messageSpec: { ...DEFAULT_MSG_SPEC, durationKind: 'valid_single_h', h: 2, suffixKind: 'bang' },
        }),
      },
      {
        // Bug 6b: trailing `, please try again.` rejected by parseResetIn.
        name: 'parse-trailing-comma-clause',
        enters: ['parse-trailing-comma-clause'],
        build: (base): WindowResetHistory => ({
          ...base,
          windows: [],
          messageSpec: {
            ...DEFAULT_MSG_SPEC,
            durationKind: 'valid_compound_comma',
            d: 1,
            h: 3,
            suffixKind: 'comma_try_again',
          },
        }),
      },
      {
        // Bug 6c: earlier non-duration "resets in UTC" shadowed later valid duration.
        name: 'parse-earlier-resets-in',
        enters: ['parse-earlier-resets-in'],
        build: (base): WindowResetHistory => ({
          ...base,
          windows: [],
          messageSpec: {
            ...DEFAULT_MSG_SPEC,
            prefixKind: 'earlier_resets_in_utc',
            durationKind: 'valid_single_h',
            h: 2,
            suffixKind: 'period',
          },
        }),
      },
      {
        name: 'parse-clamped-min-max',
        enters: ['parse-clamped-min-max'],
        build: (base): WindowResetHistory => ({
          ...base,
          windows: [],
          messageSpec: {
            ...DEFAULT_MSG_SPEC,
            durationKind: base.nowOffsetMins % 2 === 0 ? 'valid_single_s' : 'valid_single_d',
            s: 15,
            d: 10,
            suffixKind: 'period',
          },
        }),
      },
      {
        name: 'parse-invalid-rejected',
        enters: ['parse-invalid-rejected'],
        build: (base): WindowResetHistory => ({
          ...base,
          windows: [],
          messageSpec: {
            ...DEFAULT_MSG_SPEC,
            durationKind: base.nowOffsetMins % 2 === 0 ? 'huge_overflow' : 'valid_single_h',
            h: 2,
            suffixKind: base.nowOffsetMins % 2 === 0 ? 'period' : 'bad_comma_months',
          },
        }),
      },
      {
        name: 'signed-out-or-plan-ended',
        enters: ['signed-out-or-plan-ended'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: true,
          planEnded: false,
          blocked: true,
          dryKind: 'future',
          dryDeltaMins: 60,
          windows: [{ kind: 'five_hour', pctMode: 'zero', pctVal: 0, resetKind: 'future', resetDeltaMins: 30 }],
        }),
      },
      {
        name: 'blocked-no-holding-fallback',
        enters: ['blocked-no-holding-fallback'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: false,
          planEnded: false,
          blocked: true,
          dryKind: 'none',
          messageSpec: { ...DEFAULT_MSG_SPEC, durationKind: 'none', prefixKind: 'none' },
          windows: [
            { kind: 'five_hour', pctMode: 'mid', pctVal: 30, resetKind: 'future', resetDeltaMins: 90 },
            { kind: 'weekly', pctMode: 'mid', pctVal: 30, resetKind: 'none', resetDeltaMins: 20 },
          ],
        }),
      },
      {
        // Exact boundaries: resetsAt === now (not future!), dryUntil === Infinity, huge overflow duration.
        name: 'exact-boundaries',
        enters: ['exact-boundaries'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: false,
          planEnded: false,
          blocked: true,
          dryKind: 'infinity',
          messageSpec: { ...DEFAULT_MSG_SPEC, durationKind: 'huge_overflow', suffixKind: 'period' },
          windows: [
            { kind: 'five_hour', pctMode: 'zero', pctVal: 0, resetKind: 'now', resetDeltaMins: 10 },
            { kind: 'weekly', pctMode: 'one', pctVal: 1, resetKind: 'now', resetDeltaMins: 10 },
          ],
        }),
      },
      {
        // Exact 1% boundary with future reset and message: not holding for backAt (returns undefined), not exhausted for blockedUntil (defers to message).
        name: 'pct-one-not-holding',
        enters: ['pct-one-not-holding'],
        build: (base): WindowResetHistory => ({
          ...base,
          signedOut: false,
          planEnded: false,
          blocked: false,
          dryKind: 'none',
          messageSpec: { ...DEFAULT_MSG_SPEC, durationKind: 'valid_single_h', h: 2, suffixKind: 'period' },
          windows: [{ kind: 'five_hour', pctMode: 'one', pctVal: 1, resetKind: 'future', resetDeltaMins: 30 }],
        }),
      },
      {
        // A Claude login refused for its individual spend limit while its week is full: 30 minutes, not the weekly reset seven days off.
        name: 'spend-limit-with-room',
        enters: ['spend-limit-with-room'],
        build: (base): WindowResetHistory => ({
          ...base,
          provider: 'claude',
          signedOut: false,
          planEnded: false,
          blocked: false,
          dryKind: 'none',
          messageSpec: { ...DEFAULT_MSG_SPEC, prefixKind: 'spend_limit', durationKind: 'none' },
          windows: [{ kind: 'weekly', pctMode: 'high', pctVal: 100, resetKind: 'future', resetDeltaMins: 10_080 }],
        }),
      },
      {
        // The same words from another provider's login are no rule of Claude's: the tightest window's reset stands.
        name: 'spend-limit-other-provider',
        enters: ['spend-limit-other-provider'],
        build: (base): WindowResetHistory => ({
          ...base,
          provider: 'codex',
          signedOut: false,
          planEnded: false,
          blocked: false,
          dryKind: 'none',
          messageSpec: { ...DEFAULT_MSG_SPEC, prefixKind: 'spend_limit', durationKind: 'none' },
          windows: [{ kind: 'weekly', pctMode: 'high', pctVal: 100, resetKind: 'future', resetDeltaMins: 10_080 }],
        }),
      },
    ],
  },
  resolve: resolveWindowReset,
  model: (plan) => ({
    blockedUntil: modelBlockedUntil(plan),
    backAt: modelBackAt(plan.account, plan.now, plan.dryUntil),
    parseResetIn: modelParseResetInFromSpec(plan.messageSpec),
  }),
  reached: (plan, _trace, expected) => {
    const reached = new Set<string>();
    const main = modelMainWindows(plan.account);
    const exhausted = main.filter((w) => w.remainingPercent < 1);
    const hasMissingBeforeFuture =
      exhausted.length >= 2 &&
      exhausted.some((w, i) => !w.resetsAt && exhausted.slice(i + 1).some((later) => later.resetsAt !== undefined && Date.parse(later.resetsAt) > plan.now));
    if (hasMissingBeforeFuture) reached.add('exhausted-no-reset-before-future');

    const activeDry =
      plan.account.usage?.blocked && plan.dryUntil !== undefined && Number.isFinite(plan.dryUntil) && plan.dryUntil > plan.now;
    if (!plan.account.signedOut && !plan.account.planEnded && activeDry && exhausted.length > 0) {
      const futureTimes = exhausted
        .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
        .filter((t) => Number.isFinite(t) && t > plan.now);
      if (futureTimes.length < exhausted.length) reached.add('blocked-holding-without-reset-with-dry');
      if (futureTimes.length > 0 && Math.max(...futureTimes) < plan.dryUntil!) {
        reached.add('blocked-holding-shorter-than-dry');
      }
    }
    if (plan.messageSpec.suffixKind === 'bang' && expected.parseResetIn !== undefined) {
      reached.add('parse-trailing-bang');
    }
    if (
      (plan.messageSpec.suffixKind === 'comma_try_again' || plan.messageSpec.suffixKind === 'comma_and_try_again') &&
      expected.parseResetIn !== undefined
    ) {
      reached.add('parse-trailing-comma-clause');
    }
    if (
      (plan.messageSpec.prefixKind === 'earlier_resets_in_utc' ||
        plan.messageSpec.prefixKind === 'earlier_resets_in_invalid_unit' ||
        plan.messageSpec.prefixKind === 'earlier_resets_in_zero') &&
      expected.parseResetIn !== undefined
    ) {
      reached.add('parse-earlier-resets-in');
    }
    if (
      expected.parseResetIn !== undefined &&
      (expected.parseResetIn === MODEL_MIN_RESET_IN_MS || expected.parseResetIn === MODEL_MAX_RESET_IN_MS)
    ) {
      reached.add('parse-clamped-min-max');
    }
    if (expected.parseResetIn === undefined && plan.message.length > 0) {
      reached.add('parse-invalid-rejected');
    }
    if (plan.account.signedOut || plan.account.planEnded) {
      reached.add('signed-out-or-plan-ended');
    }
    if (!plan.account.signedOut && !plan.account.planEnded && plan.account.usage?.blocked && exhausted.length === 0 && !activeDry && main.length > 0) {
      reached.add('blocked-no-holding-fallback');
    }
    if (
      main.some((w) => w.resetsAt !== undefined && Date.parse(w.resetsAt) === plan.now) ||
      plan.dryUntil === Infinity
    ) {
      reached.add('exact-boundaries');
    }
    if (
      !plan.account.usage?.blocked &&
      main.some((w) => w.remainingPercent === 1 && w.resetsAt !== undefined && Date.parse(w.resetsAt) > plan.now) &&
      expected.parseResetIn !== undefined
    ) {
      reached.add('pct-one-not-holding');
    }
    // The spend-limit words with nothing ahead of them in the order (no
    // exhausted window with a future reset, no duration named) and a window
    // with a later reset to tell the two answers apart.
    const exhaustedFuture = exhausted.some((w) => w.resetsAt !== undefined && Date.parse(w.resetsAt) > plan.now);
    const laterReset = (modelTightestFutureReset(plan.account, plan.now) ?? 0) > plan.now + MODEL_UNKNOWN_WAIT_MS;
    if (plan.messageSpec.prefixKind === 'spend_limit' && expected.parseResetIn === undefined && !exhaustedFuture && laterReset) {
      reached.add(plan.account.provider === 'claude' ? 'spend-limit-with-room' : 'spend-limit-other-provider');
    }
    return reached;
  },
  driver: (plan, observe) => {
    try {
      observe('blockedUntil', blockedUntil(plan.account, plan.now, plan.message));
      observe('blockedUntilReversed', blockedUntil(plan.reversedAccount, plan.now, plan.message));
      observe('backAt', backAt(plan.account, plan.now, plan.dryUntil));
      observe('backAtReversed', backAt(plan.reversedAccount, plan.now, plan.dryUntil));
      observe('parseResetIn', parseResetIn(plan.message));
    } catch (err) {
      observe('error', err instanceof Error ? err.message : String(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const err = observationOf(observations, 'error');
    if (err) return violation('error', `unexpected error: ${String(err.value)}`, 'window order and reset parsing');
    const bu = observationOf(observations, 'blockedUntil')?.value;
    const buRev = observationOf(observations, 'blockedUntilReversed')?.value;
    const ba = observationOf(observations, 'backAt')?.value;
    const baRev = observationOf(observations, 'backAtReversed')?.value;
    const pr = observationOf(observations, 'parseResetIn')?.value;
    return (
      differs('parseResetIn', 'window order and reset parsing', pr, expected.parseResetIn) ??
      differs('blockedUntil', 'window order and reset parsing', bu, expected.blockedUntil) ??
      differs('blockedUntilReversed', 'window order and reset parsing', buRev, expected.blockedUntil) ??
      differs('backAt', 'window order and reset parsing', ba, expected.backAt) ??
      differs('backAtReversed', 'window order and reset parsing', baRev, expected.backAt) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects dropped future exhausted reset',
      law: 'window order and reset parsing',
      history: { constructed: 'exhausted-no-reset-before-future' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'blockedUntil' ? { ...obs, value: BASE_NOW + MODEL_UNKNOWN_WAIT_MS } : obs,
        ),
    },
    {
      name: 'rejects undefined backAt under active dryUntil',
      law: 'window order and reset parsing',
      history: { constructed: 'blocked-holding-without-reset-with-dry' },
      corrupt: (trace) => trace.map((obs) => (obs.checkpoint === 'backAt' ? { ...obs, value: undefined } : obs)),
    },
    {
      // The defect PR 168 fixed: the week's reset taken as the spend limit's end.
      name: 'rejects a week-long wait on a Claude spend limit',
      law: 'window order and reset parsing',
      history: { constructed: 'spend-limit-with-room' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'blockedUntil' && typeof obs.value === 'number' ? { ...obs, value: obs.value - MODEL_UNKNOWN_WAIT_MS + 10_080 * 60_000 } : obs,
        ),
    },
    {
      name: 'rejects the Claude spend-limit wait on another provider',
      law: 'window order and reset parsing',
      history: { constructed: 'spend-limit-other-provider' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'blockedUntil' && typeof obs.value === 'number' ? { ...obs, value: obs.value - 10_080 * 60_000 + MODEL_UNKNOWN_WAIT_MS } : obs,
        ),
    },
  ],
});

// ============================================================================
// Law 3: Multi-runner shared pool preservation (fromShared / toShared / readShared)
// ============================================================================

const RUNNER_IDS = ['mac', 'box', 'cloud'] as const;
type RunnerId = (typeof RUNNER_IDS)[number];

const EMAIL_SLOTS = ['none', 'a@ex.com', 'b@ex.com', 'c@ex.com'] as const;
type EmailSlot = (typeof EMAIL_SLOTS)[number];

type RunnerAcctSpec = {
  providerIdx: number;
  emailSlot: EmailSlot;
  upperCase: boolean;
  padded: boolean;
};

type SharedMemberSpec = {
  providerIdx: number;
  emailSlot: EmailSlot;
  pinRunnerIdx: number | undefined;
  pinAccountSlot: number;
  backup: 'none' | 'true' | 'false';
  upperEmail: boolean;
  padEmail: boolean;
};

type SharedPoolSpec = {
  idIdx: number;
  members: SharedMemberSpec[];
  folderMode: 'none' | 'clean' | 'padded_with_blanks' | 'only_blanks';
  iconMode: 'none' | 'clean' | 'padded' | 'blank';
};

type SharedOperation =
  | 'noop'
  | 'rename'
  | 'toggle_backup'
  | 'explicit_default_backup'
  | 'clear_backup'
  | 'remove_first'
  | 'reorder_reverse'
  | 'add_extra'
  | 'add_new_pool'
  | 'replace_all_seen'
  | 'delete_first_pool'
  | 'pin_false';

type SharedPoolsHistory = {
  runners: [RunnerAcctSpec[], RunnerAcctSpec[], RunnerAcctSpec[]];
  pools: SharedPoolSpec[];
  saverIdx: number;
  operation: SharedOperation;
  rawNoise: boolean;
};

type SharedPoolsPlan = {
  runnerAccounts: Record<RunnerId, Account[]>;
  rawInput: unknown;
  expectedRead: SharedPool[];
  previous: SharedPool[];
  saver: RunnerId;
  operation: SharedOperation;
};

const runnerAcctSpecArb: fc.Arbitrary<RunnerAcctSpec> = fc.record({
  providerIdx: fc.integer({ min: 0, max: 4 }),
  emailSlot: fc.constantFrom(...EMAIL_SLOTS),
  upperCase: fc.boolean(),
  padded: fc.boolean(),
});

const sharedMemberSpecArb: fc.Arbitrary<SharedMemberSpec> = fc.record({
  providerIdx: fc.integer({ min: 0, max: 4 }),
  emailSlot: fc.constantFrom(...EMAIL_SLOTS),
  pinRunnerIdx: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
  pinAccountSlot: fc.integer({ min: 0, max: 3 }),
  backup: fc.constantFrom('none' as const, 'true' as const, 'false' as const),
  upperEmail: fc.boolean(),
  padEmail: fc.boolean(),
});

const sharedPoolSpecArb: fc.Arbitrary<SharedPoolSpec> = fc.record({
  idIdx: fc.integer({ min: 0, max: 4 }),
  members: fc.array(sharedMemberSpecArb, { minLength: 1, maxLength: 5 }),
  folderMode: fc.constantFrom('none' as const, 'clean' as const, 'padded_with_blanks' as const, 'only_blanks' as const),
  iconMode: fc.constantFrom('none' as const, 'clean' as const, 'padded' as const, 'blank' as const),
});

const sharedPoolsHistoryArb: fc.Arbitrary<SharedPoolsHistory> = fc.record({
  runners: fc.tuple(
    fc.array(runnerAcctSpecArb, { minLength: 1, maxLength: 4 }),
    fc.array(runnerAcctSpecArb, { minLength: 1, maxLength: 4 }),
    fc.array(runnerAcctSpecArb, { minLength: 0, maxLength: 3 }),
  ),
  pools: fc.array(sharedPoolSpecArb, { minLength: 1, maxLength: 3 }),
  saverIdx: fc.integer({ min: 0, max: 2 }),
  operation: fc.constantFrom(
    'noop' as const,
    'rename' as const,
    'toggle_backup' as const,
    'explicit_default_backup' as const,
    'clear_backup' as const,
    'remove_first' as const,
    'reorder_reverse' as const,
    'add_extra' as const,
    'add_new_pool' as const,
    'replace_all_seen' as const,
    'delete_first_pool' as const,
    'pin_false' as const,
  ),
  rawNoise: fc.boolean(),
});

function modelEmailOf(a: Account): string | undefined {
  const e = a.email?.trim().toLowerCase();
  return e || undefined;
}

function modelSameEmail(a: Account, accounts: Account[]): Account[] {
  const email = modelEmailOf(a);
  if (!email) return [];
  return accounts.filter((x) => x.id !== a.id && x.provider === a.provider && modelEmailOf(x) === email);
}

function modelMemberOf(a: Account, runnerId: string, accounts: Account[], pin = true): PoolMember {
  const email = modelEmailOf(a);
  if (!email) return { provider: a.provider, runnerId, accountId: a.id };
  return pin && modelSameEmail(a, accounts).length > 0
    ? { provider: a.provider, email, runnerId, accountId: a.id }
    : { provider: a.provider, email };
}

function modelLocalLogin(m: PoolMember, accounts: Account[], runnerId: string): Account | undefined {
  if (m.runnerId === runnerId && m.accountId) {
    const exact = accounts.find((a) => a.provider === m.provider && a.id === m.accountId);
    if (exact) return exact;
  }
  if (!m.email) return undefined;
  const email = m.email.trim().toLowerCase();
  if (!email) return undefined;
  return accounts.find((a) => a.provider === m.provider && modelEmailOf(a) === email);
}

function modelMemberKey(m: PoolMember): string {
  return m.runnerId && m.accountId
    ? `${m.provider}:${m.runnerId}/${m.accountId}`
    : `${m.provider}:${m.email?.trim().toLowerCase() ?? ''}`;
}

function modelFromShared(shared: SharedPool[], accounts: Account[], runnerId: string): Pool[] {
  const out: Pool[] = [];
  for (const p of shared) {
    const ids: string[] = [];
    for (const m of p.members) {
      const local = modelLocalLogin(m, accounts, runnerId);
      if (local && !ids.includes(local.id)) ids.push(local.id);
    }
    if (ids.length === 0) continue;
    const backup: Record<string, boolean> = {};
    for (const id of ids) {
      const matching = p.members.filter((m) => modelLocalLogin(m, accounts, runnerId)?.id === id);
      if (matching.some((m) => m.backup !== undefined)) {
        backup[id] = matching.every((m) => m.backup ?? modelBackupDefault(m.provider));
      }
    }
    out.push({
      id: p.id,
      title: p.title,
      accountIds: ids,
      ...(Object.keys(backup).length > 0 ? { backup } : {}),
      ...(p.folders && p.folders.length > 0 ? { folders: [...p.folders] } : {}),
      ...(p.icon ? { icon: p.icon } : {}),
    });
  }
  return out;
}

function resolveSharedPools(h: SharedPoolsHistory): SharedPoolsPlan {
  const runnerAccounts = {} as Record<RunnerId, Account[]>;
  for (let rIdx = 0; rIdx < RUNNER_IDS.length; rIdx++) {
    const rId = RUNNER_IDS[rIdx]!;
    runnerAccounts[rId] = h.runners[rIdx]!.map((spec, idx) => {
      const provider = MODEL_PROVIDERS[spec.providerIdx]!;
      const id = `${rId}-${idx}`;
      const rawEmail =
        spec.emailSlot === 'none'
          ? undefined
          : `${spec.padded ? ' ' : ''}${spec.upperCase ? spec.emailSlot.toUpperCase() : spec.emailSlot}${spec.padded ? ' ' : ''}`;
      return {
        id,
        provider,
        title: `${id} title`,
        configDir: `/tmp/${id}`,
        ...(rawEmail !== undefined ? { email: rawEmail } : {}),
      };
    });
  }

  const rawList: unknown[] = [];
  const expectedRead: SharedPool[] = [];
  const seenPoolIds = new Set<string>();

  for (let pIdx = 0; pIdx < h.pools.length; pIdx++) {
    const spec = h.pools[pIdx]!;
    const poolId = `pool-${spec.idIdx}-${pIdx}`;
    if (seenPoolIds.has(poolId)) continue;
    seenPoolIds.add(poolId);

    const rawMembers: unknown[] = [];
    const cleanMembers: PoolMember[] = [];
    const seenKeys = new Set<string>();

    for (const mSpec of spec.members) {
      const provider = MODEL_PROVIDERS[mSpec.providerIdx]!;
      const email = mSpec.emailSlot === 'none' ? undefined : mSpec.emailSlot;
      const runnerId = mSpec.pinRunnerIdx !== undefined ? RUNNER_IDS[mSpec.pinRunnerIdx]! : undefined;
      const accountId = runnerId !== undefined ? `${runnerId}-${mSpec.pinAccountSlot}` : undefined;
      if (email === undefined && runnerId === undefined) {
        if (h.rawNoise) rawMembers.push({ provider, email: '   ' });
        continue;
      }
      const clean: PoolMember = {
        provider,
        ...(email !== undefined ? { email } : {}),
        ...(runnerId !== undefined && accountId !== undefined ? { runnerId, accountId } : {}),
        ...(mSpec.backup === 'true' ? { backup: true } : mSpec.backup === 'false' ? { backup: false } : {}),
      };
      const key = modelMemberKey(clean);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const rawEmail =
        email === undefined
          ? undefined
          : `${mSpec.padEmail ? '  ' : ''}${mSpec.upperEmail ? email.toUpperCase() : email}${mSpec.padEmail ? '  ' : ''}`;
      rawMembers.push({
        provider,
        ...(rawEmail !== undefined ? { email: rawEmail } : {}),
        ...(runnerId !== undefined && accountId !== undefined ? { runnerId, accountId } : {}),
        ...(mSpec.backup === 'true' ? { backup: true } : mSpec.backup === 'false' ? { backup: false } : {}),
      });
      cleanMembers.push(clean);
    }

    if (h.rawNoise) {
      rawMembers.push(
        null,
        { provider: 'bogus', email: 'x@ex.com' },
        { provider: 'claude', email: '   ', backup: 'yes' },
        { provider: 'claude', runnerId: 'mac' }, // partial pin without accountId or email
      );
    }

    const rawFolders =
      spec.folderMode === 'none'
        ? undefined
        : spec.folderMode === 'clean'
          ? ['~/dev/work']
          : spec.folderMode === 'only_blanks'
            ? ['', '   ']
            : ['', '  ', ' ~/dev/work ', ''];
    const cleanFolders = spec.folderMode === 'none' || spec.folderMode === 'only_blanks' ? undefined : ['~/dev/work'];

    const rawIcon =
      spec.iconMode === 'none'
        ? undefined
        : spec.iconMode === 'clean'
          ? 'star'
          : spec.iconMode === 'padded'
            ? '  star  '
            : '   ';
    const cleanIcon = spec.iconMode === 'clean' || spec.iconMode === 'padded' ? 'star' : undefined;

    rawList.push({
      id: poolId,
      title: `Pool ${pIdx}`,
      members: rawMembers,
      ...(rawFolders !== undefined ? { folders: rawFolders } : {}),
      ...(rawIcon !== undefined ? { icon: rawIcon } : {}),
    });
    expectedRead.push({
      id: poolId,
      title: `Pool ${pIdx}`,
      members: cleanMembers,
      ...(cleanFolders !== undefined ? { folders: cleanFolders } : {}),
      ...(cleanIcon !== undefined ? { icon: cleanIcon } : {}),
    });
  }

  if (h.rawNoise) {
    rawList.push(null, { id: 123, title: 'bad', members: [] }, { id: 'no-members', title: 'bad' });
  }

  return {
    runnerAccounts,
    rawInput: rawList,
    expectedRead,
    previous: expectedRead,
    saver: RUNNER_IDS[h.saverIdx]!,
    operation: h.operation,
  };
}

function buildEditedView(before: Pool[], saverAccounts: Account[], operation: SharedOperation): Pool[] {
  const clone = before.map((p) => ({
    ...p,
    accountIds: [...p.accountIds],
    ...(p.backup ? { backup: { ...p.backup } } : {}),
    ...(p.folders ? { folders: [...p.folders] } : {}),
  }));
  if (operation === 'add_new_pool' && saverAccounts.length > 0) {
    clone.push({
      id: 'brand-new-pool',
      title: 'Brand New',
      accountIds: saverAccounts.map((a) => a.id),
    });
    return clone;
  }
  if (clone.length === 0) return clone;
  switch (operation) {
    case 'noop':
    case 'add_new_pool':
      return clone;
    case 'pin_false':
      if (clone[0]!.accountIds.length > 1) clone[0]!.accountIds.reverse();
      return clone;
    case 'explicit_default_backup': {
      const p = clone[0]!;
      const targetId = p.accountIds[0]!;
      const acct = saverAccounts.find((a) => a.id === targetId);
      const def = acct ? modelBackupDefault(acct.provider) : false;
      p.backup = { ...(p.backup ?? {}), [targetId]: def };
      return clone;
    }
    case 'rename':
      clone[0] = { ...clone[0]!, title: `${clone[0]!.title} Renamed` };
      return clone;
    case 'toggle_backup': {
      const p = clone[0]!;
      const targetId = p.accountIds[0]!;
      const acct = saverAccounts.find((a) => a.id === targetId);
      const current = acct ? modelIsBackup(p, acct) : false;
      p.backup = { ...(p.backup ?? {}), [targetId]: !current };
      return clone;
    }
    case 'clear_backup':
      return clone.map(({ backup: _dropped, ...rest }) => rest);
    case 'remove_first': {
      const p = clone[0]!;
      if (p.accountIds.length > 1) {
        const removed = p.accountIds.shift()!;
        if (p.backup) {
          delete p.backup[removed];
          if (Object.keys(p.backup).length === 0) delete p.backup;
        }
      }
      return clone;
    }
    case 'reorder_reverse': {
      const p = clone[0]!;
      p.accountIds.reverse();
      return clone;
    }
    case 'add_extra': {
      const p = clone[0]!;
      const extra = saverAccounts.find((a) => !p.accountIds.includes(a.id));
      if (extra) p.accountIds.push(extra.id);
      return clone;
    }
    case 'replace_all_seen': {
      const p = clone[0]!;
      const extras = saverAccounts.filter((a) => !p.accountIds.includes(a.id));
      if (extras.length > 0) {
        p.accountIds = extras.map((a) => a.id);
        delete p.backup;
      }
      return clone;
    }
    case 'delete_first_pool':
      return clone.slice(1);
  }
}

function makeMemberSpec(overrides: Partial<SharedMemberSpec> = {}): SharedMemberSpec {
  return {
    providerIdx: 0,
    emailSlot: 'a@ex.com',
    pinRunnerIdx: undefined,
    pinAccountSlot: 0,
    backup: 'none',
    upperEmail: false,
    padEmail: false,
    ...overrides,
  };
}

oracleProperty({
  id: 'pools-shared-multi-runner-preservation',
  owns: ['src/pools.ts#fromShared', 'src/pools.ts#toShared', 'src/pools.ts#readShared'],
  work: { ratio: 1.00 },
  law: {
    statement:
      'For every multi-runner shared pool list and set of runners: readShared trims/lowercases emails, drops blank folders/icons and malformed entries; saving any runner unmodified view preserves every runner fromShared accountIds order, backup map, pinned twins (both local and remote), and unseen pools/members; and single-runner edits apply to the saver while keeping unseen pools and unseen members intact.',
    authority: `runner/src/pools.ts, runner/test/unit/shared-pools.test.ts, and ${AUTHORITY}`,
    limits: 'Assumes each runner has unique local account ids and each shared pool has a unique id.',
  },
  histories: {
    arbitrary: sharedPoolsHistoryArb,
    runs: 80,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      'both-runners-twins-noop',
      'non-adjacent-remote-twins-noop',
      'read-shared-sanitize',
      'unseen-pool-preserved',
      'edit-toggle-backup',
      'edit-explicit-default-backup',
      'edit-clear-backup',
      'edit-remove-and-reorder',
      'edit-add-extra',
      'edit-delete-pool',
      'edit-pin-false',
      'grok-twins-backup-default',
      'stale-pin-email-fallback',
      'upgrade-unpinned-twin',
      'emailless-and-new-pool',
      'replace-all-seen-with-unseen',
      'pinned-plus-unpinned-backup-noop',
    ],
    constructed: [
      {
        // Bug 1: both runners hold twin logins for (claude, a@ex.com); box-0 has backup: true;
        // mac has mac-0 and mac-1; mac no-op save dropped mac-0 and flipped box-0 backup to false.
        name: 'both-runners-twins-noop',
        enters: ['both-runners-twins-noop'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'noop',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: true, padded: false },
            ],
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 1, emailSlot: 'b@ex.com', upperCase: false, padded: false }],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 0, backup: 'true' }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 0, pinAccountSlot: 0, backup: 'none' }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 0, pinAccountSlot: 1, backup: 'none' }),
              ],
            },
          ],
        }),
      },
      {
        // Bug 4: non-adjacent remote twins [box-0, codex, box-1] scrambled to [box-0, box-1, codex] on mac no-op save.
        name: 'non-adjacent-remote-twins-noop',
        enters: ['non-adjacent-remote-twins-noop'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'noop',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 1, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 1, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 0, backup: 'true' }),
                makeMemberSpec({ providerIdx: 1, emailSlot: 'b@ex.com', pinRunnerIdx: undefined, backup: 'none' }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 1, backup: 'none' }),
              ],
            },
          ],
        }),
      },
      {
        // Bug 5a: readShared didn't trim emails and kept blank folders "" (plus only_blanks drops folders).
        name: 'read-shared-sanitize',
        enters: ['read-shared-sanitize'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'noop',
          rawNoise: true,
          pools: [
            {
              idIdx: 0,
              folderMode: 'padded_with_blanks',
              iconMode: 'padded',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', upperEmail: true, padEmail: true }),
                makeMemberSpec({ providerIdx: 1, emailSlot: 'none', pinRunnerIdx: 0, pinAccountSlot: 0 }),
              ],
            },
            {
              idIdx: 1,
              folderMode: 'only_blanks',
              iconMode: 'blank',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'b@ex.com', upperEmail: true, padEmail: true })],
            },
          ],
        }),
      },
      {
        name: 'unseen-pool-preserved',
        enters: ['unseen-pool-preserved'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 1,
          operation: 'rename',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'c@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'clean',
              iconMode: 'clean',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'c@ex.com' }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com' }),
              ],
            },
            {
              idIdx: 1,
              folderMode: 'none',
              iconMode: 'none',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'c@ex.com' })],
            },
          ],
        }),
      },
      {
        name: 'edit-toggle-backup',
        enters: ['edit-toggle-backup'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'toggle_backup',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 4, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', backup: 'none' }),
                makeMemberSpec({ providerIdx: 4, emailSlot: 'b@ex.com', backup: 'false' }),
              ],
            },
          ],
        }),
      },
      {
        name: 'edit-explicit-default-backup',
        enters: ['edit-explicit-default-backup'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'explicit_default_backup',
          rawNoise: false,
          runners: [
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', backup: 'none' })],
            },
          ],
        }),
      },
      {
        name: 'edit-clear-backup',
        enters: ['edit-clear-backup'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'clear_backup',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
            ],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 0, backup: 'true' }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 1, backup: 'none' }),
              ],
            },
            {
              idIdx: 1,
              folderMode: 'none',
              iconMode: 'none',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'b@ex.com', backup: 'true' })],
            },
          ],
        }),
      },
      {
        // Reorders seen members around a MIDDLE unseen member [a, unseen, b] -> [b, unseen, a].
        name: 'edit-remove-and-reorder',
        enters: ['edit-remove-and-reorder'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'reorder_reverse',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'c@ex.com', upperCase: false, padded: false },
            ],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 0 }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'c@ex.com' }), // unseen on mac, in the MIDDLE!
                makeMemberSpec({ providerIdx: 0, emailSlot: 'b@ex.com' }),
              ],
            },
          ],
        }),
      },
      {
        name: 'edit-add-extra',
        enters: ['edit-add-extra'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'add_extra',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 0, emailSlot: 'c@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com' })],
            },
          ],
        }),
      },
      {
        // Deletes a seen pool while keeping an unseen pool intact.
        name: 'edit-delete-pool',
        enters: ['edit-delete-pool'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'delete_first_pool',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 0, emailSlot: 'c@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com' }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'b@ex.com' }),
              ],
            },
            {
              idIdx: 1,
              folderMode: 'none',
              iconMode: 'none',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'c@ex.com' })],
            },
          ],
        }),
      },
      {
        // pin=false with BOTH local twins in a new pool collapses them to one unpinned email member via chosenKeys.
        name: 'edit-pin-false',
        enters: ['edit-pin-false'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'pin_false',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'none', pinRunnerIdx: 0, pinAccountSlot: 0 }),
                makeMemberSpec({ providerIdx: 0, emailSlot: 'none', pinRunnerIdx: 0, pinAccountSlot: 1 }),
              ],
            },
          ],
        }),
      },
      {
        // Grok twins where backupByDefault('grok') is true (truthy!) alongside explicit backup: true and omitted backup.
        name: 'grok-twins-backup-default',
        enters: ['grok-twins-backup-default'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: base.saverIdx % 2 === 0 ? 'noop' : 'toggle_backup',
          rawNoise: false,
          runners: [
            [{ providerIdx: 4, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [
              { providerIdx: 4, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 4, emailSlot: 'a@ex.com', upperCase: false, padded: false },
            ],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 4, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 0, backup: 'true' }),
                makeMemberSpec({ providerIdx: 4, emailSlot: 'a@ex.com', pinRunnerIdx: 1, pinAccountSlot: 1, backup: 'none' }),
              ],
            },
          ],
        }),
      },
      {
        // Stale pin on mac (mac-3 does not exist on mac) falls back to mac-0 by email.
        name: 'stale-pin-email-fallback',
        enters: ['stale-pin-email-fallback'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'noop',
          rawNoise: false,
          runners: [
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: 0, pinAccountSlot: 3, backup: 'none' }),
              ],
            },
          ],
        }),
      },
      {
        // Unpinned email member in previous upgraded in-place to pinned twin when mac (which has twins) saves.
        name: 'upgrade-unpinned-twin',
        enters: ['upgrade-unpinned-twin'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'noop',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 1, emailSlot: 'b@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com', pinRunnerIdx: undefined, backup: 'none' }),
                makeMemberSpec({ providerIdx: 1, emailSlot: 'b@ex.com', pinRunnerIdx: undefined, backup: 'none' }),
              ],
            },
          ],
        }),
      },
      {
        // Adds an email-less account and a brand-new pool (not in previous) with both single and twin accounts.
        name: 'emailless-and-new-pool',
        enters: ['emailless-and-new-pool'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'add_new_pool',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'none', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 1, emailSlot: 'a@ex.com', upperCase: false, padded: false }, // different provider, same email -> NOT twin!
            ],
            [{ providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com' })],
            },
          ],
        }),
      },
      {
        // Replaces all seen logins (2 seen -> 1 replacement, and 1 seen -> 2 replacements) with an unseen member present.
        name: 'replace-all-seen-with-unseen',
        enters: ['replace-all-seen-with-unseen'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 0,
          operation: 'replace_all_seen',
          rawNoise: false,
          runners: [
            [
              { providerIdx: 0, emailSlot: 'a@ex.com', upperCase: false, padded: false },
              { providerIdx: 1, emailSlot: 'b@ex.com', upperCase: false, padded: false },
              { providerIdx: 2, emailSlot: 'c@ex.com', upperCase: false, padded: false },
            ],
            [{ providerIdx: 3, emailSlot: 'c@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members:
                base.saverIdx % 2 === 0
                  ? [
                      makeMemberSpec({ providerIdx: 3, emailSlot: 'c@ex.com' }), // unseen
                      makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com' }),
                      makeMemberSpec({ providerIdx: 1, emailSlot: 'b@ex.com' }),
                    ]
                  : [
                      makeMemberSpec({ providerIdx: 3, emailSlot: 'c@ex.com' }), // unseen
                      makeMemberSpec({ providerIdx: 0, emailSlot: 'a@ex.com' }),
                    ],
            },
          ],
        }),
      },
      {
        // Regression from shrunk counterexample: single pinned member (backup: none) + unpinned email member (backup: true)
        // must preserve backup: true when collapsed to the single pinned member on noop save.
        name: 'pinned-plus-unpinned-backup-noop',
        enters: ['pinned-plus-unpinned-backup-noop'],
        build: (base): SharedPoolsHistory => ({
          ...base,
          saverIdx: 1,
          operation: 'noop',
          rawNoise: false,
          runners: [
            [{ providerIdx: 0, emailSlot: 'none', upperCase: false, padded: false }],
            [{ providerIdx: 3, emailSlot: 'a@ex.com', upperCase: false, padded: false }],
            [],
          ],
          pools: [
            {
              idIdx: 0,
              folderMode: 'none',
              iconMode: 'none',
              members: [
                makeMemberSpec({ providerIdx: 3, emailSlot: 'a@ex.com', pinRunnerIdx: 0, pinAccountSlot: 0, backup: 'none' }),
                makeMemberSpec({ providerIdx: 3, emailSlot: 'a@ex.com', pinRunnerIdx: undefined, backup: 'true' }),
              ],
            },
          ],
        }),
      },
    ],
  },
  resolve: resolveSharedPools,
  model: (plan) => {
    const beforeViews = {} as Record<RunnerId, Pool[]>;
    for (const rId of RUNNER_IDS) {
      beforeViews[rId] = modelFromShared(plan.previous, plan.runnerAccounts[rId], rId);
    }
    const edited = buildEditedView(beforeViews[plan.saver], plan.runnerAccounts[plan.saver], plan.operation);
    const saverAccts = plan.runnerAccounts[plan.saver];
    const memberOfDefault = saverAccts.map((a) => modelMemberOf(a, plan.saver, saverAccts));
    return {
      expectedRead: plan.expectedRead,
      beforeViews,
      edited,
      memberOfDefault,
    };
  },
  reached: (plan, _trace, expected) => {
    const reached = new Set<string>();
    const hasTwinOn = (rId: RunnerId) => {
      const accts = plan.runnerAccounts[rId];
      return accts.some((a) => modelSameEmail(a, accts).length > 0);
    };
    const saverTwins = hasTwinOn(plan.saver);
    const otherRunnerTwins = RUNNER_IDS.some((r) => r !== plan.saver && hasTwinOn(r));
    if (plan.operation === 'noop' && saverTwins && otherRunnerTwins) {
      const hasPinnedRemoteAndLocal = plan.previous.some(
        (p) =>
          p.members.some((m) => m.runnerId === plan.saver && m.email) &&
          p.members.some((m) => m.runnerId !== undefined && m.runnerId !== plan.saver && m.email && m.backup === true),
      );
      if (hasPinnedRemoteAndLocal) reached.add('both-runners-twins-noop');
    }
    if (plan.operation === 'noop') {
      const hasNonAdjacentRemoteTwins = plan.previous.some((p) => {
        for (let i = 0; i < p.members.length; i++) {
          for (let j = i + 2; j < p.members.length; j++) {
            const a = p.members[i]!;
            const b = p.members[j]!;
            if (
              a.runnerId &&
              a.runnerId !== plan.saver &&
              a.runnerId === b.runnerId &&
              a.email &&
              a.email === b.email &&
              a.provider === b.provider &&
              modelLocalLogin(a, plan.runnerAccounts[plan.saver], plan.saver)?.id ===
                modelLocalLogin(b, plan.runnerAccounts[plan.saver], plan.saver)?.id
            ) {
              const mid = p.members[i + 1]!;
              if (
                modelLocalLogin(mid, plan.runnerAccounts[plan.saver], plan.saver)?.id !==
                modelLocalLogin(a, plan.runnerAccounts[plan.saver], plan.saver)?.id
              ) {
                return true;
              }
            }
          }
        }
        return false;
      });
      if (hasNonAdjacentRemoteTwins) reached.add('non-adjacent-remote-twins-noop');
    }
    const rawArr = Array.isArray(plan.rawInput) ? plan.rawInput : [];
    const hasPaddedOrBlank = rawArr.some((item) => {
      if (!item || typeof item !== 'object') return false;
      const rec = item as Record<string, unknown>;
      const folders = Array.isArray(rec.folders) ? rec.folders : [];
      const members = Array.isArray(rec.members) ? rec.members : [];
      return (
        folders.some((f) => typeof f === 'string' && f !== f.trim()) ||
        folders.includes('') ||
        members.some(
          (m) =>
            m &&
            typeof m === 'object' &&
            typeof (m as Record<string, unknown>).email === 'string' &&
            ((m as Record<string, unknown>).email as string).startsWith(' '),
        )
      );
    });
    if (hasPaddedOrBlank) reached.add('read-shared-sanitize');
    const unseenPool = plan.previous.some(
      (p) => !p.members.some((m) => modelLocalLogin(m, plan.runnerAccounts[plan.saver], plan.saver) !== undefined),
    );
    if (unseenPool && (plan.operation === 'rename' || plan.operation === 'noop')) reached.add('unseen-pool-preserved');
    if (plan.operation === 'toggle_backup' && expected.beforeViews[plan.saver].length > 0) reached.add('edit-toggle-backup');
    if (plan.operation === 'explicit_default_backup' && expected.beforeViews[plan.saver].length > 0) {
      reached.add('edit-explicit-default-backup');
    }
    if (plan.operation === 'clear_backup' && expected.beforeViews[plan.saver].length > 0) reached.add('edit-clear-backup');
    if ((plan.operation === 'remove_first' || plan.operation === 'reorder_reverse') && expected.beforeViews[plan.saver].length > 0) {
      reached.add('edit-remove-and-reorder');
    }
    if (plan.operation === 'add_extra' && expected.beforeViews[plan.saver].length > 0) {
      reached.add('edit-add-extra');
    }
    if (plan.operation === 'delete_first_pool' && expected.beforeViews[plan.saver].length > 0) {
      reached.add('edit-delete-pool');
    }
    if (plan.operation === 'pin_false' && expected.beforeViews[plan.saver].length > 0) reached.add('edit-pin-false');
    if (
      plan.operation === 'noop' &&
      plan.previous.some(
        (p) =>
          p.members.some((m) => m.email && m.runnerId && m.backup === undefined) &&
          p.members.some((m) => m.email && !m.runnerId && m.backup !== undefined),
      )
    ) {
      reached.add('pinned-plus-unpinned-backup-noop');
    }
    if (plan.previous.some((p) => p.members.filter((m) => m.provider === 'grok').length >= 2)) {
      reached.add('grok-twins-backup-default');
    }
    if (
      plan.previous.some((p) =>
        p.members.some(
          (m) =>
            m.runnerId === plan.saver &&
            m.accountId !== undefined &&
            m.email !== undefined &&
            !plan.runnerAccounts[plan.saver].some((a) => a.provider === m.provider && a.id === m.accountId) &&
            modelLocalLogin(m, plan.runnerAccounts[plan.saver], plan.saver) !== undefined,
        ),
      )
    ) {
      reached.add('stale-pin-email-fallback');
    }
    if (
      saverTwins &&
      plan.operation === 'noop' &&
      plan.previous.some((p) =>
        p.members.some((m) => !m.runnerId && m.email && modelLocalLogin(m, plan.runnerAccounts[plan.saver], plan.saver) !== undefined),
      )
    ) {
      reached.add('upgrade-unpinned-twin');
    }
    if (plan.operation === 'add_new_pool' && plan.runnerAccounts[plan.saver].some((a) => !modelEmailOf(a))) {
      reached.add('emailless-and-new-pool');
    }
    if (plan.operation === 'replace_all_seen' && expected.beforeViews[plan.saver].length > 0) {
      reached.add('replace-all-seen-with-unseen');
    }
    return reached;
  },
  driver: (plan, observe) => {
    try {
      const readRes = readShared(plan.rawInput);
      observe('readShared', readRes);
      observe('readSharedNonArray', readShared(42));

      const saverAccts = plan.runnerAccounts[plan.saver];
      observe(
        'memberOfDefault',
        saverAccts.map((a) => memberOf(a, plan.saver, saverAccts)),
      );

      const beforeViews = {} as Record<RunnerId, Pool[]>;
      for (const rId of RUNNER_IDS) {
        beforeViews[rId] = fromShared(plan.previous, plan.runnerAccounts[rId], rId);
      }
      observe('beforeViews', beforeViews);

      const edited = buildEditedView(beforeViews[plan.saver], saverAccts, plan.operation);
      const after =
        plan.operation === 'pin_false'
          ? toShared(edited, plan.previous, saverAccts, plan.saver, false)
          : toShared(edited, plan.previous, saverAccts, plan.saver);
      observe('after', after);
      const roundTripped = readShared(JSON.parse(JSON.stringify(after)));
      observe('afterRoundTrip', roundTripped);

      const afterViews = {} as Record<RunnerId, Pool[]>;
      for (const rId of RUNNER_IDS) {
        afterViews[rId] = fromShared(roundTripped, plan.runnerAccounts[rId], rId);
      }
      observe('afterViews', afterViews);

      // Edge-case checks on toShared with duplicate previous members and partial-pin previous member.
      const singleAcct: Account = { id: 'mac-0', provider: 'claude', title: 'a', configDir: '/tmp/a', email: 'a@ex.com' };
      observe(
        'dupPrevSaved',
        toShared(
          [{ id: 'p', title: 'P', accountIds: ['mac-0'] }],
          [{ id: 'p', title: 'P', members: [{ provider: 'claude', email: 'a@ex.com' }, { provider: 'claude', email: 'a@ex.com' }] }],
          [singleAcct],
          'mac',
        ),
      );
      observe(
        'partialPinSaved',
        toShared(
          [{ id: 'p', title: 'P', accountIds: ['mac-0'] }],
          [
            {
              id: 'p',
              title: 'P',
              members: [
                { provider: 'claude', runnerId: 'mac', email: 'a@ex.com' },
                { provider: 'claude', email: 'a@ex.com', runnerId: 'box', accountId: 'box-0' },
                { provider: 'claude', email: 'a@ex.com' },
              ],
            },
          ],
          [singleAcct],
          'mac',
        ),
      );
    } catch (err) {
      observe('error', err instanceof Error ? err.message : String(err));
    }
  },
  check: (plan, observations, expected): Verdict => {
    const err = observationOf(observations, 'error');
    if (err) return violation('error', `unexpected error: ${String(err.value)}`, 'multi-runner shared pool preservation');

    const readRes = observationOf(observations, 'readShared')?.value;
    const readNonArray = observationOf(observations, 'readSharedNonArray')?.value;
    const memberOfRes = observationOf(observations, 'memberOfDefault')?.value;
    const beforeViews = observationOf(observations, 'beforeViews')?.value as Record<RunnerId, Pool[]>;
    const after = observationOf(observations, 'after')?.value as SharedPool[];
    const afterViews = observationOf(observations, 'afterViews')?.value as Record<RunnerId, Pool[]>;

    const baseCheck =
      differs('readShared', 'multi-runner shared pool preservation', readRes, expected.expectedRead) ??
      differs('readSharedNonArray', 'multi-runner shared pool preservation', readNonArray, []) ??
      differs('memberOfDefault', 'multi-runner shared pool preservation', memberOfRes, expected.memberOfDefault) ??
      differs('beforeViews', 'multi-runner shared pool preservation', beforeViews, expected.beforeViews) ??
      differs('dupPrevSaved', 'multi-runner shared pool preservation', observationOf(observations, 'dupPrevSaved')?.value, [
        { id: 'p', title: 'P', members: [{ provider: 'claude', email: 'a@ex.com' }] },
      ]) ??
      differs('partialPinSaved', 'multi-runner shared pool preservation', observationOf(observations, 'partialPinSaved')?.value, [
        {
          id: 'p',
          title: 'P',
          members: [
            { provider: 'claude', runnerId: 'mac', email: 'a@ex.com' },
            { provider: 'claude', email: 'a@ex.com', runnerId: 'box', accountId: 'box-0' },
          ],
        },
      ]);
    if (baseCheck) return baseCheck;

    // Validate shape and memberKey uniqueness of every pool returned by toShared (never crash on mutated output).
    if (!Array.isArray(after)) {
      return violation('after', 'toShared did not return an array', 'multi-runner shared pool preservation');
    }
    for (const p of after) {
      if (!p || typeof p !== 'object' || !Array.isArray(p.members)) {
        return violation('after', 'toShared returned a pool without a members array', 'multi-runner shared pool preservation');
      }
      const seenKeys = new Set<string>();
      for (const m of p.members) {
        if (!m || typeof m !== 'object' || typeof m.provider !== 'string') {
          return violation('after', 'toShared emitted a malformed member', 'multi-runner shared pool preservation');
        }
        const key = modelMemberKey(m);
        if (seenKeys.has(key)) {
          return violation('after', `duplicate member key ${key} in pool ${p.id}`, 'multi-runner shared pool preservation');
        }
        seenKeys.add(key);
      }
    }

    const saverAccts = plan.runnerAccounts[plan.saver];
    const seenBySaver = (m: PoolMember) => modelLocalLogin(m, saverAccts, plan.saver) !== undefined;

    // Unseen pools must always be preserved verbatim in `after`.
    for (const prevPool of plan.previous) {
      if (!prevPool.members.some(seenBySaver)) {
        const kept = after.find((p) => p.id === prevPool.id);
        const v = differs(
          `unseenPool:${prevPool.id}`,
          'multi-runner shared pool preservation',
          kept,
          prevPool,
          'unseen pool must be preserved unchanged',
        );
        if (v) return v;
      }
    }

    // For every surviving pool, unseen members must remain present in relative order,
    // and newly emitted email members for non-twin saver accounts must NOT be spuriously pinned.
    for (const nextPool of after) {
      const prevPool = plan.previous.find((x) => x.id === nextPool.id);
      if (prevPool) {
        const prevUnseen = prevPool.members.filter((m) => !seenBySaver(m));
        const nextUnseen = nextPool.members.filter((m) => !seenBySaver(m));
        const v = differs(
          `unseenMembers:${prevPool.id}`,
          'multi-runner shared pool preservation',
          nextUnseen,
          prevUnseen,
          'unseen members must be preserved in order',
        );
        if (v) return v;
      }
      for (const m of nextPool.members) {
        if (m.email && m.runnerId === plan.saver && m.accountId) {
          const existed = prevPool?.members.some((bm) => bm.runnerId === m.runnerId && bm.accountId === m.accountId);
          if (!existed) {
            if (plan.operation === 'pin_false') {
              return violation(
                'pinFalse',
                'pin=false emitted a newly pinned email member for saver',
                'multi-runner shared pool preservation',
                { actual: m, expected: { provider: m.provider, email: m.email } },
              );
            }
            const a = saverAccts.find((x) => x.id === m.accountId && x.provider === m.provider);
            if (!a || modelSameEmail(a, saverAccts).length === 0) {
              return violation(
                'spuriousPin',
                'non-twin email member was spuriously pinned',
                'multi-runner shared pool preservation',
                { actual: m, expected: { provider: m.provider, email: m.email } },
              );
            }
          }
        }
      }
    }

    // No-op, rename, and old-client clear_backup saves must preserve EVERY runner's
    // view (accountIds order + backup map) AND every pinned email member + its backup flag.
    // Pools the saver could not see come after the saver's own pools, unchanged
    // (`toShared` contract & shared-pools.test.ts).
    if (plan.operation === 'noop' || plan.operation === 'rename' || plan.operation === 'clear_backup') {
      const seenPoolIds = new Set(expected.edited.map((p) => p.id));
      for (const rId of RUNNER_IDS) {
        const beforeForRunner = expected.beforeViews[rId];
        const orderedBefore = [
          ...beforeForRunner.filter((p) => seenPoolIds.has(p.id)),
          ...beforeForRunner.filter((p) => !seenPoolIds.has(p.id)),
        ];
        const expectedRunnerView = orderedBefore.map((p) => {
          const renamed = plan.operation === 'rename' && expected.edited[0]?.id === p.id ? expected.edited[0]!.title : p.title;
          return { ...p, title: renamed };
        });
        const v = differs(
          `afterViews:${rId}`,
          'multi-runner shared pool preservation',
          afterViews[rId],
          expectedRunnerView,
          `runner ${rId} view changed on ${plan.operation} save by ${plan.saver}`,
        );
        if (v) return v;
      }
      for (const prevPool of plan.previous) {
        const nextPool = after.find((p) => p.id === prevPool.id);
        if (!nextPool) continue;
        for (const prevM of prevPool.members) {
          const saverGainedEmail =
            !prevM.email &&
            prevM.runnerId === plan.saver &&
            prevM.accountId !== undefined &&
            saverAccts.some((a) => a.provider === prevM.provider && a.id === prevM.accountId && modelEmailOf(a) !== undefined);
          if (prevM.runnerId && prevM.accountId && !saverGainedEmail) {
            const match = nextPool.members.find(
              (m) => m.provider === prevM.provider && m.runnerId === prevM.runnerId && m.accountId === prevM.accountId,
            );
            const v = differs(
              `pinnedMember:${prevPool.id}:${prevM.runnerId}/${prevM.accountId}`,
              'multi-runner shared pool preservation',
              match,
              prevM,
              'pinned member was dropped or altered on no-op save',
            );
            if (v) return v;
          } else if (saverGainedEmail) {
            const acct = saverAccts.find((a) => a.provider === prevM.provider && a.id === prevM.accountId);
            const email = acct ? modelEmailOf(acct) : undefined;
            const upgraded = nextPool.members.some((m) => m.provider === prevM.provider && m.email === email);
            if (!upgraded) {
              return violation(
                `upgradedEmailless:${prevPool.id}:${prevM.accountId}`,
                'email-less pin whose account gained an email must be upgraded to carry its email',
                'multi-runner shared pool preservation',
              );
            }
          }
        }
        // If saver has twins for an unpinned email member in prevPool, saving must upgrade it to a pin.
        for (const prevM of prevPool.members) {
          if (!prevM.runnerId && prevM.email) {
            const local = modelLocalLogin(prevM, saverAccts, plan.saver);
            if (local && modelSameEmail(local, saverAccts).length > 0) {
              const hasLocalPin = nextPool.members.some(
                (m) => m.provider === local.provider && m.runnerId === plan.saver && m.accountId === local.id && m.email === prevM.email,
              );
              const hasOtherPin = prevPool.members.some(
                (bm) => bm.email && bm.runnerId && bm.accountId && modelLocalLogin(bm, saverAccts, plan.saver)?.id === local.id,
              );
              if (!hasLocalPin && !hasOtherPin) {
                return violation(
                  `upgradeTwin:${prevPool.id}:${local.id}`,
                  'unpinned email member was not upgraded to a twin pin on save',
                  'multi-runner shared pool preservation',
                );
              }
            }
          }
        }
      }
    } else if (plan.operation === 'toggle_backup' || plan.operation === 'explicit_default_backup') {
      if (expected.edited.length > 0) {
        const targetPool = expected.edited[0]!;
        const targetId = targetPool.accountIds[0]!;
        const afterPool = afterViews[plan.saver].find((p) => p.id === targetPool.id);
        const expectedFlag = targetPool.backup?.[targetId];
        const actualFlag = afterPool?.backup?.[targetId];
        const v = differs(
          plan.operation === 'toggle_backup' ? 'toggleBackup' : 'explicitDefaultBackup',
          'multi-runner shared pool preservation',
          actualFlag,
          expectedFlag,
          'explicit backup override did not persist for saver',
        );
        if (v) return v;
      }
    } else if (
      plan.operation === 'remove_first' ||
      plan.operation === 'reorder_reverse' ||
      plan.operation === 'add_extra' ||
      plan.operation === 'add_new_pool' ||
      plan.operation === 'replace_all_seen' ||
      plan.operation === 'delete_first_pool'
    ) {
      const expectedIds = expected.edited.map((p) => ({ id: p.id, accountIds: p.accountIds }));
      const actualIds = afterViews[plan.saver].map((p) => ({ id: p.id, accountIds: p.accountIds }));
      const v = differs(
        `edit:${plan.operation}`,
        'multi-runner shared pool preservation',
        actualIds,
        expectedIds,
        `saver view did not reflect ${plan.operation}`,
      );
      if (v) return v;
      // On reorder, unseen members must stay in their original slot indices (not pushed to front).
      if (plan.operation === 'reorder_reverse' && plan.previous[0] && after[0] && plan.previous[0].id === after[0].id) {
        const prevUnseenIndices = plan.previous[0].members
          .map((m, idx) => (!seenBySaver(m) ? idx : -1))
          .filter((idx) => idx >= 0);
        const nextUnseenIndices = after[0].members
          .map((m, idx) => (!seenBySaver(m) ? idx : -1))
          .filter((idx) => idx >= 0);
        const slotCheck = differs(
          'reorderUnseenSlots',
          'multi-runner shared pool preservation',
          nextUnseenIndices,
          prevUnseenIndices,
          'unseen member slot indices shifted on reorder',
        );
        if (slotCheck) return slotCheck;
      }
    }

    return pass;
  },
  calibrations: [
    {
      name: 'rejects dropped twin on no-op save',
      law: 'multi-runner shared pool preservation',
      history: { constructed: 'both-runners-twins-noop' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'afterViews') return obs;
          const views = obs.value as Record<RunnerId, Pool[]>;
          return {
            ...obs,
            value: {
              ...views,
              mac: views.mac.map((p) => ({ ...p, accountIds: p.accountIds.slice(1) })),
            },
          };
        }),
    },
    {
      name: 'rejects blank folder surviving readShared',
      law: 'multi-runner shared pool preservation',
      history: { constructed: 'read-shared-sanitize' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'readShared') return obs;
          const pools = obs.value as SharedPool[];
          return {
            ...obs,
            value: pools.map((p) => ({ ...p, folders: ['', ...(p.folders ?? [])] })),
          };
        }),
    },
  ],
});

// ============================================================================
// Law 4: Folder specificity & containment (poolForFolder)
// ============================================================================

type FolderPathSpec = {
  kind: 'empty' | 'spaces' | 'tilde_only' | 'tilde_sub' | 'abs_home_sub' | 'abs_other_user' | 'abs_root' | 'abs_outside' | 'process_cwd';
  segs: string[];
  trailingSlash: boolean;
  padLeft: boolean;
  padRight: boolean;
};

type FolderPoolSpec = {
  hasFoldersField: boolean;
  folders: FolderPathSpec[];
};

type FolderHistory = {
  homeUser: 'alex' | 'mike' | 'dev-user';
  cwd: FolderPathSpec;
  pools: FolderPoolSpec[];
};

type FolderPlan = {
  home: string;
  cwd: string;
  pools: Pool[];
};

const SEG_POOL = ['dev', 'work', 'work-old', 'app', 'a', 'b'] as const;

const folderPathSpecArb: fc.Arbitrary<FolderPathSpec> = fc.record({
  kind: fc.constantFrom(
    'empty' as const,
    'spaces' as const,
    'tilde_only' as const,
    'tilde_sub' as const,
    'abs_home_sub' as const,
    'abs_other_user' as const,
    'abs_root' as const,
    'abs_outside' as const,
    'process_cwd' as const,
  ),
  segs: fc.array(fc.constantFrom(...SEG_POOL), { minLength: 0, maxLength: 4 }),
  trailingSlash: fc.boolean(),
  padLeft: fc.boolean(),
  padRight: fc.boolean(),
});

const folderHistoryArb: fc.Arbitrary<FolderHistory> = fc.record({
  homeUser: fc.constantFrom('alex' as const, 'mike' as const, 'dev-user' as const),
  cwd: folderPathSpecArb,
  pools: fc.array(
    fc.record({
      hasFoldersField: fc.boolean(),
      folders: fc.array(folderPathSpecArb, { minLength: 0, maxLength: 3 }),
    }),
    { minLength: 0, maxLength: 4 },
  ),
});

function renderFolderPath(spec: FolderPathSpec, home: string): string {
  const joined = spec.segs.join('/');
  let base: string;
  switch (spec.kind) {
    case 'empty':
      return '';
    case 'spaces':
      return '   ';
    case 'tilde_only':
      base = '~';
      break;
    case 'tilde_sub':
      base = joined ? `~/${joined}` : '~/';
      break;
    case 'abs_home_sub':
      base = joined ? `${home}/${joined}` : home;
      break;
    case 'abs_other_user':
      base = joined ? `${home}y/${joined}` : `${home}y`;
      break;
    case 'abs_root':
      base = '/';
      break;
    case 'abs_outside':
      base = joined ? `/srv/${joined}` : '/srv';
      break;
    case 'process_cwd':
      base = joined ? path.join(process.cwd(), joined) : process.cwd();
      break;
  }
  const withSlash = spec.trailingSlash && !base.endsWith('/') ? `${base}/` : base;
  return `${spec.padLeft ? '  ' : ''}${withSlash}${spec.padRight ? '  ' : ''}`;
}

function resolveFolder(h: FolderHistory): FolderPlan {
  const home = `/Users/${h.homeUser}`;
  const cwd = renderFolderPath(h.cwd, home);
  const pools: Pool[] = h.pools.map((p, idx) => ({
    id: `pool-${idx}`,
    title: `Pool ${idx}`,
    accountIds: [`acct-${idx}`],
    ...(p.hasFoldersField ? { folders: p.folders.map((f) => renderFolderPath(f, home)) } : {}),
  }));
  return { home, cwd, pools };
}

function canonicalSegments(raw: string, home: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let expanded: string;
  if (trimmed === '~') expanded = home;
  else if (trimmed.startsWith('~/')) expanded = `${home}/${trimmed.slice(2)}`;
  else expanded = trimmed;
  const abs = expanded.startsWith('/') ? expanded : `${process.cwd()}/${expanded}`;
  const out: string[] = [];
  for (const part of abs.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out;
}

function modelPoolForFolder(plan: FolderPlan): string | undefined {
  const cwdSegs = canonicalSegments(plan.cwd, plan.home);
  if (!cwdSegs) return undefined;
  let best: { id: string; depth: number } | undefined;
  for (const pool of plan.pools) {
    for (const f of pool.folders ?? []) {
      const dirSegs = canonicalSegments(f, plan.home);
      if (!dirSegs) continue;
      if (dirSegs.length > cwdSegs.length) continue;
      const contains = dirSegs.every((seg, i) => cwdSegs[i] === seg);
      if (!contains) continue;
      if (!best || dirSegs.length > best.depth) {
        best = { id: pool.id, depth: dirSegs.length };
      }
    }
  }
  return best?.id;
}

function makeFolderSpec(overrides: Partial<FolderPathSpec> = {}): FolderPathSpec {
  return {
    kind: 'tilde_sub',
    segs: ['dev', 'work'],
    trailingSlash: false,
    padLeft: false,
    padRight: false,
    ...overrides,
  };
}

const DEFAULT_HOME_POOLS: Pool[] = [{ id: 'home', title: 'Home', accountIds: ['a'], folders: ['~'] }];

oracleProperty({
  id: 'pools-folder-specificity-and-containment',
  owns: ['src/pools.ts#poolForFolder'],
  law: {
    statement:
      'For every pool list, cwd, and home: poolForFolder trims cwd and pool folders, expands ~ and ~/... against home, ignores blank cwd and blank pool folders, matches only whole path components, and returns the pool with the deepest matching canonical path, breaking equal-depth ties by first pool order.',
    authority: `runner/test/fixtures/pool-folder-cases.json, runner/src/pools.ts, and ${AUTHORITY}`,
    limits: 'Assumes POSIX path separators and a non-blank absolute home path.',
  },
  histories: {
    arbitrary: folderHistoryArb,
    runs: 80,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      'blank-pool-folder-ignored',
      'untrimmed-tilde-cwd',
      'untrimmed-tilde-folder',
      'partial-segment-rejected',
      'deepest-wins',
      'equal-depth-first-wins',
      'root-and-tilde-only',
      'blank-cwd-none',
    ],
    constructed: [
      {
        name: 'blank-pool-folder-ignored',
        enters: ['blank-pool-folder-ignored'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'process_cwd', segs: [] }),
          pools: [
            {
              hasFoldersField: true,
              folders: [makeFolderSpec({ kind: 'empty', segs: [] }), makeFolderSpec({ kind: 'spaces', segs: [] })],
            },
          ],
        }),
      },
      {
        name: 'untrimmed-tilde-cwd',
        enters: ['untrimmed-tilde-cwd'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'tilde_sub', segs: ['dev', 'work', 'app'], padLeft: true, padRight: true }),
          pools: [{ hasFoldersField: true, folders: [makeFolderSpec({ kind: 'tilde_sub', segs: ['dev', 'work'] })] }],
        }),
      },
      {
        name: 'untrimmed-tilde-folder',
        enters: ['untrimmed-tilde-folder'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'abs_home_sub', segs: ['dev', 'work', 'app'] }),
          pools: [
            {
              hasFoldersField: true,
              folders: [makeFolderSpec({ kind: 'tilde_sub', segs: ['dev', 'work'], padLeft: true, padRight: true })],
            },
          ],
        }),
      },
      {
        name: 'partial-segment-rejected',
        enters: ['partial-segment-rejected'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'abs_home_sub', segs: ['dev', 'work-old'] }),
          pools: [{ hasFoldersField: true, folders: [makeFolderSpec({ kind: 'tilde_sub', segs: ['dev', 'work'] })] }],
        }),
      },
      {
        name: 'deepest-wins',
        enters: ['deepest-wins'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'abs_home_sub', segs: ['dev', 'work', 'app'] }),
          pools: [
            { hasFoldersField: true, folders: [makeFolderSpec({ kind: 'tilde_sub', segs: ['dev'] })] },
            { hasFoldersField: true, folders: [makeFolderSpec({ kind: 'tilde_sub', segs: ['dev', 'work'] })] },
          ],
        }),
      },
      {
        name: 'equal-depth-first-wins',
        enters: ['equal-depth-first-wins'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'abs_home_sub', segs: ['dev', 'work', 'app'] }),
          pools: [
            { hasFoldersField: true, folders: [makeFolderSpec({ kind: 'tilde_sub', segs: ['dev', 'work'] })] },
            {
              hasFoldersField: true,
              folders: [makeFolderSpec({ kind: 'abs_home_sub', segs: ['dev', 'work'], trailingSlash: true })],
            },
          ],
        }),
      },
      {
        name: 'root-and-tilde-only',
        enters: ['root-and-tilde-only'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'abs_other_user', segs: ['dev'] }),
          pools: [
            { hasFoldersField: true, folders: [makeFolderSpec({ kind: 'abs_root', segs: [] })] },
            { hasFoldersField: true, folders: [makeFolderSpec({ kind: 'tilde_only', segs: [] })] },
          ],
        }),
      },
      {
        name: 'blank-cwd-none',
        enters: ['blank-cwd-none'],
        build: (base): FolderHistory => ({
          ...base,
          cwd: makeFolderSpec({ kind: 'spaces', segs: [] }),
          pools: [{ hasFoldersField: true, folders: [makeFolderSpec({ kind: 'abs_root', segs: [] })] }],
        }),
      },
    ],
  },
  resolve: resolveFolder,
  model: (plan) => ({
    matched: modelPoolForFolder(plan),
    defaultHomeMatch: 'home',
  }),
  reached: (plan, _trace, expected) => {
    const reached = new Set<string>();
    const hasBlankFolder = plan.pools.some((p) => (p.folders ?? []).some((f) => !f.trim()));
    if (hasBlankFolder && plan.cwd.trim() !== '') reached.add('blank-pool-folder-ignored');
    if (plan.cwd !== plan.cwd.trim() && plan.cwd.trim().startsWith('~') && expected.matched !== undefined) {
      reached.add('untrimmed-tilde-cwd');
    }
    if (
      plan.pools.some((p) => (p.folders ?? []).some((f) => f !== f.trim() && f.trim().startsWith('~'))) &&
      expected.matched !== undefined
    ) {
      reached.add('untrimmed-tilde-folder');
    }
    if (!plan.cwd.trim()) reached.add('blank-cwd-none');
    if (
      expected.matched === undefined &&
      plan.cwd.includes('work-old') &&
      plan.pools.some((p) => (p.folders ?? []).some((f) => f.includes('work')))
    ) {
      reached.add('partial-segment-rejected');
    }
    const cwdSegs = canonicalSegments(plan.cwd, plan.home);
    if (cwdSegs) {
      const matchingDepths = plan.pools
        .map((p) => {
          const depths = (p.folders ?? [])
            .map((f) => canonicalSegments(f, plan.home))
            .filter((d): d is string[] => d !== undefined && d.length <= cwdSegs.length && d.every((s, i) => cwdSegs[i] === s))
            .map((d) => d.length);
          return depths.length > 0 ? Math.max(...depths) : -1;
        })
        .filter((d) => d >= 0);
      if (matchingDepths.length >= 2) {
        const maxD = Math.max(...matchingDepths);
        if (matchingDepths.some((d) => d < maxD)) reached.add('deepest-wins');
        if (matchingDepths.filter((d) => d === maxD).length >= 2) reached.add('equal-depth-first-wins');
      }
    }
    if (
      plan.pools.some((p) => (p.folders ?? []).some((f) => f.trim() === '/')) &&
      plan.pools.some((p) => (p.folders ?? []).some((f) => f.trim() === '~'))
    ) {
      reached.add('root-and-tilde-only');
    }
    return reached;
  },
  driver: (plan, observe) => {
    try {
      observe('poolForFolder', poolForFolder(plan.pools, plan.cwd, plan.home)?.id);
      // Exercise default `home = os.homedir()` parameter deterministically.
      observe('defaultHomeMatch', poolForFolder(DEFAULT_HOME_POOLS, '~/sub')?.id);
    } catch (err) {
      observe('error', err instanceof Error ? err.message : String(err));
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const err = observationOf(observations, 'error');
    if (err) return violation('error', `unexpected error: ${String(err.value)}`, 'folder specificity and containment');
    return (
      differs('poolForFolder', 'folder specificity and containment', observationOf(observations, 'poolForFolder')?.value, expected.matched) ??
      differs('defaultHomeMatch', 'folder specificity and containment', observationOf(observations, 'defaultHomeMatch')?.value, expected.defaultHomeMatch) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects shallower folder winning over deeper',
      law: 'folder specificity and containment',
      history: { constructed: 'deepest-wins' },
      corrupt: (trace) => trace.map((obs) => (obs.checkpoint === 'poolForFolder' ? { ...obs, value: 'pool-0' } : obs)),
    },
  ],
});

// ============================================================================
// Law 5: Pool-list validity (defaultPools / readPools / validatePools)
// ============================================================================

type AcctValiditySpec = {
  idKind: 'normal' | 'provider_claude' | 'provider_codex' | 'word_work' | 'word_work_2' | 'acp_opencode';
  providerIdx: number;
  titleKind: 'normal' | 'empty' | 'spaces';
  noteKind: 'none' | 'word' | 'provider_word' | 'punct_only' | 'spaces' | 'clashing_work' | 'clashing_id';
  noteFromMap: boolean;
  folderKind: 'none' | 'single' | 'dup_and_blank';
};

type RawEntryShape =
  | 'valid'
  | 'null'
  | 'array'
  | 'primitive'
  | 'bad_id_type'
  | 'blank_id'
  | 'bad_title_type'
  | 'blank_title'
  | 'bad_accounts_type'
  | 'non_string_account'
  | 'empty_accounts'
  | 'dup_pool_id'
  | 'dup_account_ids'
  | 'unknown_account'
  | 'unknown_two_accounts'
  | 'only_missing_acp'
  | 'mixed_missing_acp'
  | 'bad_backup_type'
  | 'bad_backup_array'
  | 'bad_backup_value'
  | 'backup_unknown_key'
  | 'valid_backup'
  | 'bad_folders_type'
  | 'bad_folders_elem'
  | 'folders_with_blanks'
  | 'folders_only_blanks'
  | 'icon_trimmed'
  | 'icon_blank'
  | 'icon_non_string'
  | 'with_builtin';

type PoolListValidityHistory = {
  accounts: AcctValiditySpec[];
  rawPoolsMode: 'undefined' | 'not_array' | 'empty_array' | 'entries';
  rawEntries: RawEntryShape[];
};

type PoolListValidityPlan = {
  accounts: Account[];
  notes: Record<string, string>;
  folders: Record<string, string[]>;
  rawPools: unknown;
};

const acctValiditySpecArb: fc.Arbitrary<AcctValiditySpec> = fc.record({
  idKind: fc.constantFrom(
    'normal' as const,
    'provider_claude' as const,
    'provider_codex' as const,
    'word_work' as const,
    'word_work_2' as const,
    'acp_opencode' as const,
  ),
  providerIdx: fc.integer({ min: 0, max: MODEL_PROVIDERS.length - 1 }),
  titleKind: fc.constantFrom('normal' as const, 'empty' as const, 'spaces' as const),
  noteKind: fc.constantFrom(
    'none' as const,
    'word' as const,
    'provider_word' as const,
    'punct_only' as const,
    'spaces' as const,
    'clashing_work' as const,
    'clashing_id' as const,
  ),
  noteFromMap: fc.boolean(),
  folderKind: fc.constantFrom('none' as const, 'single' as const, 'dup_and_blank' as const),
});

const rawEntryShapeArb: fc.Arbitrary<RawEntryShape> = fc.constantFrom(
  'valid' as const,
  'null' as const,
  'array' as const,
  'primitive' as const,
  'bad_id_type' as const,
  'blank_id' as const,
  'bad_title_type' as const,
  'blank_title' as const,
  'bad_accounts_type' as const,
  'non_string_account' as const,
  'empty_accounts' as const,
  'dup_pool_id' as const,
  'dup_account_ids' as const,
  'unknown_account' as const,
  'unknown_two_accounts' as const,
  'only_missing_acp' as const,
  'mixed_missing_acp' as const,
  'bad_backup_type' as const,
  'bad_backup_array' as const,
  'bad_backup_value' as const,
  'backup_unknown_key' as const,
  'valid_backup' as const,
  'bad_folders_type' as const,
  'bad_folders_elem' as const,
  'folders_with_blanks' as const,
  'folders_only_blanks' as const,
  'icon_trimmed' as const,
  'icon_blank' as const,
  'icon_non_string' as const,
  'with_builtin' as const,
);

const poolListValidityHistoryArb: fc.Arbitrary<PoolListValidityHistory> = fc.record({
  accounts: fc.array(acctValiditySpecArb, { minLength: 0, maxLength: 6 }),
  rawPoolsMode: fc.constantFrom('undefined' as const, 'not_array' as const, 'empty_array' as const, 'entries' as const),
  rawEntries: fc.array(rawEntryShapeArb, { minLength: 0, maxLength: 5 }),
});

function resolvePoolListValidity(h: PoolListValidityHistory): PoolListValidityPlan {
  const accounts: Account[] = [];
  const notes: Record<string, string> = {};
  const folders: Record<string, string[]> = {};
  const usedIds = new Set<string>();

  for (let i = 0; i < h.accounts.length; i++) {
    const spec = h.accounts[i]!;
    const provider = MODEL_PROVIDERS[spec.providerIdx]!;
    let id: string;
    switch (spec.idKind) {
      case 'normal':
        id = `acct-${i}`;
        break;
      case 'provider_claude':
        id = 'claude';
        break;
      case 'provider_codex':
        id = 'codex';
        break;
      case 'word_work':
        id = 'work';
        break;
      case 'word_work_2':
        id = 'work-2';
        break;
      case 'acp_opencode':
        id = 'opencode-main';
        break;
    }
    if (usedIds.has(id)) id = `acct-${i}`;
    usedIds.add(id);

    const title = spec.titleKind === 'empty' ? '' : spec.titleKind === 'spaces' ? '   ' : `${id}@example.com`;
    let noteText: string | undefined;
    switch (spec.noteKind) {
      case 'none':
        noteText = undefined;
        break;
      case 'word':
        noteText = `Team${i} only`;
        break;
      case 'provider_word':
        noteText = 'claude stuff';
        break;
      case 'punct_only':
        noteText = '!!! ...';
        break;
      case 'spaces':
        noteText = '   ';
        break;
      case 'clashing_work':
        noteText = 'Work only';
        break;
      case 'clashing_id':
        noteText = 'work-2 pool';
        break;
    }

    const acct: Account = {
      id,
      provider,
      title,
      configDir: `/tmp/${id}`,
      ...(noteText !== undefined && !spec.noteFromMap ? { note: noteText } : {}),
    };
    accounts.push(acct);
    if (noteText !== undefined && spec.noteFromMap) {
      notes[id] = noteText;
    }
    if (spec.folderKind === 'single') {
      folders[id] = ['~/dev/work'];
    } else if (spec.folderKind === 'dup_and_blank') {
      folders[id] = ['~/dev/work', ' ~/dev/work ', '', '   '];
    }
  }

  const firstId = accounts[0]?.id ?? 'claude-missing';
  const secondId = accounts[1]?.id ?? firstId;
  const missingAcp = MODEL_ACP_ACCOUNT_IDS.find((id) => !accounts.some((a) => a.id === id)) ?? 'grok-main';

  let rawPools: unknown;
  if (h.rawPoolsMode === 'undefined') rawPools = undefined;
  else if (h.rawPoolsMode === 'not_array') rawPools = { id: 'not-array' };
  else if (h.rawPoolsMode === 'empty_array') rawPools = [];
  else {
    rawPools = h.rawEntries.map((shape, i): unknown => {
      const baseId = `p-${i}`;
      switch (shape) {
        case 'valid':
          return { id: ` ${baseId} `, title: ` Pool ${i} `, accountIds: [firstId] };
        case 'null':
          return null;
        case 'array':
          return [];
        case 'primitive':
          return 'nope';
        case 'bad_id_type':
          return { id: 123, title: 'T', accountIds: [firstId] };
        case 'blank_id':
          return { id: '   ', title: 'T', accountIds: [firstId] };
        case 'bad_title_type':
          return { id: baseId, title: 42, accountIds: [firstId] };
        case 'blank_title':
          return { id: baseId, title: '  ', accountIds: [firstId] };
        case 'bad_accounts_type':
          return { id: baseId, title: 'T', accountIds: 'nope' };
        case 'non_string_account':
          return { id: baseId, title: 'T', accountIds: [firstId, 7] };
        case 'empty_accounts':
          return { id: baseId, title: 'T', accountIds: [] };
        case 'dup_pool_id':
          return { id: 'dup-id', title: `Dup ${i}`, accountIds: [firstId] };
        case 'dup_account_ids':
          return { id: baseId, title: 'T', accountIds: [firstId, firstId, secondId] };
        case 'unknown_account':
          return { id: baseId, title: 'T', accountIds: ['nonexistent-login-99'] };
        case 'unknown_two_accounts':
          return { id: baseId, title: 'T', accountIds: ['nonexistent-a', 'nonexistent-b'] };
        case 'only_missing_acp':
          return { id: baseId, title: 'T', accountIds: [missingAcp] };
        case 'mixed_missing_acp':
          return { id: baseId, title: 'T', accountIds: [firstId, missingAcp] };
        case 'bad_backup_type':
          return { id: baseId, title: 'T', accountIds: [firstId], backup: 42 };
        case 'bad_backup_array':
          return { id: baseId, title: 'T', accountIds: [firstId], backup: [] };
        case 'bad_backup_value':
          return { id: baseId, title: 'T', accountIds: [firstId], backup: { [firstId]: 'yes' } };
        case 'backup_unknown_key':
          return { id: baseId, title: 'T', accountIds: [firstId], backup: { 'not-in-pool': true } };
        case 'valid_backup':
          return { id: baseId, title: 'T', accountIds: [firstId], backup: { [firstId]: true } };
        case 'bad_folders_type':
          return { id: baseId, title: 'T', accountIds: [firstId], folders: '~/x' };
        case 'bad_folders_elem':
          return { id: baseId, title: 'T', accountIds: [firstId], folders: ['~/x', 42] };
        case 'folders_with_blanks':
          return { id: baseId, title: 'T', accountIds: [firstId], folders: [' ~/x ', '', '   '] };
        case 'folders_only_blanks':
          return { id: baseId, title: 'T', accountIds: [firstId], folders: ['', '   '] };
        case 'icon_trimmed':
          return { id: baseId, title: 'T', accountIds: [firstId], icon: ' leaf ' };
        case 'icon_blank':
          return { id: baseId, title: 'T', accountIds: [firstId], icon: '   ' };
        case 'icon_non_string':
          return { id: baseId, title: 'T', accountIds: [firstId], icon: 7 };
        case 'with_builtin':
          return { id: baseId, title: 'T', accountIds: [firstId], builtIn: true };
      }
    });
  }

  return { accounts, notes, folders, rawPools };
}

function modelShapeOf(raw: unknown): Pool | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.title !== 'string' || !Array.isArray(r.accountIds)) return undefined;
  if (r.accountIds.some((x) => typeof x !== 'string')) return undefined;
  const pool: Pool = {
    id: r.id.trim(),
    title: r.title.trim(),
    accountIds: [...new Set(r.accountIds as string[])],
  };
  if (r.backup !== undefined) {
    if (!r.backup || typeof r.backup !== 'object' || Array.isArray(r.backup)) return undefined;
    const entries = Object.entries(r.backup);
    if (entries.some(([id, value]) => !pool.accountIds.includes(id) || typeof value !== 'boolean')) return undefined;
    pool.backup = Object.fromEntries(entries) as Record<string, boolean>;
  }
  if (r.folders !== undefined) {
    if (!Array.isArray(r.folders) || r.folders.some((x) => typeof x !== 'string')) return undefined;
    const f = (r.folders as string[]).map((x) => x.trim()).filter(Boolean);
    if (f.length > 0) pool.folders = f;
  }
  if (typeof r.icon === 'string' && r.icon.trim()) pool.icon = r.icon.trim();
  return pool;
}

function modelDefaultPools(accounts: Account[], notes: Record<string, string>, folders: Record<string, string[]>): Pool[] {
  const out: Pool[] = [];
  const providerPools = new Set<Pool>();
  const noteOf = (a: Account): string | undefined => (notes[a.id] ?? a.note)?.trim() || undefined;
  const attachFolders = (pool: Pool, members: Account[]): Pool => {
    const f = [...new Set(members.flatMap((a) => (folders[a.id] ?? []).map((x) => x.trim()).filter(Boolean)))];
    return f.length > 0 ? { ...pool, folders: f } : pool;
  };
  for (const provider of MODEL_PROVIDERS) {
    const mine = accounts.filter((a) => a.provider === provider);
    const plain = mine.filter((a) => !noteOf(a));
    if (plain.length > 0) {
      const pool = attachFolders(
        { id: provider, title: MODEL_PROVIDER_NAMES[provider], accountIds: plain.map((a) => a.id), builtIn: true },
        plain,
      );
      providerPools.add(pool);
      out.push(pool);
    }
    for (const a of mine.filter((x) => noteOf(x))) {
      const word = noteOf(a)!.split(/\s+/)[0]!.replace(/[^\p{L}\p{N}_-]/gu, '');
      let id = word.toLowerCase();
      if (!id || out.some((p) => p.id === id) || (MODEL_PROVIDERS as readonly string[]).includes(id)) id = a.id;
      const title = word || a.title.trim() || a.id;
      out.push(attachFolders({ id, title, accountIds: [a.id], builtIn: true }, [a]));
    }
  }
  const taken = new Set(out.map((p) => p.id));
  const seen = new Set<string>();
  return out.map((p) => {
    const clash = seen.has(p.id) || ((MODEL_PROVIDERS as readonly string[]).includes(p.id) && !providerPools.has(p));
    if (!clash) {
      seen.add(p.id);
      return p;
    }
    let n = 2;
    while (taken.has(`${p.id}-${n}`)) n++;
    return { ...p, id: `${p.id}-${n}` };
  });
}

function modelReadPools(plan: PoolListValidityPlan): Pool[] {
  const missingAcp = MODEL_ACP_ACCOUNT_IDS.filter((id) => !plan.accounts.some((a) => a.id === id));
  const saved: Pool[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(plan.rawPools)) {
    for (const item of plan.rawPools) {
      const p = modelShapeOf(item);
      if (!p) continue;
      if (!p.id || !p.title || p.accountIds.length === 0) continue;
      if (seenIds.has(p.id)) continue;
      if (p.accountIds.every((id) => missingAcp.includes(id))) continue;
      seenIds.add(p.id);
      saved.push(p);
    }
  }
  if (saved.length > 0) return saved;
  return modelDefaultPools(plan.accounts, plan.notes, plan.folders);
}

type ExpectedValidation = { pools: Pool[] } | { error: string };

function modelValidatePools(raw: unknown, accounts: Account[]): ExpectedValidation {
  if (!Array.isArray(raw)) return { error: 'pools must be an array' };
  const pools: Pool[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = modelShapeOf(raw[i]);
    if (!p) {
      return {
        error: `pools[${i}] needs id and title strings and accountIds, an array of strings (folders, if given, strings too)`,
      };
    }
    if (!p.id) return { error: `pools[${i}] has a blank id` };
    if (!p.title) return { error: `Pool ${p.id} has a blank title` };
    if (pools.some((x) => x.id === p.id)) return { error: `Two pools are called ${p.id}` };
    if (p.accountIds.length === 0) return { error: `Pool ${p.id} has no logins` };
    const unknown = p.accountIds.filter((id) => !accounts.some((a) => a.id === id));
    if (unknown.length > 0) {
      return {
        error: `Pool ${p.id} names ${unknown.join(', ')}, which ${unknown.length === 1 ? "isn't a login" : "aren't logins"} this runner knows`,
      };
    }
    pools.push(p);
  }
  return { pools };
}

function makeAcctValiditySpec(overrides: Partial<AcctValiditySpec> = {}): AcctValiditySpec {
  return {
    idKind: 'normal',
    providerIdx: 0,
    titleKind: 'normal',
    noteKind: 'none',
    noteFromMap: false,
    folderKind: 'none',
    ...overrides,
  };
}

oracleProperty({
  id: 'pools-list-validity',
  owns: ['src/pools.ts#defaultPools', 'src/pools.ts#readPools', 'src/pools.ts#validatePools'],
  work: { ratio: 1.00 },
  law: {
    statement:
      'For every account list, notes, folders, and raw pool config: defaultPools always passes validatePools; readPools returns only well-formed pools with non-blank trimmed id/title, unique ids, and deduplicated non-empty accountIds (skipping pools of only missing ACP agents and falling back to defaultPools when empty); and validatePools accepts valid lists (stripping builtIn) and rejects invalid shapes, blanks, duplicates, empty logins, and unknown logins with descriptive errors.',
    authority: `runner/src/pools.ts, runner/test/unit/pools.test.ts, runner/test/unit/claude-logins.test.ts, runner/test/unit/providers.test.ts, and ${AUTHORITY}`,
    limits: 'Assumes input accounts have unique non-blank trimmed ids from PROVIDERS.',
  },
  histories: {
    arbitrary: poolListValidityHistoryArb,
    runs: 80,
    bases: 3,
    fixedSeeds: [20261208],
    states: [
      'default-empty-title-punct-note',
      'read-pools-rejects-blanks-empty-dups',
      'read-pools-missing-acp-fallback',
      'default-pools-id-collisions',
      'validate-pools-valid-and-invalid',
      'validate-isolated-rejections',
    ],
    constructed: [
      {
        // Bug 5d: account with empty title + punctuation-only note caused defaultPools to fail validatePools.
        name: 'default-empty-title-punct-note',
        enters: ['default-empty-title-punct-note'],
        build: (base): PoolListValidityHistory => ({
          ...base,
          rawPoolsMode: 'undefined',
          rawEntries: [],
          accounts: [
            makeAcctValiditySpec({ titleKind: 'empty', noteKind: 'punct_only' }),
            makeAcctValiditySpec({ titleKind: 'spaces', noteKind: 'punct_only', noteFromMap: true }),
          ],
        }),
      },
      {
        // Bug 5c: readPools accepted blank id, blank title, empty accountIds, and duplicate pool ids.
        name: 'read-pools-rejects-blanks-empty-dups',
        enters: ['read-pools-rejects-blanks-empty-dups'],
        build: (base): PoolListValidityHistory => ({
          ...base,
          accounts: [makeAcctValiditySpec(), makeAcctValiditySpec({ providerIdx: 1 })],
          rawPoolsMode: 'entries',
          rawEntries: ['blank_id', 'blank_title', 'empty_accounts', 'dup_pool_id', 'dup_pool_id'],
        }),
      },
      {
        name: 'read-pools-missing-acp-fallback',
        enters: ['read-pools-missing-acp-fallback'],
        build: (base): PoolListValidityHistory => ({
          ...base,
          accounts: [makeAcctValiditySpec({ providerIdx: 0, folderKind: 'dup_and_blank' })],
          rawPoolsMode: 'entries',
          rawEntries: ['only_missing_acp', 'blank_id', 'empty_accounts'],
        }),
      },
      {
        name: 'default-pools-id-collisions',
        enters: ['default-pools-id-collisions'],
        build: (base): PoolListValidityHistory => ({
          ...base,
          rawPoolsMode: 'undefined',
          rawEntries: [],
          accounts: [
            makeAcctValiditySpec({ idKind: 'provider_codex', providerIdx: 0, noteKind: 'provider_word' }),
            makeAcctValiditySpec({ idKind: 'normal', providerIdx: 1 }),
            makeAcctValiditySpec({ idKind: 'word_work', providerIdx: 0, noteKind: 'clashing_work' }),
            makeAcctValiditySpec({ idKind: 'word_work_2', providerIdx: 0, noteKind: 'clashing_work' }),
          ],
        }),
      },
      {
        name: 'validate-pools-valid-and-invalid',
        enters: ['validate-pools-valid-and-invalid'],
        build: (base): PoolListValidityHistory => ({
          ...base,
          accounts: [makeAcctValiditySpec(), makeAcctValiditySpec({ providerIdx: 1 })],
          rawPoolsMode: 'entries',
          rawEntries: ['with_builtin', 'valid_backup', 'folders_only_blanks', 'icon_trimmed', 'dup_account_ids'],
        }),
      },
      {
        // Isolates duplicate pool id, empty logins, bad backup array, non-string accountId, and plural unknown logins for validatePools.
        name: 'validate-isolated-rejections',
        enters: ['validate-isolated-rejections'],
        build: (base): PoolListValidityHistory => ({
          ...base,
          accounts: [makeAcctValiditySpec()],
          rawPoolsMode: 'entries',
          rawEntries: ['dup_pool_id', 'dup_pool_id', 'bad_backup_array', 'non_string_account', 'unknown_two_accounts'],
        }),
      },
    ],
  },
  resolve: resolvePoolListValidity,
  model: (plan) => {
    const defaults = modelDefaultPools(plan.accounts, plan.notes, plan.folders);
    const defaultValidated = modelValidatePools(defaults, plan.accounts);
    const rawArr = Array.isArray(plan.rawPools) ? (plan.rawPools as unknown[]) : undefined;
    const perEntryValidations = rawArr ? rawArr.map((entry) => modelValidatePools([entry], plan.accounts)) : [];
    const pairValidations = rawArr
      ? rawArr.slice(1).map((entry, idx) => modelValidatePools([rawArr[idx], entry], plan.accounts))
      : [];
    return {
      defaultPools: defaults,
      defaultPoolsValid: defaultValidated,
      readPools: modelReadPools(plan),
      validateRaw: modelValidatePools(plan.rawPools, plan.accounts),
      perEntryValidations,
      pairValidations,
    };
  },
  reached: (plan, _trace, expected) => {
    const reached = new Set<string>();
    if (
      plan.accounts.some((a) => {
        const note = (plan.notes[a.id] ?? a.note)?.trim();
        const word = note ? note.split(/\s+/)[0]!.replace(/[^\p{L}\p{N}_-]/gu, '') : '';
        return Boolean(note) && !word && !a.title.trim();
      })
    ) {
      reached.add('default-empty-title-punct-note');
    }
    if (Array.isArray(plan.rawPools)) {
      const shapes = plan.rawPools.map(modelShapeOf).filter((p): p is Pool => p !== undefined);
      const hasBlankOrEmptyOrDup =
        shapes.some((p) => !p.id || !p.title || p.accountIds.length === 0) ||
        new Set(shapes.map((p) => p.id)).size < shapes.length;
      if (hasBlankOrEmptyOrDup) reached.add('read-pools-rejects-blanks-empty-dups');
      if (plan.rawPools.length > 0 && expected.readPools.every((p) => p.builtIn === true)) {
        reached.add('read-pools-missing-acp-fallback');
      }
      if (expected.pairValidations.some((r) => 'error' in r && r.error.startsWith('Two pools are called'))) {
        reached.add('validate-isolated-rejections');
      }
    }
    if (expected.defaultPools.some((p) => /-\d+$/.test(p.id))) {
      reached.add('default-pools-id-collisions');
    }
    if ('pools' in expected.validateRaw && Array.isArray(plan.rawPools) && plan.rawPools.length > 0) {
      reached.add('validate-pools-valid-and-invalid');
    }
    return reached;
  },
  driver: (plan, observe) => {
    try {
      const defaults = defaultPools(plan.accounts, plan.notes, plan.folders);
      observe('defaultPools', defaults);
      observe('defaultPoolsValid', validatePools(defaults, plan.accounts));
      observe('readPools', readPools({ pools: plan.rawPools, accountNotes: plan.notes }, plan.accounts, plan.folders));
      observe('validateRaw', validatePools(plan.rawPools, plan.accounts));
      const rawArr = Array.isArray(plan.rawPools) ? (plan.rawPools as unknown[]) : undefined;
      if (rawArr) {
        observe(
          'perEntryValidations',
          rawArr.map((entry) => validatePools([entry], plan.accounts)),
        );
        observe(
          'pairValidations',
          rawArr.slice(1).map((entry, idx) => validatePools([rawArr[idx], entry], plan.accounts)),
        );
      }
    } catch (err) {
      observe('error', err instanceof Error ? err.message : String(err));
    }
  },
  check: (plan, observations, expected): Verdict => {
    const err = observationOf(observations, 'error');
    if (err) return violation('error', `unexpected error: ${String(err.value)}`, 'pool-list validity');
    return (
      differs('defaultPools', 'pool-list validity', observationOf(observations, 'defaultPools')?.value, expected.defaultPools) ??
      differs('defaultPoolsValid', 'pool-list validity', observationOf(observations, 'defaultPoolsValid')?.value, expected.defaultPoolsValid) ??
      differs('readPools', 'pool-list validity', observationOf(observations, 'readPools')?.value, expected.readPools) ??
      differs('validateRaw', 'pool-list validity', observationOf(observations, 'validateRaw')?.value, expected.validateRaw) ??
      (Array.isArray(plan.rawPools)
        ? differs(
            'perEntryValidations',
            'pool-list validity',
            observationOf(observations, 'perEntryValidations')?.value,
            expected.perEntryValidations,
          ) ??
          differs(
            'pairValidations',
            'pool-list validity',
            observationOf(observations, 'pairValidations')?.value,
            expected.pairValidations,
          )
        : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects defaultPools failing validatePools',
      law: 'pool-list validity',
      history: { constructed: 'default-empty-title-punct-note' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'defaultPoolsValid' ? { ...obs, value: { error: 'Pool acct-0 has a blank title' } } : obs,
        ),
    },
    {
      name: 'rejects duplicate pool surviving readPools',
      law: 'pool-list validity',
      history: { constructed: 'read-pools-rejects-blanks-empty-dups' },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== 'readPools') return obs;
          const list = obs.value as Pool[];
          return { ...obs, value: [...list, ...list] };
        }),
    },
  ],
});
