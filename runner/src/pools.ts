// Pools (docs/protocol/settings.md, "Pools"): a named, ordered list of logins of any
// provider. A thread in a pool runs each turn on whichever of its logins
// has room, and moves when the one it's on runs dry. Everything here is
// pure, so the rules can be tested without a runner; runner.ts calls it.
import os from 'node:os';
import path from 'node:path';
import type { Account, Pool, Provider, UsageWindow } from './protocol.ts';
import { PROVIDERS } from './protocol.ts';
import { providerName } from './providers.ts';
import { ACP_AGENTS, ACP_PROVIDERS } from './adapters/acp/agents.ts';
import { accountRoom, MIN_ROOM_PERCENT, resetTime, spendLimited } from './usage.ts';

// How long a wait lasts when no login in the pool says when it's back, and
// how long a login that hit its limit counts as blocked with no reset time.
export const UNKNOWN_WAIT_MS = 30 * 60_000;
// A wait ends a minute after the reset, so the provider has caught up.
export const WAIT_SLACK_MS = 60_000;

// The built-in list, worked out from the logins found: one pool per
// provider holding its logins that have no note, then one per noted login
// (claude-2's "Work only" is `work`), titled from the note's first
// word. Providers in PROVIDERS order, each one's noted pools after it, so
// three Claude logins, one noted "Work only", and a Codex one make Claude,
// Work, Codex.
export function defaultPools(accounts: Account[], notes: Record<string, string>, folders: Record<string, string[]>): Pool[] {
  const out: Pool[] = [];
  const own = new Set<Pool>();
  const noteOf = (a: Account): string | undefined => (notes[a.id] ?? a.note)?.trim() || undefined;
  for (const provider of PROVIDERS) {
    const mine = accounts.filter((a) => a.provider === provider);
    const plain = mine.filter((a) => !noteOf(a));
    if (plain.length) {
      const pool = withFolders({ id: provider, title: providerName(provider), accountIds: plain.map((a) => a.id), builtIn: true }, plain, folders);
      own.add(pool);
      out.push(pool);
    }
    for (const a of mine.filter((x) => noteOf(x))) {
      const word = noteOf(a)!.split(/\s+/)[0].replace(/[^\p{L}\p{N}_-]/gu, '');
      let id = word.toLowerCase();
      if (!id || out.some((p) => p.id === id) || (PROVIDERS as readonly string[]).includes(id)) id = a.id;
      out.push(withFolders({ id, title: word || a.title.trim() || a.id, accountIds: [a.id], builtIn: true }, [a], folders));
    }
  }
  return uniqueIds(out, own);
}

// A login's own id can clash with another pool's (a claudeLogins one named
// `work` after another's "Work only", or `codex`), and a lookup by id takes
// the first. A provider's own pool keeps its name and so does the first of the
// rest; a later one is numbered on (`work-2`) past every id there is, so no
// pool whose id was its own changes, nor a saved choice of it.
function uniqueIds(pools: Pool[], providerPools: Set<Pool>): Pool[] {
  const providers = PROVIDERS as readonly string[];
  const taken = new Set(pools.map((p) => p.id));
  const seen = new Set<string>();
  return pools.map((p) => {
    const clash = seen.has(p.id) || (providers.includes(p.id) && !providerPools.has(p));
    if (!clash) {
      seen.add(p.id);
      return p;
    }
    let n = 2;
    while (taken.has(`${p.id}-${n}`)) n++;
    return { ...p, id: `${p.id}-${n}` };
  });
}

function withFolders(pool: Pool, members: Account[], folders: Record<string, string[]>): Pool {
  const f = [...new Set(members.flatMap((a) => (folders[a.id] ?? []).map((x) => x.trim()).filter(Boolean)))];
  return f.length ? { ...pool, folders: f } : pool;
}

// The pools in force: runner.json's `pools` when it has any, else the
// built-in ones. A runner.json entry of the wrong shape is skipped.
export function readPools(cfg: { pools?: unknown; accountNotes?: Record<string, string> }, accounts: Account[], folders: Record<string, string[]> = {}, loginless = false): Pool[] {
  // A saved pool of nothing but an ACP agent this runner doesn't offer (the
  // experiment off) isn't there. `loginless` keeps it, to know the folders
  // it keeps (keptPoolFor).
  const missing = ACP_PROVIDERS.map((p) => ACP_AGENTS[p].accountId).filter((id) => !accounts.some((a) => a.id === id));
  const saved: Pool[] = [];
  const seen = new Set<string>();
  if (Array.isArray(cfg.pools)) {
    for (const raw of cfg.pools) {
      const p = shapeOf(raw);
      if (!p || !p.id || !p.title || !p.accountIds.length || seen.has(p.id)) continue;
      if (!loginless && p.accountIds.every((id) => missing.includes(id))) continue;
      seen.add(p.id);
      saved.push(p);
    }
  }
  if (saved.length) return saved;
  return defaultPools(accounts, cfg.accountNotes ?? {}, folders);
}

// A pool as given, with only its known fields, or undefined when it isn't
// one at all.
function shapeOf(raw: unknown): Pool | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.title !== 'string' || !Array.isArray(r.accountIds)) return undefined;
  if (r.accountIds.some((x) => typeof x !== 'string')) return undefined;
  const pool: Pool = { id: r.id.trim(), title: r.title.trim(), accountIds: [...new Set(r.accountIds as string[])] };
  if (r.backup !== undefined) {
    if (!r.backup || typeof r.backup !== 'object' || Array.isArray(r.backup)) return undefined;
    const entries = Object.entries(r.backup);
    if (entries.some(([id, value]) => !pool.accountIds.includes(id) || typeof value !== 'boolean')) return undefined;
    pool.backup = Object.fromEntries(entries) as Record<string, boolean>;
  }
  if (r.folders !== undefined) {
    if (!Array.isArray(r.folders) || r.folders.some((x) => typeof x !== 'string')) return undefined;
    const f = (r.folders as string[]).map((x) => x.trim()).filter(Boolean);
    if (f.length) pool.folders = f;
  }
  if (r.keepThreads === true && pool.folders) pool.keepThreads = true;
  // Only the app draws it, so anything that isn't a name is dropped rather
  // than refusing the pool.
  if (typeof r.icon === 'string' && r.icon.trim()) pool.icon = r.icon.trim();
  return pool;
}

// Checks a list for pools.save. The error says what's wrong, for -32602.
// An empty list is fine: it goes back to the built-in ones.
export function validatePools(raw: unknown, accounts: Account[]): { pools: Pool[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: 'pools must be an array' };
  const pools: Pool[] = [];
  for (const [i, item] of raw.entries()) {
    const p = shapeOf(item);
    if (!p) return { error: `pools[${i}] needs id and title strings and accountIds, an array of strings (folders, if given, strings too)` };
    if (!p.id) return { error: `pools[${i}] has a blank id` };
    if (!p.title) return { error: `Pool ${p.id} has a blank title` };
    if (pools.some((x) => x.id === p.id)) return { error: `Two pools are called ${p.id}` };
    if (!p.accountIds.length) return { error: `Pool ${p.id} has no logins` };
    const unknown = p.accountIds.filter((id) => !accounts.some((a) => a.id === id));
    if (unknown.length) return { error: `Pool ${p.id} names ${unknown.join(', ')}, which ${unknown.length === 1 ? "isn't a login" : "aren't logins"} this runner knows` };
    pools.push(p);
  }
  return { pools };
}

// The pool a new thread in `cwd` starts on: the one whose folders hold it,
// the deepest folder winning (then the first pool). `~` is `home`.
export function poolForFolder(pools: Pool[], cwd: string, home: string = os.homedir()): Pool | undefined {
  const trimmedCwd = cwd.trim();
  if (!trimmedCwd) return undefined;
  const at = path.resolve(expand(trimmedCwd, home));
  let best: { pool: Pool; len: number } | undefined;
  for (const pool of pools) {
    for (const f of pool.folders ?? []) {
      const trimmedFolder = f.trim();
      if (!trimmedFolder) continue;
      const dir = path.resolve(expand(trimmedFolder, home));
      if (at !== dir && !at.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)) continue;
      if (!best || dir.length > best.len) best = { pool, len: dir.length };
    }
  }
  return best?.pool;
}

function expand(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

// A login no turn can start on whatever its room: at its limit, signed
// out (a turn on it would only fail: sign-in-state.ts), or its plan ended.
function loginOut(account: Account): boolean {
  return !!account.usage?.blocked || !!account.signedOut || !!account.planEnded;
}

// A login a turn can start on: not blocked or signed out, and at or above
// the minimum room, or its usage isn't known.
export function loginOk(account: Account): boolean {
  if (loginOut(account)) return false;
  const room = accountRoom(account);
  return room === undefined || room >= MIN_ROOM_PERCENT;
}

// The providers a pool has logins of, in the order its accountIds first
// name them.
export function poolProviders(pool: Pool, accounts: Account[]): Provider[] {
  const out: Provider[] = [];
  for (const id of pool.accountIds) {
    const a = accounts.find((x) => x.id === id);
    if (a && !out.includes(a.provider)) out.push(a.provider);
  }
  return out;
}

export function poolAccounts(pool: Pool, accounts: Account[]): Account[] {
  return pool.accountIds.map((id) => accounts.find((a) => a.id === id)).filter((a): a is Account => !!a);
}

// Which of the pool's logins of `provider` to run on. `current` stays if
// it's OK, since every move costs a cold prompt cache. Otherwise, of the
// logins at or above the minimum room, the one whose weekly window resets
// soonest, as whatever's left in it then is gone (Mike, 5 Nov: the login
// with the most room got drained and ran out two days early, while two
// others reset that day with a third of their week unused). Logins with
// no weekly reset known come after, and the most room breaks a tie. Then
// the first whose usage isn't known. `prefer` (a new thread's last-used
// login) wins a tie, and is taken when its usage isn't known, as
// pickAccount does: nothing says another has more room. undefined when
// none has room. `exclude` leaves logins out (the one that just ran dry).
type LoginPick = { provider: Provider; exclude?: string[]; current?: string; prefer?: string; now?: number };

export function pickInPool(pool: Pool, accounts: Account[], o: LoginPick): string | undefined {
  const members = poolAccounts(pool, accounts);
  return pickLogin(members.filter((a) => !isBackup(pool, a)), o)
    ?? pickLogin(members.filter((a) => isBackup(pool, a)), o);
}

export function pickLogin(accounts: Account[], o: LoginPick): string | undefined {
  const members = accounts.filter((a) => a.provider === o.provider && !o.exclude?.includes(a.id));
  const current = members.find((a) => a.id === o.current);
  if (current && loginOk(current)) return current.id;
  const preferred = members.find((a) => a.id === o.prefer && !loginOut(a));
  if (preferred && accountRoom(preferred) === undefined) return preferred.id;
  const now = o.now ?? Date.now();
  let best: { id: string; room: number; reset: number } | undefined;
  for (const a of members) {
    const room = accountRoom(a);
    if (loginOut(a) || room === undefined || room < MIN_ROOM_PERCENT) continue;
    const reset = weeklyReset(a, now);
    const better = !best
      || reset < best.reset
      || (reset === best.reset && (room > best.room || (room === best.room && a.id === o.prefer)));
    if (better) best = { id: a.id, room, reset };
  }
  if (best) return best.id;
  return members.find((a) => !loginOut(a) && accountRoom(a) === undefined)?.id;
}

// When a login's weekly window resets, to the minute so two read a few
// seconds apart still tie; Infinity when there's no weekly window, no
// reset time, or the reset has passed (the window is full again and its
// next reset isn't known yet).
export function weeklyReset(a: Account, now: number): number {
  const w = a.usage?.windows.find((x) => x.kind === 'weekly');
  const t = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
  return Number.isFinite(t) && t > now ? Math.round(t / 60_000) : Infinity;
}

export type NextLogin = { accountId: string; provider: Provider } | { waitUntil: string; accountId?: string };

// Keep the provider first, then main providers, then backups, each tier in
// pool order. Within a provider the existing weekly-reset rule still picks
// the login. When none can run, wait until the first login is back.
function backupByDefault(provider: Provider): boolean {
  return provider === 'grok' || provider === 'opencode';
}

export function isBackup(pool: Pool, account: Account): boolean {
  const override = pool.backup?.[account.id];
  return typeof override === 'boolean' ? override : backupByDefault(account.provider);
}

export function nextLogin(
  pool: Pool,
  accounts: Account[],
  thread: { accountId: string; provider: Provider },
  now: number,
  dryUntil?: (id: string) => number | undefined,
): NextLogin {
  const members = poolAccounts(pool, accounts);
  const same = pickInPool(pool, accounts, { provider: thread.provider, exclude: [thread.accountId], now });
  if (same) return { accountId: same, provider: thread.provider };
  for (const backup of [false, true]) {
    const tier = members.filter((a) => isBackup(pool, a) === backup);
    for (const provider of poolProviders(pool, tier).filter((p) => p !== thread.provider)) {
      const id = pickLogin(tier, { provider, now });
      if (id) return { accountId: id, provider };
    }
  }
  return roomWait(pool, accounts, now, dryUntil);
}

// Where a scheduled run pinned to a signed-out or plan-ended Claude or Codex
// login runs instead: a pool holding that login with another login of the same
// provider that can run it, the folder's pool first. Keeping the provider keeps
// the schedule's model. A login alone in its pool (claude-2, Convex work only)
// has nowhere to go, which keeps work off logins Mike kept apart. The Nightly
// retro, pinned to claude-1, failed two nights after its sign-in ended (14 Nov).
export function standInFor(pools: Pool[], accounts: Account[], pinnedId: string, cwd: string, home?: string): { poolId: string; accountId: string } | undefined {
  const pinned = accounts.find((a) => a.id === pinnedId);
  if ((pinned?.provider !== 'claude' && pinned?.provider !== 'codex') || !(pinned.signedOut || pinned.planEnded)) return undefined;
  // A pool kept for certain folders only stands in for its own folders.
  const holding = pools.filter((p) => p.accountIds.includes(pinnedId) && (!p.folders?.length || poolForFolder([p], cwd, home)));
  const own = poolForFolder(holding, cwd, home);
  for (const pool of own ? [own, ...holding.filter((p) => p !== own)] : holding) {
    const accountId = pickInPool(pool, accounts, { provider: pinned.provider, exclude: [pinnedId] });
    if (accountId) return { poolId: pool.id, accountId };
  }
  return undefined;
}

// When to look again with nothing in the pool to run on: the earliest time
// one of its logins that isn't OK is back, plus a minute; 30 minutes from
// now when none says.
export function roomWait(
  pool: Pool,
  accounts: Account[],
  now: number,
  dryUntil?: (id: string) => number | undefined,
): { waitUntil: string; accountId?: string } {
  let first: { at: number; id: string } | undefined;
  for (const a of poolAccounts(pool, accounts)) {
    const at = backAt(a, now, dryUntil?.(a.id));
    if (at !== undefined && (!first || at < first.at)) first = { at, id: a.id };
  }
  if (!first) return { waitUntil: new Date(now + UNKNOWN_WAIT_MS).toISOString() };
  return { waitUntil: new Date(first.at + WAIT_SLACK_MS).toISOString(), accountId: first.id };
}

function mainWindows(a: Account): UsageWindow[] {
  return (a.usage?.windows ?? []).filter((w) => w.kind === 'five_hour' || w.kind === 'weekly');
}

function resetMs(w: UsageWindow): number {
  const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

// The window that stops a login: one at its limit (latest valid reset wins),
// else the tightest (latest valid reset breaks remainingPercent ties).
function limitWindow(a: Account): UsageWindow | undefined {
  const main = mainWindows(a);
  if (!main.length) return undefined;
  const out = main.filter((w) => w.remainingPercent < 1);
  if (out.length) return out.reduce((best, w) => (resetMs(w) > resetMs(best) ? w : best));
  return main.reduce((best, w) =>
    w.remainingPercent < best.remainingPercent || (w.remainingPercent === best.remainingPercent && resetMs(w) > resetMs(best)) ? w : best,
  );
}

// Latest valid reset among exhausted main windows, else among the tightest
// main windows (order-independent over usage.windows).
function tightestResetMs(a: Account): number {
  const main = mainWindows(a);
  const out = main.filter((w) => w.remainingPercent < 1);
  if (out.length) return Math.max(...out.map(resetMs));
  const min = Math.min(...main.map((w) => w.remainingPercent));
  return Math.max(...main.filter((w) => w.remainingPercent === min).map(resetMs));
}

// When a login that isn't OK has room again: when the windows holding it
// back have all reset. Blocked with an active timed expiry (`dryUntil > now`)
// never wakes before `dryUntil` and falls back to `dryUntil` when holding
// windows lack future reset times. undefined when no reset time is known.
export function backAt(a: Account, now: number, dryUntil?: number): number | undefined {
  // Only signing in again (or paying again) brings it back, and nothing
  // says when.
  if (a.signedOut || a.planEnded) return undefined;
  const main = mainWindows(a);
  const holding = main.filter((w) => w.remainingPercent < MIN_ROOM_PERCENT);
  const dry = dryUntil ?? NaN;
  const activeDry = a.usage?.blocked && Number.isFinite(dry) && dry > now ? dry : undefined;
  if (!holding.length) {
    if (!a.usage?.blocked) return undefined;
    if (activeDry !== undefined) return activeDry;
    const t = tightestResetMs(a);
    return t > now ? t : undefined;
  }
  const times = holding.map(resetMs).filter((t) => t > now);
  if (activeDry !== undefined) return Math.max(activeDry, ...times);
  return times.length === holding.length ? Math.max(...times) : undefined;
}

// Bounds for a relative reset duration parsed from a provider's usage-limit
// message ("Your limit will reset in 2 days, 17 hours.", "Resets in 1h32m53s.").
// Capped at 7 days so malformed or runaway numbers cannot pin a login out.
const MIN_RESET_IN_MS = 60_000;
const MAX_RESET_IN_MS = 7 * 24 * 3600_000;
const DURATION_PART = '(?:days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|[dhms])(?![a-z])';
const RESET_IN_PREFIX = /\b(?:will\s+)?resets?\s+in\s+/gi;
const DURATION_PREFIX = new RegExp(
  `^(\\d+\\s*${DURATION_PART}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s*)\\d+\\s*${DURATION_PART})*)(?=\\s*(?:$|[.!?\\n\\r;()\\]]|,(?!\\s*(?:and\\s+)?\\d)))`,
  'i',
);
const DURATION_TOKEN = new RegExp(`(\\d+)\\s*(${DURATION_PART})`, 'gi');

export function parseResetIn(message: string): number | undefined {
  for (const hit of message.matchAll(RESET_IN_PREFIX)) {
    const rest = message.slice(hit.index + hit[0].length);
    const m = DURATION_PREFIX.exec(rest);
    if (!m) continue;
    let totalMs = 0;
    for (const tok of m[1]!.matchAll(DURATION_TOKEN)) {
      const n = Number(tok[1]);
      const unit = tok[2]!.toLowerCase();
      const mult = unit.startsWith('d') ? 86_400_000 : unit.startsWith('h') ? 3_600_000 : unit.startsWith('m') ? 60_000 : 1_000;
      totalMs += n * mult;
    }
    if (!Number.isFinite(totalMs) || totalMs <= 0) continue;
    return Math.min(MAX_RESET_IN_MS, Math.max(MIN_RESET_IN_MS, totalMs));
  }
  return undefined;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// Claude's absolute reset wording: "resets Dec 17 at 9am (America/Los_Angeles)"
// or "resets 5:30pm (America/Los_Angeles)". Returns UTC epoch ms within
// (now, now + MAX_RESET_IN_MS] so malformed or far-off dates cannot pin a login out.
const RESET_AT_RE = /\bresets?\s+(?:([a-z]{3})\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^()]+)\)/i;

export function parseResetAt(message: string, now: number): number | undefined {
  const m = RESET_AT_RE.exec(message);
  if (!m) return undefined;
  const monStr = m[1]?.toLowerCase();
  const mo = monStr ? MONTHS[monStr] : undefined;
  if (monStr && !mo) return undefined;
  const day = m[2] ? Number(m[2]) : undefined;
  const rawHour = Number(m[3]);
  const minute = m[4] ? Number(m[4]) : 0;
  const ampm = m[5]!.toLowerCase();
  const zone = m[6]!.trim();
  if (rawHour < 1 || rawHour > 12 || minute > 59 || (day !== undefined && (day < 1 || day > 31))) return undefined;
  const hour = (rawHour % 12) + (ampm === 'pm' ? 12 : 0);
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    });
  } catch {
    return undefined;
  }
  const partsOf = (ms: number) => {
    const out: Record<string, number> = {};
    for (const p of fmt.formatToParts(new Date(ms))) if (p.type !== 'literal') out[p.type] = Number(p.value);
    return out;
  };
  const wallToUtc = (y: number, month: number, d: number) => {
    const guess = Date.UTC(y, month - 1, d, hour, minute);
    const p1 = partsOf(guess);
    const off1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute) - guess;
    let t = guess - off1;
    const p2 = partsOf(t);
    const off2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute) - t;
    t = guess - off2;
    const check = partsOf(t);
    if (check.month !== month || check.day !== d) return undefined;
    return t;
  };
  const cur = partsOf(now);
  let target: number | undefined;
  if (mo !== undefined && day !== undefined) {
    const y = mo < cur.month - 6 ? cur.year + 1 : cur.year;
    target = wallToUtc(y, mo, day);
    if (target !== undefined && target <= now && mo < cur.month) target = wallToUtc(cur.year + 1, mo, day);
  } else {
    target = wallToUtc(cur.year, cur.month, cur.day);
    if (target !== undefined && target <= now) {
      const tomorrow = partsOf(now + 24 * 3600_000);
      target = wallToUtc(tomorrow.year, tomorrow.month, tomorrow.day);
    }
  }
  if (target === undefined || !Number.isFinite(target) || target <= now) return undefined;
  if (target - now > MAX_RESET_IN_MS) return undefined;
  return target;
}

export function isClaudeSpendLimit(account: Account, message: string): boolean {
  return account.provider === 'claude' && /\bindividual spend limit\b/i.test(message);
}

// How long a login refused for its spend limit, with no reset named, waits
// before its next try: UNKNOWN_WAIT_MS, doubling each time the try straight
// after a wait is refused again, up to SPEND_LIMIT_MAX_WAIT_MS. The cap can
// last days, and a thread pinned to the login would otherwise send a turn
// (and a note) every half hour for all of them. `last` is the wait before:
// one still running stands (several threads on the login hear the same
// refusal), and one that ended over UNKNOWN_WAIT_MS ago is forgotten.
export const SPEND_LIMIT_MAX_WAIT_MS = 6 * 60 * 60_000;
export type SpendLimitWait = { wait: number; until: number };
export function nextSpendLimitWait(last: SpendLimitWait | undefined, now: number): SpendLimitWait {
  if (last && last.until > now) return last;
  const wait = last && now - last.until <= UNKNOWN_WAIT_MS ? Math.min(last.wait * 2, SPEND_LIMIT_MAX_WAIT_MS) : UNKNOWN_WAIT_MS;
  return { wait, until: now + wait };
}

// When a login that just hit its limit counts as blocked until: an exhausted
// main window resetting, else a relative reset duration named in the error
// message (clamped to [1m, 7d]), else the tightest window resetting, else
// UNKNOWN_WAIT_MS from now.
export function blockedUntil(a: Account, now: number, message = ''): number {
  const main = mainWindows(a);
  const out = main.filter((w) => w.remainingPercent < 1);
  const t = tightestResetMs(a);
  if (out.length && t > now) return t;
  const resetIn = message ? parseResetIn(message) : undefined;
  if (resetIn !== undefined) return now + resetIn;
  if (isClaudeSpendLimit(a, message)) return now + UNKNOWN_WAIT_MS;
  return t > now ? t : now + UNKNOWN_WAIT_MS;
}

// Why a login can't run the next turn, for the move note: "hit its 5-hour
// limit, back at 6:10 pm", or "is down to 6% of its weekly limit, which
// resets Thu 1 pm".
export function limitWhy(a: Account, now: number, hit = false): string {
  // Its last reading's reset would promise room that isn't coming.
  if (a.planEnded) return "has no paid plan any more";
  const w = limitWindow(a);
  const name = w ? (w.kind === 'five_hour' ? '5-hour' : 'weekly') : 'usage';
  const at = w?.resetsAt && Date.parse(w.resetsAt) > now ? resetTime(w.resetsAt, now) : undefined;
  if (hit || a.usage?.blocked || !w || w.remainingPercent < 1) return `hit its ${name} limit${at ? `, back at ${at}` : ''}`;
  return `is down to ${Math.round(w.remainingPercent)}% of its ${name} limit${at ? `, which resets ${at}` : ''}`;
}

// One login's room in a word, for list_accounts and tb pools: "61%",
// "out until 5 am", "room unknown".
export function roomWord(a: Account, now: number): string {
  if (a.planEnded) return 'plan ended';
  if (a.signedOut) return 'signed out';
  if (!loginOk(a)) {
    // Under a spend limit a window with room left doesn't say when it's back.
    const at = spendLimited(a.usage) && !mainWindows(a).some((w) => w.remainingPercent < MIN_ROOM_PERCENT) ? undefined : backAt(a, now);
    const room = accountRoom(a);
    const head = a.usage?.blocked || room === undefined ? 'out' : `${Math.round(room)}%, resting`;
    return at ? `${head} until ${resetTime(new Date(at).toISOString(), now)}` : head;
  }
  const room = accountRoom(a);
  return room === undefined ? 'room unknown' : `${Math.round(room)}%`;
}

// "claude-main 61%, claude-1 16%, claude-3 out until 5 am".
export function poolLine(pool: Pool, accounts: Account[], now: number): string {
  return pool.accountIds.map((id) => {
    const a = accounts.find((x) => x.id === id);
    return a ? `${id} ${roomWord(a, now)}` : `${id} (not found)`;
  }).join(', ');
}

// A pool by id, or by title ignoring case, for tools that take a name.
export function findPool(pools: Pool[], q: string): Pool | undefined {
  const t = q.trim().toLowerCase();
  return pools.find((p) => p.id === q.trim()) ?? pools.find((p) => p.id.toLowerCase() === t || p.title.toLowerCase() === t);
}

// ---------------------------------------------------------- shared pools

// Pools shared between runners through the backend (docs/protocol/settings.md,
// "Pools", "Shared between runners"). Login ids are each runner's own
// (claude-main is a different login on each machine), so a shared pool
// names its logins by provider and email; one with no email known is
// named by the runner that has it and its id there. A login whose email
// another login of its provider on the same runner shares (two config
// folders signed in to one account, issue 18) carries both: its runner
// takes it by id, and the others by email as usual.
export type PoolMember = { provider: Provider; email?: string; runnerId?: string; accountId?: string; backup?: boolean };
export type SharedPool = { id: string; title: string; members: PoolMember[]; folders?: string[]; keepThreads?: boolean; icon?: string };

const emailOf = (a: Account): string | undefined => a.email?.trim().toLowerCase() || undefined;

// The other logins of this one's provider here with the same email.
export function sameEmail(a: Account, accounts: Account[]): Account[] {
  const email = emailOf(a);
  return email ? accounts.filter((x) => x.id !== a.id && x.provider === a.provider && emailOf(x) === email) : [];
}

// One line per group of logins of a provider here sharing an email, for
// tb accounts: "claude-main and claude-2 share an email, ...".
export function sameEmailWarnings(accounts: Account[]): string[] {
  const out: string[] = [];
  const done = new Set<string>();
  for (const a of accounts) {
    if (done.has(a.id)) continue;
    const twins = sameEmail(a, accounts);
    if (!twins.length) continue;
    const ids = [a.id, ...twins.map((x) => x.id)];
    for (const id of ids) done.add(id);
    const names = ids.length === 2 ? ids.join(' and ') : `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`;
    out.push(`${names} share an email, so they share one usage limit, and other runners can't tell them apart in a shared pool.`);
  }
  return out;
}

// `pin` false leaves the id off a shared email, for a backend before
// POOL_PINS_API_VERSION, whose sync:pools hides any member with a runner
// id from the other runners' keys.
export function memberOf(a: Account, runnerId: string, accounts: Account[] = [], pin = true): PoolMember {
  const email = emailOf(a);
  if (!email) return { provider: a.provider, runnerId, accountId: a.id };
  return pin && sameEmail(a, accounts).length ? { provider: a.provider, email, runnerId, accountId: a.id } : { provider: a.provider, email };
}

const memberKey = (m: PoolMember): string => (m.runnerId && m.accountId ? `${m.provider}:${m.runnerId}/${m.accountId}` : `${m.provider}:${m.email!.toLowerCase()}`);

// This runner's login for a member, if it has it: by id when the member
// is this runner's (and the login is still here), else by email.
function localLogin(m: PoolMember, accounts: Account[], runnerId: string): Account | undefined {
  if (m.runnerId === runnerId && m.accountId) {
    const exact = accounts.find((a) => a.provider === m.provider && a.id === m.accountId);
    if (exact) return exact;
  }
  if (!m.email) return undefined;
  const email = m.email.toLowerCase();
  return accounts.find((a) => a.provider === m.provider && emailOf(a) === email);
}

// The shared list as this runner's pools: each with the logins it has, in
// member order, and none it has no login for.
// `loginless` keeps those too, with no accountIds: a folder kept to a pool
// (keepThreads) is kept on a runner with none of its logins as well.
export function fromShared(shared: SharedPool[], accounts: Account[], runnerId: string, loginless = false): Pool[] {
  const out: Pool[] = [];
  for (const p of shared) {
    const ids = [...new Set(p.members.map((m) => localLogin(m, accounts, runnerId)?.id).filter((id): id is string => !!id))];
    if (!ids.length && !loginless) continue;
    const backup: Record<string, boolean> = {};
    for (const id of ids) {
      const matching = p.members.filter((m) => localLogin(m, accounts, runnerId)?.id === id);
      // One main twin keeps the collapsed local login main. No explicit
      // choices stays absent so old configurations retain their shape.
      if (matching.some((m) => m.backup !== undefined)) {
        backup[id] = matching.every((m) => m.backup ?? backupByDefault(m.provider));
      }
    }
    out.push({ id: p.id, title: p.title, accountIds: ids, ...(Object.keys(backup).length ? { backup } : {}), ...(p.folders?.length ? { folders: [...p.folders] } : {}), ...(p.keepThreads ? { keepThreads: true as const } : {}), ...(p.icon ? { icon: p.icon } : {}) });
  }
  return out;
}

// pools.save on this runner, as the new shared list. `saved` is what it was
// given (its own logins, by id); `previous` the list before. Members this
// runner has no login for keep their places, the logins it does have fill
// the places its logins held, in the order given, and any left over join
// the end. Pinned members (another runner's or this runner's own) stay as
// they were while the login they match here is still in the pool, and when
// the saving runner didn't reorder its surviving logins each member stays in
// its existing slot so non-adjacent remote twins keep their order. Pools it
// couldn't see come after its own, unchanged. `pin`: memberOf's.
export function toShared(saved: Pool[], previous: SharedPool[], accounts: Account[], runnerId: string, pin = true): SharedPool[] {
  const seen = (m: PoolMember) => !!localLogin(m, accounts, runnerId);
  const out: SharedPool[] = saved.map((p) => {
    const before = previous.find((x) => x.id === p.id)?.members ?? [];
    const beforeOrder = [...new Set(before.map((m) => localLogin(m, accounts, runnerId)?.id).filter((id): id is string => !!id))];
    const chosen: PoolMember[] = [];
    const chosenKeys = new Set<string>();
    const byKey = new Map<string, PoolMember>();
    const upgradedById = new Map<string, PoolMember>();
    for (const id of p.accountIds) {
      const matching = before.filter((m) => localLogin(m, accounts, runnerId)?.id === id);
      const pinned = matching.filter((m) => !!m.email && !!m.runnerId && !!m.accountId);
      const a = accounts.find((x) => x.id === id);
      const mine = pinned.length ? matching : a ? [memberOf(a, runnerId, accounts, pin)] : [];
      const override = p.backup?.[id];
      const derived = matching.every((m) => m.backup ?? backupByDefault(m.provider));
      const unchangedGroup = mine.length > 1 && (override === undefined || override === derived);
      const hasBackupChoice = matching.some((m) => m.backup !== undefined);
      for (const m of mine) {
        const { backup: _old, ...identity } = m;
        const choice = unchangedGroup ? m.backup : override ?? (hasBackupChoice ? derived : undefined);
        const member = { ...identity, ...(typeof choice === 'boolean' ? { backup: choice } : {}) };
        const key = memberKey(member);
        if (chosenKeys.has(key)) continue;
        chosenKeys.add(key);
        chosen.push(member);
        byKey.set(key, member);
        if (!pinned.length) upgradedById.set(id, member);
      }
    }
    const keptOrder = beforeOrder.filter((id) => p.accountIds.includes(id));
    const inOrder = keptOrder.length > 0 && keptOrder.every((id, i) => p.accountIds[i] === id);
    const members: PoolMember[] = [];
    if (inOrder) {
      const placed = new Set<string>();
      for (const m of before) {
        const localId = localLogin(m, accounts, runnerId)?.id;
        if (!localId) {
          members.push(m);
          continue;
        }
        const nextMember = byKey.get(memberKey(m)) ?? upgradedById.get(localId);
        if (nextMember && !placed.has(memberKey(nextMember))) {
          placed.add(memberKey(nextMember));
          members.push(nextMember);
        }
      }
      for (const m of chosen) {
        if (!placed.has(memberKey(m))) members.push(m);
      }
    } else {
      let next = 0;
      for (const m of before) {
        if (!seen(m)) members.push(m);
        else if (next < chosen.length) members.push(chosen[next++]!);
      }
      members.push(...chosen.slice(next));
    }
    return { id: p.id, title: p.title, members, ...(p.folders?.length ? { folders: [...p.folders] } : {}), ...(p.keepThreads && p.folders?.length ? { keepThreads: true } : {}), ...(p.icon ? { icon: p.icon } : {}) };
  });
  for (const p of previous) {
    if (!out.some((x) => x.id === p.id) && !p.members.some(seen)) out.push(p);
  }
  return out;
}

// A list from the backend or shared-pools.json, with only the known fields;
// anything of the wrong shape is skipped.
export function readShared(raw: unknown): SharedPool[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedPool[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r.id !== 'string' || typeof r.title !== 'string' || !Array.isArray(r.members)) continue;
    const members: PoolMember[] = [];
    for (const m of r.members as Record<string, unknown>[]) {
      if (!m || !(PROVIDERS as readonly unknown[]).includes(m.provider)) continue;
      const member: PoolMember = { provider: m.provider as Provider };
      const pinned = typeof m.runnerId === 'string' && typeof m.accountId === 'string';
      const email = typeof m.email === 'string' ? m.email.trim().toLowerCase() : '';
      if (email) member.email = email;
      else if (!pinned) continue;
      if (pinned) Object.assign(member, { runnerId: m.runnerId, accountId: m.accountId });
      if (typeof m.backup === 'boolean') member.backup = m.backup;
      members.push(member);
    }
    const pool: SharedPool = { id: r.id, title: r.title, members };
    if (Array.isArray(r.folders) && r.folders.every((f) => typeof f === 'string')) {
      const folders = (r.folders as string[]).map((f) => f.trim()).filter(Boolean);
      if (folders.length) pool.folders = folders;
    }
    if (r.keepThreads === true && pool.folders) pool.keepThreads = true;
    if (typeof r.icon === 'string' && r.icon.trim()) pool.icon = r.icon.trim();
    out.push(pool);
  }
  return out;
}
