// Pools: picking a login for a thread, noticing one at its limit, waiting for room and moving the thread to another login (docs/protocol/settings.md, "Pools").
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import fs from 'node:fs';
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { Account, ImageRef, Pool, Provider, UsageWindow, PersistedEvent } from '../protocol.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { outOfNote, poolLoginNote, shortWhen, stoppedOutOfNote } from '../place-notes.ts';
import { cutOut } from '../store.ts';
import { mainCheckoutPath } from '../memory-vault.ts';
import { stripModelSuffix } from '../accounts.ts';
import { accountRoom, MIN_ROOM_PERCENT, resetTime, spendLimited, type UsageReading } from '../usage.ts';
import { DEFAULT_POOL_FOLDERS, peekRunnerJson, readRunnerJson, writeRunnerJson } from '../config.ts';
import { UNKNOWN_WAIT_MS, WAIT_SLACK_MS, backAt, blockedUntil, limitWhy, isBackup, isClaudeSpendLimit, loginOk, nextLogin, nextSpendLimitWait, parseResetAt, parseResetIn, pickInPool, pickLogin, poolAccounts, poolForFolder, poolProviders, readPools, roomWait, validatePools } from '../pools.ts';
import { combineHandoff, HANDOFF_BUDGET, HANDOFF_IMAGE_LIMIT, historyItems, selectHistory } from '../handoff-history.ts';
import { CODEX_CLEARED_NOTE } from '../slash-commands.ts';
import { MAX_IMAGES_PER_SEND } from '../media-quota.ts';
import type { ThreadState } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import { CARRY_ON_BACK, CARRY_ON_MOVED, CARRY_ON_SIGNED_OUT, isCarryOn } from './carry-on.ts';
import { antigravityBestGroupRoom, antigravityGroupWindows, antigravityModelGroup, antigravityRunsBothGroups, exhaustedModelWindow, explicitModelKind, isExhaustedModelWindow, modelAccounts, modelLoginOk, modelRow, modelTitle, ModelListsPending, nativeModelProvider, pickerModelRow, viewForModel, type AntigravityModelGroup } from './models.ts';
import { providerName } from '../providers.ts';
import { refusalHoldMs } from '../sign-in-state.ts';

// A Claude 5-hour rejection ("You've hit your 5-hour limit") should wait on
// the 5-hour window's reset instead of letting blockedUntil pick a tighter
// weekly window (which would block the login for days).
function isClaudeFiveHourMessage(account: Account, message: string): boolean {
  return account.provider === 'claude' && /\b5[- ]hour limit\b/i.test(message);
}
function claudeFiveHourLimit(account: Account, now: number, message: string): { until: number; resetsAt?: string } | undefined {
  if (!isClaudeFiveHourMessage(account, message)) return undefined;
  const fiveHour = account.usage?.windows.find((w) => w.kind === 'five_hour');
  const end = Date.parse(fiveHour?.resetsAt ?? '');
  if (Number.isFinite(end) && end > now) return { until: end, resetsAt: fiveHour!.resetsAt };
  return { until: now + UNKNOWN_WAIT_MS };
}

// A Claude turn that hit a model-specific weekly limit ("You've hit your Fable
// limit") while the login's general windows still have room: returns that
// model's exhausted weekly_model window so the runner records only that window
// at 0% instead of blocking the entire login (Opus/Sonnet can still run).
const CLAUDE_MODEL_LIMIT_FAMILY = /\bhit your (fable|opus|sonnet|haiku|mythos) limit\b/i;
const CLAUDE_GENERAL_LIMIT_TEXT = /\b(?:weekly|5[- ]hour) limit\b/i;

function claudeModelLimit(account: Account, model: string | undefined, now: number, message: string): { window: UsageWindow; room: number; synthetic: boolean } | undefined {
  if (account.provider !== 'claude' || !loginOk(account) || isClaudeSpendLimit(account, message) || isClaudeFiveHourMessage(account, message)) return undefined;
  const family = CLAUDE_MODEL_LIMIT_FAMILY.exec(message)?.[1]?.toLowerCase();
  if (family) {
    const title = `Weekly ${family[0]!.toUpperCase()}${family.slice(1)}`;
    const existing = account.usage?.windows.find((w) => w.kind === 'weekly_model' && w.title.toLowerCase() === title.toLowerCase());
    const existingEnd = existing?.resetsAt ? Date.parse(existing.resetsAt) : NaN;
    const resetIn = message ? parseResetIn(message) : undefined;
    const resetAt = resetIn === undefined && message ? parseResetAt(message, now) : undefined;
    const resetsAt = Number.isFinite(existingEnd) && existingEnd > now
      ? existing!.resetsAt!
      : resetIn !== undefined
        ? new Date(now + resetIn).toISOString()
        : resetAt !== undefined
          ? new Date(resetAt).toISOString()
          : new Date(now + UNKNOWN_WAIT_MS).toISOString();
    const room = existing && !(Number.isFinite(existingEnd) && existingEnd <= now) ? existing.remainingPercent : Infinity;
    return { window: { kind: 'weekly_model', title, remainingPercent: 0, resetsAt }, room, synthetic: !(existing && existing.remainingPercent < 1 && Number.isFinite(existingEnd) && existingEnd > now) };
  }
  if (CLAUDE_GENERAL_LIMIT_TEXT.test(message)) return undefined;
  const known = model ? exhaustedModelWindow(account, model, now) : undefined;
  if (known) return { window: known, room: known.remainingPercent, synthetic: false };
  return undefined;
}

// On a login running both of Antigravity's groups, a turn that ran out spent
// its own model's group, whatever the other's state: the window to record at
// 0% for that group (its tightest, the 5-hour on a tie), until the reset the
// message names, else the window's own, else UNKNOWN_WAIT_MS. Undefined
// anywhere else, where the whole login ran dry (markRanDry).
// Antigravity's own words for its Claude and GPT quota ("⚠ Third-party quota
// reached. ... Resets in 77h19m34s.", 21 Dec 2026) name that group when the
// turn's model is unknown (a small job). On a Gemini model they're taken as
// the whole login out, rather than marking Claude out and carrying on in
// Gemini there into the same refusal.
// The adapter's own error for it says "out of its Claude and GPT quota".
const ANTIGRAVITY_THIRD_PARTY_LIMIT = /\bthird-party (?:quota|usage limit) reached\b|\bout of its (?:5-hour |weekly )?Claude and GPT quota\b/i;

function antigravityGroupLimit(account: Account, model: string | undefined, now: number, message: string): { group: AntigravityModelGroup; window: UsageWindow; room: number; named?: true } | undefined {
  const thirdParty = antigravityRunsBothGroups(account) && ANTIGRAVITY_THIRD_PARTY_LIMIT.test(message);
  const modelGroup = antigravityModelGroup(account, model);
  if (thirdParty && modelGroup === 'gemini') return undefined;
  const group = modelGroup ?? (thirdParty ? 'claude_gpt' : undefined);
  if (!group) return undefined;
  const windows = antigravityGroupWindows(account, group);
  const effective = (w: UsageWindow) => (w.resetsAt && Date.parse(w.resetsAt) <= now ? 100 : w.remainingPercent);
  const isFiveHour = (w: UsageWindow) => w.kind === 'five_hour' || /^5-hour\b/i.test(w.title);
  const resetIn = message ? parseResetIn(message) : undefined;
  // Which window the words name: "5-hour third-party usage limit",
  // "Weekly third-party quota", or a reset further off than 5 hours (77h on
  // 21 Dec), which only the weekly has.
  const fiveHour = /\b5-hour (?:[\w-]+ ){0,3}(?:quota|limit)\b/i.test(message);
  const weekly = !fiveHour && (/\bweekly (?:[\w-]+ ){0,3}(?:quota|limit)\b/i.test(message) || (resetIn !== undefined && resetIn > 5 * 3600_000));
  const named = fiveHour ? windows.find(isFiveHour) : weekly ? windows.find((w) => !isFiveHour(w)) : undefined;
  // The window as the reading would name it, when the reading hasn't it.
  const made: UsageWindow = {
    kind: group === 'gemini' ? (weekly ? 'weekly' : 'five_hour') : (weekly ? 'weekly_model' : 'other'),
    title: `${weekly ? 'Weekly' : '5-hour'}${group === 'gemini' ? '' : ' Claude and GPT'}`,
    remainingPercent: 0,
  };
  const target = named ?? (fiveHour || weekly ? made : [...windows].sort((a, b) => effective(a) - effective(b) || Number(isFiveHour(b)) - Number(isFiveHour(a)))[0] ?? made);
  const targetEnd = target.resetsAt ? Date.parse(target.resetsAt) : NaN;
  const resetsAt = resetIn !== undefined
    ? new Date(now + resetIn).toISOString()
    : Number.isFinite(targetEnd) && targetEnd > now ? target.resetsAt! : new Date(now + UNKNOWN_WAIT_MS).toISOString();
  // The room it had, from the reading (the named window's, so another
  // window coming back doesn't end the hold): none, and only the reset ends it.
  const room = named ? effective(named) : fiveHour || weekly || !windows.length ? Infinity : Math.min(...windows.map(effective));
  return { group, window: { kind: target.kind, title: target.title, remainingPercent: 0, resetsAt }, room, ...(fiveHour || weekly ? { named: true as const } : {}) };
}

function overlayWindow(account: Account, dry: UsageWindow): Account {
  const existing = account.usage?.windows ?? [];
  const match = (w: UsageWindow) => w.kind === dry.kind && (w.kind !== 'weekly_model' && w.kind !== 'other' ? true : w.title === dry.title);
  const i = existing.findIndex(match);
  const windows = i >= 0 ? existing.map((w, idx) => (idx === i ? dry : w)) : [...existing, dry];
  return {
    ...account,
    usage: {
      ...(account.usage ?? { readAt: new Date().toISOString(), source: 'live' as const }),
      windows,
    },
  };
}

// What a usage limit took away, when it makes the pool switch a thread: for
// the amber "Out of …" note the switch leaves (place-notes.ts outOfNote).
// `what` names it ("Claude" on a Google login's Claude and GPT quota, "Fable"
// for a Claude model's own weekly window, "room" for the whole login), and
// `said` opens the box's sentence.
export type RanOut = { what: string; said: string; back?: { label: string; at: number } };

// A model's window or an `agy` group that ran out (window), or the whole
// login (reason: "hit its 5-hour limit").
function ranOutOf(account: Account | undefined, loginTitle: string, model: string | undefined, o: { window?: UsageWindow; group?: AntigravityModelGroup; reason?: string; back?: number }): RanOut {
  const end = o.back ?? (o.window?.resetsAt ? Date.parse(o.window.resetsAt) : NaN);
  const at = Number.isFinite(end) ? end : undefined;
  if (o.window && account) {
    const span = /^(weekly|5-hour|daily)\b/i.exec(o.window.title)?.[1]?.toLowerCase();
    const family = o.window.title.replace(/^(?:weekly|5-hour|daily)\s*/i, '').trim();
    const google = account.provider === 'antigravity';
    let what = o.group === 'gemini' || (google && !family) ? 'Gemini' : family || 'this model';
    // "Claude and GPT" is one quota on Antigravity: name the half the
    // thread was using.
    const title = model ? modelTitle(account, model).toLowerCase() : '';
    const half = what.split(/\s+and\s+/).find((p) => title.startsWith(p.toLowerCase()));
    if (half && half !== what) what = half;
    const said = google
      ? `Your Google login ran out of its ${what} allowance${what === 'Gemini' ? '' : " (Google keeps it separate from Gemini's)"}.`
      : `${loginTitle} ran out of its ${span ? `${span} ` : ''}${what} allowance.`;
    return { what, said, ...(at !== undefined ? { back: { label: what, at } } : {}) };
  }
  return { what: 'room', said: `${loginTitle} ${o.reason ?? 'hit its usage limit'}.`, ...(at !== undefined ? { back: { label: loginTitle, at } } : {}) };
}

function linkedTo(folder: string): string | undefined {
  try {
    return fs.realpathSync(folder);
  } catch {
    return undefined; // gone, or not made yet
  }
}

// Why a message stopped short of a login its thread was just kept off.
export function nowKept(pool: Pool): string {
  return `This folder's threads are now kept on ${pool.title}. Send again and it moves there.`;
}

// Why nothing runs for a kept thread here.
export function keptElsewhere(pool: Pool): string {
  return `This folder's threads are kept on ${pool.title}, and none of its logins are on this machine.`;
}

// For a thread started from one a pool keeps (create's keptPoolId).
export function keptFrom(runner: Runner, rec: ThreadRecord): { keptPoolId?: string } {
  const kept = runner.keptPool(rec);
  return kept ? { keptPoolId: kept.id } : {};
}

// Why a thread can't leave the pool its folder keeps it on.
export function keptRefusal(pool: Pool): string {
  return `This thread stays on ${pool.title}, as its folder's threads are kept on that pool. Change that in Settings > Pools.`;
}

export const poolsPart = {
  // The pools in force: runner.json's, else the built-in ones from the
  // logins found.
  pools(this: Runner, all: Account[] = this.safeAccounts()): Pool[] {
    return this.sharedPools?.pools(all) ?? readPools({ pools: this.cfg.pools, accountNotes: this.cfg.accountNotes }, all, this.cfg.poolFolders ?? DEFAULT_POOL_FOLDERS);
  },

  // The shared list changed (shared-pools.ts): clients hear if this
  // runner's pools did.
  poolsMaybeChanged(this: Runner): void {
    const pools = this.pools();
    const key = JSON.stringify(pools);
    if (key === this.poolsShown) return;
    this.poolsShown = key;
    this.notify({ method: 'pools.updated', params: { pools } });
    // A login added to a pool can carry on its waiting threads.
    this.armRoomTimer();
  },

  listPools(this: Runner): { pools: Pool[] } {
    return { pools: this.pools() };
  },

  // For the small-model layer (models/index.ts): a pool and the logins this
  // runner can use, with the room it knows of, a login that just ran dry
  // counting as blocked.
  smallModelPool(this: Runner, id: string): { pool: Pool; accounts: Account[] } | undefined {
    const accounts = this.usableAccounts();
    const pool = this.pools().find((p) => p.id === id);
    return pool ? { pool, accounts: poolAccounts(pool, accounts) } : undefined;
  },

  // A small-model call found this login out of room: the same as a turn
  // that did. A Claude model-specific limit (e.g. Opus/Fable), or
  // Antigravity's Claude and GPT quota, exhausts only that model window or
  // group instead of blocking the whole login.
  noteRanDry(this: Runner, accountId: string, message = ''): void {
    const account = this.safeAccounts().find((a) => a.id === accountId);
    if (!account) return;
    const groupDry = antigravityGroupLimit(account, undefined, this.clock.now(), message);
    if (groupDry) {
      this.recordAntigravityGroupDry(account.id, groupDry);
      this.armRoomTimer();
      return;
    }
    const modelOnly = claudeModelLimit(account, undefined, this.clock.now(), message);
    if (modelOnly) {
      this.recordClaudeModelDry(account.id, modelOnly);
      this.armRoomTimer();
      return;
    }
    this.markRanDry(account, message);
    this.armRoomTimer();
  },

  // A small-model call found this login refused as signed out: the same as a
  // turn that did, so pools, small jobs and auto-reviews skip it.
  noteSignedOut(this: Runner, accountId: string, message = ''): void {
    const account = this.safeAccounts().find((a) => a.id === accountId);
    if (!account) return;
    this.signIn?.noteRefused(account.id, refusalHoldMs(message));
  },

  // pools.save: replaces the whole list (an empty one goes back to the
  // built-in pools) and tells every client. With a backend of API 38 the
  // list is the shared one, which keeps what this runner can't see
  // (shared-pools.ts); otherwise runner.json's.
  async savePools(this: Runner, raw: unknown): Promise<{ pools: Pool[] }> {
    const checked = validatePools(raw, this.safeAccounts());
    if ('error' in checked) throw new RpcError(ErrorCode.badParams, checked.error);
    // A client from before keepThreads leaves it out: that isn't turning it off.
    const said = new Set((raw as Record<string, unknown>[]).filter((p) => p.keepThreads !== undefined).map((p) => String(p.id).trim()));
    const before = this.pools();
    for (const p of checked.pools) {
      if (!said.has(p.id) && p.folders && before.some((x) => x.id === p.id && x.keepThreads)) p.keepThreads = true;
    }
    if (this.sharedPools?.attached) {
      try {
        await this.sharedPools.save(checked.pools);
      } catch (e) {
        throw new RpcError(ErrorCode.other, `Couldn't save the pools to the backend: ${e instanceof Error ? e.message : String(e)}`);
      }
      const pools = this.pools();
      this.poolsShown = JSON.stringify(pools);
      this.notify({ method: 'pools.updated', params: { pools } });
      this.armRoomTimer();
      return { pools };
    }
    // One keeping its folders whose only agent isn't offered here now isn't
    // in the list a client edits, so its going from it isn't a deletion.
    for (const p of this.poolsWithLoginless()) {
      if (p.keepThreads && !before.some((x) => x.id === p.id) && !checked.pools.some((x) => x.id === p.id)) checked.pools.push(p);
    }
    const json = readRunnerJson(this.cfg.home);
    if (checked.pools.length) json.pools = checked.pools;
    else delete json.pools;
    writeRunnerJson(this.cfg.home, json);
    this.cfg.pools = checked.pools.length ? checked.pools : undefined;
    const pools = this.pools();
    this.poolsShown = JSON.stringify(pools);
    this.notify({ method: 'pools.updated', params: { pools } });
    this.armRoomTimer();
    return { pools };
  },

  // Logins this runner can start a CLI for, with any it found at its limit
  // marked blocked until then (ranDry) and any Claude model-specific holds
  // overlaid at 0% (claudeModelDry).
  usable(this: Runner, all: Account[]): Account[] {
    const now = this.clock.now();
    return all
      .filter((a) => this.adapters[a.provider])
      .map((a) => {
        let out = a;
        const holds = this.claudeModelDry.get(a.id);
        if (holds?.size) {
          for (const [key, hold] of holds) {
            if (hold.until <= now) {
              holds.delete(key);
              continue;
            }
            out = overlayWindow(out, hold.window);
          }
          if (!holds.size) this.claudeModelDry.delete(a.id);
        }
        const until = this.ranDry.get(out.id);
        if (until === undefined || until <= now || out.usage?.blocked) return out;
        return { ...out, usage: { ...(out.usage ?? { windows: [], readAt: this.isoNow(), source: 'live' as const }), blocked: true } };
      });
  },

  usableAccounts(this: Runner): Account[] {
    return this.usable(this.safeAccounts());
  },

  // Active timed block deadline for a login (in-memory ranDry or UsageStore's
  // persisted blockedUntil), so pool waits honor a 30-minute fallback instead
  // of falling back to an unrelated weekly window reset.
  dryUntil(this: Runner, accountId: string): number | undefined {
    const now = this.clock.now();
    const mem = this.ranDry.get(accountId);
    const local = mem !== undefined && mem > now ? mem : this.usage?.blockedUntil?.(accountId);
    const end = Math.max(local ?? 0, this.usage?.sharedSpendRetryAt?.(accountId) ?? 0);
    return end > now ? end : undefined;
  },

  poolById(this: Runner, id: string | undefined): Pool | undefined {
    return id === undefined ? undefined : this.pools().find((p) => p.id === id);
  },

  // Every pool, with those none of whose logins are on this runner.
  poolsWithLoginless(this: Runner): Pool[] {
    const all = this.safeAccounts();
    return this.sharedPools?.poolsWithLoginless(all) ?? readPools({ pools: this.cfg.pools, accountNotes: this.cfg.accountNotes }, all, this.cfg.poolFolders ?? DEFAULT_POOL_FOLDERS, true);
  },

  // The pool a folder keeps its threads on (Pool.keepThreads), if one does:
  // by the repo a worktree there is of, else the folder, or where a link to
  // it goes. It may have no login on this runner, which then can't run the
  // folder's threads at all.
  keptPoolFor(this: Runner, cwd: string, mainCheckout?: string): { pool: Pool; folder: string } | undefined {
    const pools = this.poolsWithLoginless();
    if (!pools.some((p) => p.keepThreads)) return undefined;
    // The same folder in the repo itself (its subfolder may have a pool of
    // its own), before the repo's top.
    const inRepo = mainCheckoutPath(cwd);
    for (const folder of [inRepo === cwd ? undefined : inRepo, mainCheckout, cwd, linkedTo(cwd)]) {
      const pool = folder ? poolForFolder(pools, folder) : undefined;
      if (folder && pool?.keepThreads) return { pool, folder };
    }
    return undefined;
  },

  // The pool a thread is kept on. One that has left the folder stays kept:
  // what it read there goes with it.
  keptPool(this: Runner, rec: Pick<ThreadRecord, 'cwd' | 'worktree' | 'keptPoolId'>): Pool | undefined {
    const here = this.keptPoolFor(rec.cwd, rec.worktree?.mainCheckout)?.pool;
    if (here || !rec.keptPoolId) return here;
    return this.poolsWithLoginless().find((p) => p.id === rec.keptPoolId && p.keepThreads);
  },

  // Refuses a change that would take a thread off the pool its folder keeps
  // it on (threads.update), before anything is changed.
  // `now`: the pool that keeps it already; `kept`: that, or the new folder's.
  checkKeptPool(this: Runner, rec: ThreadRecord, change: { cwd?: string; accountId?: string; poolId?: string | null }): { now?: Pool; kept?: Pool } {
    const now = this.keptPool(rec);
    const next = change.cwd !== undefined ? this.keptPoolFor(change.cwd)?.pool : undefined;
    const kept = now ?? next;
    if (!kept) return {};
    const leaves = change.accountId !== undefined ? !kept.accountIds.includes(change.accountId)
      : change.poolId === null ? !kept.accountIds.includes(rec.accountId)
        : change.poolId !== undefined && change.poolId !== kept.id;
    if (leaves) throw new RpcError(ErrorCode.badParams, keptRefusal(kept));
    if (now && next && now.id !== next.id) throw new RpcError(ErrorCode.badParams, `${keptRefusal(now)} That folder keeps its threads on ${next.title}.`);
    return { ...(now ? { now } : {}), kept };
  },

  // The pool a thread is kept on when `accountId` isn't one of its logins:
  // nothing more of the thread may go there. Asked wherever a message
  // reaches a CLI, as the switch can be turned on, or the thread moved into
  // a kept folder, while one is live or a turn is getting ready.
  offKeptPool(this: Runner, rec: ThreadRecord, accountId: string = rec.accountId): Pool | undefined {
    const kept = this.keptPool(rec);
    return kept && !kept.accountIds.includes(accountId) ? kept : undefined;
  },

  // Before a turn: a thread on a login outside the pool its folder keeps it
  // on (the switch was turned on since, it was moved into the folder, or
  // came from another runner) goes to one in it, with room or not: with
  // none it waits there. False: none of the pool's logins are here.
  holdToKeptPool(this: Runner, st: ThreadState): boolean {
    const { rec } = st;
    const kept = this.keptPool(rec);
    if (!kept) return true;
    const accounts = this.usableAccounts();
    const members = poolAccounts(kept, accounts);
    if (rec.keptPoolId !== kept.id) {
      rec.keptPoolId = kept.id;
      this.markDirty(st);
    }
    const inPool = kept.accountIds.includes(rec.accountId);
    if (inPool && (!rec.poolId || rec.poolId === kept.id)) return true;
    if (!inPool && !members.length) return false;
    rec.poolId = kept.id;
    delete rec.modelFallback;
    this.markDirty(st);
    if (inPool) return true;
    const now = this.clock.now();
    const next = nextLogin(kept, this.modelViews(rec, this.poolTurnAccounts(rec, kept, accounts), now), rec, now, (id) => this.dryUntil(id));
    const to = ('waitUntil' in next ? undefined : members.find((a) => a.id === next.accountId)) ?? members.find((a) => !a.signedOut && !a.planEnded) ?? members[0];
    this.moveLogin(st, to, `Its folder's threads stay on ${kept.title}`);
    return true;
  },

  // A turn stopped by its login (a limit, signed out) on one its folder's
  // threads were kept off meanwhile: it goes to the pool that keeps them,
  // to carry on or wait for room there, never along the old one. True:
  // that's what happened.
  leaveForKept(this: Runner, st: ThreadState): boolean {
    if (!this.offKeptPool(st.rec)) return false;
    if (st.rec.carryOnAtReset === false) this.holdToKeptPool(st);
    else this.endWait(st);
    return true;
  },

  // The pool a new thread with nothing named starts on: the last one named
  // (runner.json's defaults.poolId), else the first pool holding the
  // default account, else the first pool. Only pools with a login this
  // runner can use, and never one kept for certain folders while another
  // will do: its folders' threads get it by poolForFolder, and as the
  // default it sent every other folder's threads after one picked there
  // (6 Dec 2026).
  defaultPoolId(this: Runner, pools: Pool[], usable: Account[], defaultAccount?: string): string | undefined {
    const live = pools.filter((p) => poolAccounts(p, usable).length);
    const open = live.filter((p) => !p.folders?.length);
    const candidates = open.length ? open : live;
    const saved = peekRunnerJson(this.cfg.home).defaults?.poolId ?? this.cfg.defaults.poolId;
    if (saved && open.some((p) => p.id === saved)) return saved;
    const account = defaultAccount ?? this.defaultAccountId();
    return (candidates.find((p) => p.accountIds.includes(account)) ?? candidates[0])?.id;
  },

  // Start in the named, folder or default pool. An advertised model prefers
  // logins with room for it; when none has room and fallback is allowed,
  // picks the next best model/login in the pool instead of starting dry.
  pickForNew(this: Runner, p: { poolId?: string; cwd: string; model?: string; modelFallback?: boolean; scheduleFallback?: boolean; provider?: Provider; onlyProvider?: Provider; probed?: ReadonlySet<string> }): { poolId?: string; accountId: string; useDefaultModel?: true; model?: string } | undefined {
    const accounts = this.usableAccounts().filter((a) => !p.onlyProvider || a.provider === p.onlyProvider);
    const pools = this.pools().filter((x) => poolAccounts(x, accounts).length);
    const named = p.poolId !== undefined;
    const pool = named
      ? pools.find((x) => x.id === p.poolId)
      : poolForFolder(pools, p.cwd) ?? pools.find((x) => x.id === this.defaultPoolId(pools, accounts)) ?? pools[0];
    if (named && !pool) throw new RpcError(ErrorCode.badParams, `No pool called ${p.poolId}. Pools: ${pools.map((x) => x.id).join(', ') || 'none'}`);
    const json = peekRunnerJson(this.cfg.home).defaults;
    const prefer = json?.accountId ?? this.cfg.defaults.accountId;
    const now = this.clock.now();
    const hint = named ? p.provider : undefined;
    let preferredWithoutRoom: string | undefined;
    let matchedKnownModel = false;
    let modelProvider: Provider | undefined;
    if (p.model) {
      const model = p.model;
      // Pools kept for other folders, and logins only they hold, aren't
      // this folder's fallback.
      const here = (x: Pool) => !x.folders?.length || poolForFolder([x], p.cwd) !== undefined;
      const search = pool ? [pool, ...pools.filter((x) => !named && x !== pool && here(x))] : [];
      const pooledIds = new Set(search.flatMap((x) => x.accountIds));
      const kept = new Set(pools.filter((x) => !here(x)).flatMap((x) => x.accountIds));
      const canPin = (a: Account) => !named && !a.signedOut && !a.planEnded && !a.note && !kept.has(a.id);
      const members = accounts.filter((a) => (!hint || a.provider === hint) && (pooledIds.has(a.id) || canPin(a)));
      const matches = modelAccounts(members, model);
      // An unresolved ACP login can still publish the requested picker
      // id, even if another login already lists it as a resolved alias.
      if (!matches.some((a) => pickerModelRow(a, model))) {
        // After createAfterModelProbe has tried an ACP login and its list
        // still failed to load, only block a model no usable login offers.
        const hasUsableMatch = matches.some((a) => !a.signedOut && !a.planEnded);
        const cold = members.filter((a) => a.models === undefined && a.provider !== 'claude' && a.provider !== 'codex'
          && !(p.probed?.has(a.id) && hasUsableMatch));
        if (cold.length) throw new ModelListsPending(cold);
      }
      const pooled = matches.filter((a) => pooledIds.has(a.id));
      const known = pooled.length ? pooled : matches;
      matchedKnownModel = known.length > 0;
      modelProvider = (known.find((a) => a.provider === 'claude') ?? known.find((a) => a.provider === 'codex') ?? known[0])?.provider;
      if (p.modelFallback && pool) preferredWithoutRoom = poolAccounts(pool, known).find((a) => !a.signedOut && !a.planEnded)?.id;
      const candidates = p.modelFallback ? known.filter((a) => modelLoginOk(a, model) && !exhaustedModelWindow(a, model, now)) : known;
      // Both remote pickers show duplicate ids once, with Claude and
      // Codex first. A Mac picker can name its provider.
      const first = candidates.find((a) => a.provider === 'claude') ?? candidates.find((a) => a.provider === 'codex') ?? candidates[0];
      if (first) {
        const eligible = candidates.filter((a) => a.provider === first.provider);
        // Each judged by the room its model's turns have (an `agy` login's
        // Claude and GPT group for a Claude model).
        const seen = eligible.map((a) => viewForModel(a, model));
        let withoutRoom: { poolId: string; accountId: string } | undefined;
        for (const candidate of search) {
          const accountId = pickInPool(candidate, seen, { provider: first.provider, prefer, now });
          if (accountId) return { poolId: candidate.id, accountId };
          const member = poolAccounts(candidate, eligible)[0];
          if (member) withoutRoom ??= { poolId: candidate.id, accountId: member.id };
        }
        if (withoutRoom) return withoutRoom;
        return { accountId: pickLogin(seen, { provider: first.provider, prefer, now }) ?? first.id };
      }

      // Claude as only Google logins list it (named, or by their own id for
      // it) and none can run it: the same model on one of the pool's Claude
      // logins, as a thread already there moves (sameClaudeModel), before Gemini.
      if (pool && known[0]?.provider === 'antigravity' && poolAccounts(pool, known).length && p.modelFallback && !p.onlyProvider) {
        const on = (a: Account) => this.claudeModelOn(known[0], model, a, now);
        const accountId = pickInPool(pool, accounts.filter((a) => on(a) !== undefined), { provider: 'claude', prefer, now });
        if (accountId) return { poolId: pool.id, accountId, model: on(accounts.find((a) => a.id === accountId)!)! };
      }

      // Prefixes are a cold native fallback only once ACP lists are known.
      const native = nativeModelProvider(model);
      if (native) {
        const unprobed = members.filter((a) => a.provider === native && a.models === undefined && this.modelFits(a, model)
          && (!p.modelFallback || !exhaustedModelWindow(a, model, now)));
        for (const candidate of search) {
          const accountId = pickInPool(candidate, unprobed, { provider: native, prefer, now });
          if (accountId) return { poolId: candidate.id, accountId };
        }
      }
    }

    // With no match, use the usual pool. checkSettings explains any model
    // substitution on the login chosen here.
    if (!pool) return undefined;
    const useFallback = Boolean(p.modelFallback && (p.scheduleFallback || matchedKnownModel));
    const providers = poolProviders(pool, accounts);
    const mainProviders = poolProviders(pool, accounts.filter((a) => !isBackup(pool, a)));
    const provider = hint && providers.includes(hint)
      ? hint
      : modelProvider && providers.includes(modelProvider)
        ? modelProvider
        : mainProviders[0] ?? providers[0];
    const fallback = useFallback ? accounts.filter((a) => this.scheduleFallbackModel(a, now) !== null) : accounts;
    // Each as the model a new thread there runs sees it (an `agy` login by
    // that model's group).
    const seen = fallback.map((a) => viewForModel(a, this.newThreadModel(a, now, useFallback)));
    let accountId = pickInPool(pool, seen, { provider, prefer, now });
    if (!accountId && (useFallback || !(p.model && hint === provider))) {
      const next = nextLogin(pool, seen, { accountId: '', provider }, now);
      if (!('waitUntil' in next)) accountId = next.accountId;
    }
    // If there is nothing to fall back to yet, keep the preferred model
    // on the waiting thread. The next login with room can still take it.
    if (!accountId && preferredWithoutRoom) return { poolId: pool.id, accountId: preferredWithoutRoom };
    if (!accountId && useFallback) {
      const canSignIn = (a: Account) => !a.signedOut && !a.planEnded;
      accountId = poolAccounts(pool, fallback).find(canSignIn)?.id ?? poolAccounts(pool, accounts).find(canSignIn)?.id;
    }
    accountId ??= poolAccounts(pool, accounts).find((a) => a.provider === provider)?.id ?? poolAccounts(pool, accounts)[0].id;
    return { poolId: pool.id, accountId, ...(useFallback ? { useDefaultModel: true } : {}) };
  },

  // Undefined leaves the model to the CLI. Null means its known models
  // and default have no room.
  scheduleFallbackModel(this: Runner, account: Account, now: number): string | undefined | null {
    const configured = this.defaultModelFor(account.provider);
    const canRun = (model: string) => !exhaustedModelWindow(account, model, now);
    if (configured && this.modelFits(account, configured) && canRun(configured)) return configured;
    if (account.defaultModel && canRun(account.defaultModel)) return undefined;
    // An `agy` login whose default's group is out: a model from the other.
    if (antigravityRunsBothGroups(account) && account.models?.some((m) => !canRun(m.id))) return account.models.find((m) => canRun(m.id))?.id ?? null;
    const hasModelLimits = account.usage?.windows.some((w) => isExhaustedModelWindow(w, now));
    if (account.provider !== 'claude' || !hasModelLimits) return undefined;
    if (this.modelFits(account, 'opus') && canRun('opus')) return 'opus';
    return account.models?.find((m) => canRun(m.id))?.id ?? null;
  },

  // A pool thread prefers its chosen model while any login in the pool has
  // room for it, and falls back to the next best model/login in the pool when
  // none does — unless a schedule explicitly opted out (`modelFallback: false`).
  allowsModelFallback(this: Runner, rec: ThreadRecord): boolean {
    return Boolean(rec.poolId && rec.modelFallback !== false);
  },

  // The model a turn of this thread would run on a login: its own on its
  // provider's (unless fallback must change it), else what a move there gives
  // it (moveLogin).
  turnModel(this: Runner, rec: ThreadRecord, account: Account, now: number): string | undefined {
    const fallback = this.allowsModelFallback(rec);
    if (account.provider === rec.provider) {
      const model = rec.model ?? account.defaultModel;
      if (!fallback || !model || !exhaustedModelWindow(account, model, now)) return model;
    }
    return this.sameClaudeModel(rec, account, now) ?? this.newThreadModel(account, now, fallback);
  },

  // The Claude model a thread runs through a Google login, as a Claude login
  // offers it, while that login has the model's quota left. Google's Claude
  // allowance is small and apart from Gemini's, and when it ran out the
  // thread went to Gemini though a Claude login in its pool had room (Mike,
  // 22 Dec 2026: keep Opus). The same version, else the family's own row
  // ("opus"). Undefined for any other move.
  sameClaudeModel(this: Runner, rec: ThreadRecord, account: Account, now: number): string | undefined {
    if (rec.provider !== 'antigravity' || account.provider !== 'claude' || !this.allowsModelFallback(rec)) return undefined;
    const own = this.accounts.get(rec.accountId);
    const model = rec.model ?? own?.defaultModel;
    return model ? this.claudeModelOn(own, model, account, now) : undefined;
  },

  // A Google login's Claude model as this Claude login offers it, with quota.
  claudeModelOn(this: Runner, from: Account | undefined, model: string, account: Account, now: number): string | undefined {
    const bare = (m: string) => stripModelSuffix(m).toLowerCase();
    const familyOf = (m: string) => /^claude-(fable|opus|sonnet|haiku|mythos)(?:$|-)/.exec(bare(m))?.[1];
    const id = bare((from && modelRow(from, model)?.model) ?? model);
    const family = familyOf(id);
    if (account.provider !== 'claude' || !family) return undefined;
    const rows = account.models;
    const same = rows
      // The plain row before a [1m] one.
      ? (rows.find((m) => (m.model ?? m.id).toLowerCase() === id && m.id === stripModelSuffix(m.id)) ?? rows.find((m) => bare(m.model ?? m.id) === id)
        ?? rows.find((m) => bare(m.id) === family) ?? rows.find((m) => familyOf(m.model ?? m.id) === family))?.id
      : this.modelFits(account, family) ? family : undefined;
    return same && !exhaustedModelWindow(account, same, now) ? same : undefined;
  },

  // The model a thread new to this login runs there (a new thread naming
  // none, or moveLogin): the fallback model, else the runner's default
  // for the provider, either dropped for the login's own when the login
  // doesn't offer it (checkSettings).
  newThreadModel(this: Runner, account: Account, now: number, fallback: boolean): string | undefined {
    const model = fallback ? this.scheduleFallbackModel(account, now) ?? undefined : this.defaultModelFor(account.provider);
    return (model && this.modelFits(account, model) ? model : undefined) ?? account.defaultModel;
  },

  // The logins as this thread's turns on each would see them (viewForModel),
  // for the pickers and waits: an `agy` login by its model's group.
  modelViews(this: Runner, rec: ThreadRecord, accounts: Account[], now: number): Account[] {
    return accounts.map((a) => viewForModel(a, this.turnModel(rec, a, now)));
  },

  // When a usage limit is why a pool thread's model can't run on its login
  // (needsScheduledFallback): the model's window, or its `agy` group, ran out.
  // What the runner holds as out on this login for this model (a limit a
  // turn hit: an `agy` group, a Claude model's window, the whole login),
  // for the amber note when the move comes before the next turn rather
  // than as the limit hit (a message was queued then). Undefined when
  // nothing ran out, as on a move for low room, or when the login is
  // signed out or its plan ended (no reset brings it back). By the
  // thread's own model there, not a fallback its next turn would take.
  heldRanOut(this: Runner, account: Account, rec: ThreadRecord): RanOut | undefined {
    if (account.signedOut || account.planEnded) return undefined;
    const model = account.provider === rec.provider ? rec.model ?? account.defaultModel : account.defaultModel;
    const now = this.clock.now();
    const group = antigravityModelGroup(account, model);
    const held = group ? this.groupDry.get(account.id)?.get(group) : undefined;
    if (held && held.until > now) return ranOutOf(account, account.title, model, { window: { ...held.window, resetsAt: new Date(held.until).toISOString() }, group: group! });
    const window = model ? exhaustedModelWindow(account, model, now) : undefined;
    if (window) return ranOutOf(account, account.title, model, { window, ...(group ? { group } : {}) });
    const dry = this.dryUntil(account.id);
    if (dry === undefined) return undefined;
    const reason = spendLimited(account.usage) ? 'hit its individual spend limit' : limitWhy(viewForModel(account, model), now, true).split(', back at ')[0]!;
    return ranOutOf(account, account.title, model, { reason, back: dry });
  },

  // A thread that won't carry on by itself stopped at its limit (pinned,
  // or a pool with no login left): no move and no wait, but the same amber note says what ran out and when
  // it's back, its box offering Move to… Before, the phones and the website
  // had only the provider's banner as the reply, which it no longer is.
  stoppedAtLimit(this: Runner, st: ThreadState, own: Account | undefined, model: string | undefined, limitMessage: string, window?: UsageWindow, group?: AntigravityModelGroup): void {
    const { rec } = st;
    const now = this.clock.now();
    const title = own?.title ?? rec.accountId;
    let ranOut: RanOut;
    if (window) ranOut = ranOutOf(own, title, model, { window, ...(group ? { group } : {}) });
    else {
      const view = own ? viewForModel(own, model) : undefined;
      const reason = own && isClaudeSpendLimit(own, limitMessage) ? 'hit its individual spend limit' : view ? limitWhy(view, now, true).split(', back at ')[0]! : 'hit its usage limit';
      const back = view ? backAt(view, now, this.dryUntil(view.id)) : undefined;
      ranOut = ranOutOf(own, title, model, { reason, ...(back !== undefined ? { back } : {}) });
    }
    const onModel = window && model ? (own ? modelTitle(own, model) : model) : undefined;
    const text = stoppedOutOfNote({
      what: ranOut.what,
      said: `${ranOut.said} ${ranOut.back ? "It won't carry on by itself: send a message once it's back, or move it." : "It won't carry on by itself: move it, or send a message to try again."}`,
      on: onModel ? { login: false, name: onModel } : { login: true, name: title },
      ...(ranOut.back ? { back: { ...ranOut.back, short: resetTime(new Date(ranOut.back.at).toISOString(), now) } } : {}),
    }, Intl.DateTimeFormat().resolvedOptions().timeZone);
    this.emit(st, { type: 'system.note', text, login: true }, st.rt.turn?.turnId);
    this.markDirty(st);
  },

  modelRanOut(this: Runner, rec: ThreadRecord, account: Account): RanOut | undefined {
    const model = rec.model ?? account.defaultModel;
    const window = model ? exhaustedModelWindow(account, model, this.clock.now()) : undefined;
    if (!window) return undefined;
    const group = antigravityModelGroup(account, model);
    return ranOutOf(account, account.title, model, { window, ...(group ? { group } : {}) });
  },

  needsScheduledFallback(this: Runner, rec: ThreadRecord, account: Account): boolean {
    if (!this.allowsModelFallback(rec)) return false;
    const model = rec.model ?? account.defaultModel;
    const now = this.clock.now();
    if (!model) return typeof this.scheduleFallbackModel(account, now) === 'string';
    const currentCatalogPending = rec.accountId === account.id && account.models === undefined;
    return Boolean((rec.model && !currentCatalogPending && !this.modelFits(account, model)) || exhaustedModelWindow(account, model, now));
  },

  // The current login can resume while its catalog loads after a restart.
  poolModelMatches(this: Runner, rec: ThreadRecord, pool: Pool, accounts: Account[]): Account[] {
    const { model, explicitModel } = rec;
    if (!model || !explicitModel) return accounts;
    const peers = poolAccounts(pool, accounts).filter((a) => a.provider === rec.provider);
    const current = peers.find((a) => a.id === rec.accountId && a.models === undefined);
    const matches = explicitModel === 'unresolved'
      ? modelAccounts(peers, model)
      : peers.filter((a) => explicitModel === 'pickerId' ? pickerModelRow(a, model) !== undefined : modelRow(a, model)?.model === model);
    if (current) matches.push(current);
    return matches;
  },

  poolSelectedModelHasRoom(this: Runner, rec: ThreadRecord, account: Account, now: number): boolean {
    const configured = this.defaultModelFor(account.provider);
    const selected = account.provider === rec.provider
      ? rec.model ?? account.defaultModel
      : configured && this.modelFits(account, configured) ? configured : account.defaultModel;
    // An unknown CLI default is not a candidate when we know some of its
    // possible models are exhausted. Use the known alternatives instead.
    if (!selected) return account.provider !== 'claude' || !account.usage?.windows.some(w => isExhaustedModelWindow(w, now));
    return !exhaustedModelWindow(account, selected, now);
  },

  // This list drives retries, moves and wakeups. Even when model fallback is
  // disabled (strict schedule), logins whose chosen model window is exhausted
  // are excluded so retries never bounce between two exhausted logins.
  poolTurnAccounts(this: Runner, rec: ThreadRecord, pool: Pool, accounts: Account[] = this.usableAccounts(), _deferred = false): Account[] {
    const matches = this.poolModelMatches(rec, pool, accounts);
    const now = this.clock.now();
    const preferred = matches.filter(a => this.poolSelectedModelHasRoom(rec, a, now));
    const fallback = this.allowsModelFallback(rec);
    if (!fallback || (rec.explicitModel && preferred.some((a) => modelLoginOk(a, rec.model ?? a.defaultModel)))) return preferred;
    const runsOwn = (a: Account) => a.provider === rec.provider && preferred.includes(a) && !this.needsScheduledFallback(rec, a);
    // Claude on a Google login: another Google login that can run it, else the
    // pool's Claude logins with room for the same model, before any other model.
    const members = poolAccounts(pool, accounts);
    // A thread with no model of its own is on its login's default, so a peer
    // with another default (Gemini) can't run it.
    const ownDefault = this.accounts.get(rec.accountId)?.defaultModel;
    const runsSame = (a: Account) => runsOwn(a) && (Boolean(rec.model) || a.defaultModel === ownDefault);
    const here = members.filter((a) => runsSame(a) && modelLoginOk(a, rec.model ?? a.defaultModel));
    // One left to run it: there, not Gemini on the login it's on.
    if (here.length && rec.provider === 'antigravity' && /^claude-/i.test(rec.model ?? ownDefault ?? '')) return here;
    if (!here.length) {
      const same = members.filter((a) => loginOk(a) && this.sameClaudeModel(rec, a, now) !== undefined);
      if (same.length) return same;
    }
    return accounts.filter(a => runsOwn(a) || this.scheduleFallbackModel(a, now) !== null);
  },

  // A pool wait can wait for a model reset even when the login still
  // has general room. Both quotas have to be ready on the same login.
  poolRoomWait(this: Runner, rec: ThreadRecord, pool: Pool, accounts: Account[] = this.usableAccounts(), now: number = this.clock.now(), deferred = false): ReturnType<typeof roomWait> {
    const matches = this.poolModelMatches(rec, pool, accounts);
    const fallback = this.allowsModelFallback(rec);
    if (!fallback && !deferred) return roomWait(pool, this.modelViews(rec, matches, now), now, (id) => this.dryUntil(id));
    const hasModel = (a: Account, at: number) => (matches.includes(a) && this.poolSelectedModelHasRoom(rec, a, at))
      || (fallback && this.scheduleFallbackModel(a, at) !== null);
    let first = Infinity;
    let accountId: string | undefined;
    for (const account of poolAccounts(pool, accounts)) {
      if (account.signedOut || account.planEnded) continue;
      // A fallback can run either of an `agy` login's groups: the
      // first back counts.
      const models = fallback && antigravityRunsBothGroups(account)
        ? [...new Map((account.models ?? []).map((m) => [antigravityModelGroup(account, m.id), m.id])).values()]
        : [this.turnModel(rec, account, now)];
      const backs = models.map((m) => viewForModel(account, m)).map((seen) => (loginOk(seen) ? now : backAt(seen, now, this.dryUntil(account.id)))).filter((t): t is number => t !== undefined);
      if (!backs.length) continue;
      let reset = Math.min(...backs);
      if (!hasModel(account, reset)) {
        const resets = (account.usage?.windows ?? [])
          .filter((w) => isExhaustedModelWindow(w, reset))
          .map((w) => Date.parse(w.resetsAt ?? ''))
          .filter(Number.isFinite)
          .sort((a, b) => a - b);
        reset = resets.find((at) => hasModel(account, at)) ?? Infinity;
      }
      if (reset > now && reset < first) {
        first = reset;
        accountId = account.id;
      }
    }
    return accountId
      ? { waitUntil: new Date(first + WAIT_SLACK_MS).toISOString(), accountId }
      : { waitUntil: new Date(now + UNKNOWN_WAIT_MS).toISOString() };
  },

  // A turn ended failed with errorKind usageLimit. A pool thread marks the
  // login blocked, moves to the next login with room and carries on by
  // itself; a pool with nothing left waits. A pinned thread never moves:
  // it waits for its own login to reset and carries on then. Either wait
  // is skipped when Mike turned carrying on off (carryOnAtReset).
  onUsageLimit(this: Runner, st: ThreadState, turnId: string, limitMessage = ''): void {
    const { rec } = st;
    // So turning carrying on back on later knows this turn stopped at a limit.
    // The login the turn ran on. If Mike moved the thread off it mid-turn,
    // that login is the one that's out, and the thread stays where he put
    // it, not stopped at a limit there.
    const ranOn = st.rt.sessionAccountId ?? rec.accountId;
    if (ranOn !== rec.accountId) {
      const old = this.usableAccounts().find((a) => a.id === ranOn);
      if (old) {
        const now = this.clock.now();
        const oldModel = (st.rt.ranWith ? st.rt.ranWith.model : rec.model) ?? st.rt.sessionModel ?? old.defaultModel;
        const groupDry = antigravityGroupLimit(old, oldModel, now, limitMessage);
        const claudeModelOnly = !groupDry ? claudeModelLimit(old, oldModel, now, limitMessage) : undefined;
        if (groupDry) this.recordAntigravityGroupDry(old.id, groupDry);
        else if (claudeModelOnly) this.recordClaudeModelDry(old.id, claudeModelOnly);
        else this.markRanDry(old, limitMessage);
      }
      return;
    }
    rec.limitHitTurn = turnId;
    // On a login the kept pool shares with its old one: judged by the kept.
    if (!this.offKeptPool(rec)) this.holdToKeptPool(st);
    const own = this.usableAccounts().find((a) => a.id === rec.accountId);
    if (own && isClaudeFiveHourMessage(own, limitMessage)) rec.limitHitKind = 'five_hour';
    else delete rec.limitHitKind;
    this.markDirty(st);
    const pool = this.poolById(rec.poolId);
    if (!pool) {
      // Pinned, it stays, but its login is still out for everything else
      // that picks one (pools, small jobs, lab reviews), unless the turn's
      // own model is what ran out. Before, only a pool thread marked it: a
      // Grok review thread (pinned) found grok-main out of its balance (a
      // 402 while its reading showed room) and the next review went to it
      // again, all afternoon (4 Dec 2026).
      // The model the turn ran on, not one picked since.
      const model = (st.rt.ranWith ? st.rt.ranWith.model : rec.model) ?? st.rt.sessionModel ?? own?.defaultModel;
      const now = this.clock.now();
      const agyGroupDry = own ? antigravityGroupLimit(own, model, now, limitMessage) : undefined;
      const claudeModelOnly = own && !agyGroupDry ? claudeModelLimit(own, model, now, limitMessage) : undefined;
      if (own && agyGroupDry) {
        this.recordAntigravityGroupDry(own.id, agyGroupDry);
        this.armRoomTimer();
      } else if (own && claudeModelOnly) {
        this.recordClaudeModelDry(own.id, claudeModelOnly);
        this.armRoomTimer();
      } else if (own) {
        this.markRanDry(own, limitMessage);
        this.armRoomTimer();
      }
      if (this.bucket(rec) !== 'inbox' || rec.queue.length) return;
      if (this.leaveForKept(st)) return;
      if (rec.carryOnAtReset === false) {
        // Read again: marked out just now, so it says when it's back.
        this.stoppedAtLimit(st, this.usableAccounts().find((a) => a.id === rec.accountId), model, limitMessage, agyGroupDry?.window ?? claudeModelOnly?.window, agyGroupDry?.group);
        return;
      }
      this.waitForOwnLogin(st, 'hit its usage limit.', limitMessage, agyGroupDry?.window ?? claudeModelOnly?.window, agyGroupDry?.group);
      return;
    }
    const now = this.clock.now();
    const was = own;
    const model = (st.rt.ranWith ? st.rt.ranWith.model : rec.model) ?? st.rt.sessionModel ?? was?.defaultModel;
    const agyGroupDry = was ? antigravityGroupLimit(was, model, now, limitMessage) : undefined;
    if (was && agyGroupDry) this.recordAntigravityGroupDry(was.id, agyGroupDry);
    const claudeModelOnly = was && !agyGroupDry ? claudeModelLimit(was, model, now, limitMessage) : undefined;
    if (was && claudeModelOnly) this.recordClaudeModelDry(was.id, claudeModelOnly);
    const modelLimit = agyGroupDry?.window ?? claudeModelOnly?.window;
    if (was && !modelLimit) this.markRanDry(was, limitMessage);
    if (this.bucket(rec) !== 'inbox') return;
    // A message sent meanwhile goes next; the before-a-turn check moves it.
    if (rec.queue.length) return;
    if (this.leaveForKept(st)) return;
    const fallback = this.allowsModelFallback(rec);
    const rawAccounts = modelLimit && was
      ? this.usableAccounts().map((a) => (a.id === was.id ? overlayWindow(a, modelLimit) : a))
      : this.usableAccounts();
    const accounts = this.poolTurnAccounts(rec, pool, rawAccounts);
    const after = rawAccounts.find((a) => a.id === rec.accountId) ?? was;
    const title = was?.title ?? rec.accountId;
    const waits = rec.carryOnAtReset !== false;
    // A carry-on that runs dry too moves on again while another login has
    // room (Mike, 12 Nov: it should just carry on). It can't loop: each
    // login that runs dry is marked blocked until its window resets.
    const next = nextLogin(pool, this.modelViews(rec, accounts, now), modelLimit && fallback ? { ...rec, accountId: '' } : rec, now, (id) => this.dryUntil(id));
    if ('waitUntil' in next) {
      if (waits) {
        const lead = rec.explicitModel && rec.model && !fallback
          ? `No login in ${pool.title} has room for ${was ? modelTitle(was, rec.model) : rec.model}.`
          : `Every login in ${pool.title} is out of room.`;
        this.startWait(st, fallback || modelLimit ? this.poolRoomWait(rec, pool, rawAccounts, now, Boolean(modelLimit && !fallback)) : next, lead);
      } else {
        // Nowhere to go and not carrying on by itself: stopped, as a
        // pinned thread is, with the same amber note.
        this.stoppedAtLimit(st, this.usableAccounts().find((a) => a.id === rec.accountId), model, limitMessage, modelLimit, agyGroupDry?.group);
      }
      return;
    }
    const reason = was && isClaudeSpendLimit(was, limitMessage) ? 'hit its individual spend limit' : after ? limitWhy(viewForModel(after, model), now, true).split(', back at ')[0]! : 'hit its usage limit';
    const ranOut = modelLimit
      ? ranOutOf(was, title, model, { window: modelLimit, ...(agyGroupDry ? { group: agyGroupDry.group } : {}) })
      : ranOutOf(was, title, model, { reason, ...(after ? { back: backAt(viewForModel(after, model), now, this.dryUntil(after.id)) } : {}) });
    this.moveLogin(st, accounts.find((a) => a.id === next.accountId)!, `${title} ${modelLimit ? `hit its ${modelLimit.title} limit` : reason}`, ranOut);
    this.carryOn(st, CARRY_ON_MOVED);
  },

  // A turn ended failed with its Claude or Codex login refused (errorKind
  // auth). The login already counts as signed out (SignInState.noteRefused).
  // A pool thread moves to the next login with room and carries on; with none,
  // or pinned to that login, it stays put with the sign-in banner naming the
  // login. Signing back in (a new Claude loginExpiresAt or Codex auth.json
  // rewrite) takes the refusal back.
  onSignedOut(this: Runner, st: ThreadState): void {
    const { rec } = st;
    // If Mike moved the thread off it mid-turn, that old login was marked
    // refused by completeTurn/failTurn and the thread stays where he put it.
    const ranOn = st.rt.sessionAccountId ?? rec.accountId;
    if (ranOn !== rec.accountId) return;
    if (!this.offKeptPool(rec)) this.holdToKeptPool(st);
    const pool = this.poolById(rec.poolId);
    if (this.bucket(rec) !== 'inbox' || rec.queue.length) return;
    if (!pool || this.offKeptPool(rec)) {
      this.leaveForKept(st);
      return;
    }
    const accounts = this.usableAccounts();
    const was = accounts.find((a) => a.id === rec.accountId);
    // Claude, Codex and Antigravity refusals are remembered by SignInState so a
    // pool can't bounce between two refused logins.
    if (was?.provider !== 'claude' && was?.provider !== 'codex' && was?.provider !== 'antigravity') return;
    // Remember every refused login on this failover chain so even a Runner
    // without SignInState (tests, forks) can never bounce between two refused
    // logins indefinitely.
    const refused = (st.rt.authRefused ??= new Set());
    refused.add(rec.accountId);
    const signedIn = accounts.map((a) => (refused.has(a.id) ? { ...a, signedOut: true } : a));
    const eligible = this.poolTurnAccounts(rec, pool, signedIn);
    const now = this.clock.now();
    const next = nextLogin(pool, this.modelViews(rec, eligible, now), rec, now, (id) => this.dryUntil(id));
    if ('waitUntil' in next) {
      if (this.allowsModelFallback(rec) && rec.carryOnAtReset !== false && poolAccounts(pool, signedIn).some((a) => !a.signedOut && !a.planEnded)) {
        this.startWait(st, this.poolRoomWait(rec, pool, signedIn), `${was.title} is signed out and the pool's other available logins are out of room.`);
      }
      return;
    }
    this.moveLogin(st, accounts.find((a) => a.id === next.accountId)!, `${was?.title ?? rec.accountId} is signed out`);
    this.carryOn(st, CARRY_ON_SIGNED_OUT);
  },

  // An `agy` group a turn ran out of: its window at 0% now, and held there
  // until its reset or a reading with more room in that group than it had
  // when it ran out (holdAntigravityGroups), as markRanDry holds a login: the
  // next reading, taken moments later, can still show the room it refused.
  // A refusal while it's held keeps the hold's room (the 0% the window shows
  // then is the hold's own), and its end only moves later.
  recordAntigravityGroupDry(this: Runner, accountId: string, dry: { group: AntigravityModelGroup; window: UsageWindow; room: number; named?: true }): void {
    let window = dry.window;
    const until = Date.parse(window.resetsAt ?? '');
    if (Number.isFinite(until)) {
      const holds = this.groupDry.get(accountId) ?? new Map();
      const prev = holds.get(dry.group);
      const held = prev && prev.until > this.clock.now() ? prev : undefined;
      // A hold that ends later stands as it is, its window and room too: a
      // 5-hour refusal doesn't take over a weekly hold.
      if (held && held.until >= until) window = held.window;
      const same = held?.window.title === window.title;
      const keep = held && (same || held.until >= until);
      const named = same ? held.named ?? dry.named : keep ? held.named : dry.named;
      holds.set(dry.group, { window, until: Math.max(until, held?.until ?? 0), room: keep ? held.room : dry.room, ...(named ? { named } : {}) });
      this.groupDry.set(accountId, holds);
    }
    try {
      this.usage?.record(accountId, { windows: [window] });
    } catch (e) {
      this.log.warn('could not record an Antigravity group usage limit', { accountId, error: String(e) });
    }
  },

  // A reading of an `agy` login, with each group a turn ran out of still at
  // 0% (recordAntigravityGroupDry) unless the reading has more room in it now
  // than then, or its reset has passed. A reading that shows any of the
  // group's windows out gives the hold its end, earlier or later than the
  // one it had (often a guess): the last of those windows' resets, as the
  // group is back only when each is. One showing room leaves it.
  holdAntigravityGroups(this: Runner, accountId: string, reading: UsageReading): UsageReading {
    const holds = this.groupDry.get(accountId);
    if (!holds?.size) return reading;
    const now = this.clock.now();
    const account: Account = { id: accountId, provider: 'antigravity', title: '', configDir: '', usage: { readAt: new Date(now).toISOString(), source: 'live', windows: reading.windows } };
    let windows = reading.windows;
    for (const [group, hold] of holds) {
      // A hold on the window the agent's words named is judged by that
      // window alone (a reading without it leaves the hold as it is), so the
      // group's other one coming back or running out doesn't move it; a
      // guessed one, by the whole group.
      const inGroup = antigravityGroupWindows(account, group);
      const own = hold.named ? inGroup.filter((w) => w.title === hold.window.title) : inGroup;
      const was = hold.until;
      const ends = own.filter((w) => w.remainingPercent < MIN_ROOM_PERCENT).map((w) => Date.parse(w.resetsAt ?? '')).filter(Number.isFinite);
      if (ends.length) {
        hold.until = Math.max(...ends);
        hold.window = { ...hold.window, resetsAt: new Date(hold.until).toISOString() };
      }
      const room = own.length ? Math.min(...own.map((w) => w.remainingPercent)) : undefined;
      // A reading that shows it out is its room from now on (as dryRoom),
      // so the next one with more counts it back, reset named or not.
      // Back means room to work in again, not just a little less spent.
      if (room !== undefined && room < MIN_ROOM_PERCENT) hold.room = Math.min(hold.room, room);
      if (hold.until <= now || (room !== undefined && room > hold.room && room >= MIN_ROOM_PERCENT)) {
        holds.delete(group);
        this.shortenOwnWaits(accountId, group, now);
        continue;
      }
      if (hold.until < was) this.shortenOwnWaits(accountId, group, hold.until);
      const at = windows.findIndex((w) => w.kind === hold.window.kind && w.title === hold.window.title);
      windows = at >= 0 ? windows.map((w, i) => (i === at ? { ...w, remainingPercent: 0, resetsAt: hold.window.resetsAt } : w)) : [...windows, hold.window];
    }
    if (!holds.size) this.groupDry.delete(accountId);
    return windows === reading.windows ? reading : { ...reading, windows };
  },

  // A Claude model-specific window (e.g. Weekly Fable) that a turn ran out of:
  // held at 0% until its reset or a reading with strictly more room than it
  // had when refused, so stale readings from another model's session cannot
  // reopen the exhausted model and cause carry-ons to bounce.
  recordClaudeModelDry(this: Runner, accountId: string, dry: { window: UsageWindow; room: number; synthetic: boolean }): void {
    let window = dry.window;
    const key = window.title.toLowerCase();
    const until = Date.parse(window.resetsAt ?? '');
    if (Number.isFinite(until)) {
      const holds = this.claudeModelDry.get(accountId) ?? new Map();
      const prev = holds.get(key);
      const held = prev && prev.until > this.clock.now() ? prev : undefined;
      if (held && held.until > until) window = { ...window, resetsAt: held.window.resetsAt };
      holds.set(key, { window, until: Math.max(until, held?.until ?? 0), room: held?.room ?? dry.room });
      this.claudeModelDry.set(accountId, holds);
      const email = this.safeAccounts().find((a) => a.id === accountId)?.email;
      if (email && !this.dryEmail?.has(accountId)) this.dryEmail?.set(accountId, email.toLowerCase());
    }
    if (dry.synthetic) {
      try {
        this.usage?.record(accountId, { windows: [window] });
      } catch (e) {
        this.log.warn('could not record a Claude model usage limit', { accountId, error: String(e) });
      }
    }
  },

  holdClaudeModelWindows(this: Runner, accountId: string, windows: UsageWindow[]): UsageWindow[] {
    const holds = this.claudeModelDry.get(accountId);
    if (!holds?.size) return windows;
    const now = this.clock.now();
    let out = windows;
    for (const [key, hold] of holds) {
      const i = out.findIndex((w) => w.kind === 'weekly_model' && w.title.toLowerCase() === key);
      const seen = i >= 0 ? out[i] : undefined;
      const seenReset = seen?.resetsAt ? Date.parse(seen.resetsAt) : NaN;
      if (seen && seen.remainingPercent < MIN_ROOM_PERCENT) {
        hold.room = Math.min(hold.room, seen.remainingPercent);
        if (Number.isFinite(seenReset) && seenReset > now) {
          hold.until = seenReset;
          hold.window = { ...hold.window, resetsAt: seen.resetsAt };
        }
      }
      const advancedReset = Number.isFinite(seenReset) && seenReset > hold.until;
      const clearlyBack = seen && seen.remainingPercent >= MIN_ROOM_PERCENT && (advancedReset || (seen.remainingPercent > hold.room && (hold.room > 0 || seen.remainingPercent >= 50)));
      if (hold.until <= now || clearlyBack) {
        holds.delete(key);
        continue;
      }
      if (i >= 0) out = out.map((w, idx) => (idx === i ? { ...w, remainingPercent: 0, resetsAt: hold.window.resetsAt } : w));
    }
    if (!holds.size) this.claudeModelDry.delete(accountId);
    return out;
  },

  // Pinned threads waiting on this login for this `agy` group: a wait
  // longer than `at` (the group's hold ending earlier, or now, back) ends
  // then, when endWait looks again (armRoomTimer, which recordReading runs).
  shortenOwnWaits(this: Runner, accountId: string, group: AntigravityModelGroup, at: number): void {
    const account = this.safeAccounts().find((a) => a.id === accountId);
    if (!account) return;
    const now = this.clock.now();
    for (const st of this.threads.values()) {
      const { rec } = st;
      const w = rec.waitingForRoom;
      if (!w || rec.accountId !== accountId || this.poolById(rec.poolId)) continue;
      if (st.rt.waitGroup !== group && antigravityModelGroup(account, this.turnModel(rec, account, now)) !== group) continue;
      const until = at + (at > now ? WAIT_SLACK_MS : 0);
      if (Date.parse(w.until) <= until) continue;
      rec.waitingForRoom = { ...w, until: new Date(until).toISOString() };
      this.markDirty(st);
    }
  },

  // A login a turn or small job found at its limit counts as blocked until its
  // window resets (or the error's reset time, else 30 minutes), here and in
  // the UsageStore, which tells clients. The reading may already say so.
  markRanDry(this: Runner, account: Account, message = ''): void {
    const now = this.clock.now();
    const shortLimit = claudeFiveHourLimit(account, now, message);
    let until = shortLimit ? shortLimit.until : blockedUntil(account, now, message);
    const spendLimit = isClaudeSpendLimit(account, message);
    // A spend limit that named no reset (blockedUntil's unknown wait) waits
    // longer each time the try after the wait is refused again. A reset the
    // message names stands, even one of 30 minutes.
    if (spendLimit && !shortLimit && parseResetIn(message) === undefined && until === now + UNKNOWN_WAIT_MS) {
      const next = nextSpendLimitWait(this.spendLimitWaits.get(account.id), now);
      this.spendLimitWaits.set(account.id, next);
      until = next.until;
    }
    const prev = this.ranDry.get(account.id) ?? 0;
    // Still dry from an earlier turn: its block (which this turn's reading
    // may show as the account's own) isn't a new reading of its room.
    const stillDry = prev > now && this.dryRoom.has(account.id);
    // Never shorten an existing longer block (e.g. a weekly limit already in
    // effect), nor the end the store already has for it (the reset a
    // rejection named, hours off): waits would end early, and a reading
    // while it's dry would write the shorter end over it (Runner.onOutput).
    const stored = this.usage?.blockedUntil?.(account.id);
    const mine = shortLimit ? Math.max(prev, until) : until;
    this.ranDry.set(account.id, stored !== undefined && stored > mine ? stored : mine);
    this.readBack.delete(account.id);
    // The room it read as when it ran dry, so only a reading with more than
    // that counts as back (recordReading): a provider can refuse (a 402)
    // while its own reading still shows room, and reading the same room
    // again shouldn't send the thread back to be refused every 10 minutes.
    // With no reading yet, the one its CLI takes after the turn sets it
    // (Runner.onOutput, limits); none at all, and only the block's own end
    // lets it back.
    if (!stillDry) {
      const multiRoom = antigravityRunsBothGroups(account) ? antigravityBestGroupRoom(account.usage?.windows ?? []) : undefined;
      this.dryRoom.set(account.id, account.usage?.blocked ? 0 : (multiRoom ?? accountRoom(account) ?? Infinity));
      if (account.email) this.dryEmail?.set(account.id, account.email.toLowerCase());
      else this.dryEmail?.delete(account.id);
    }
    // The reading may already say so, with when it ends: that end stands. A
    // block with none (a rejection that named no reset) gets this one, or
    // nothing would end it if plan reads are unavailable (a year token).
    const hasEnd = this.usage?.blockedUntil?.(account.id) !== undefined || (account.usage?.windows ?? []).some((w) => w.remainingPercent < 1 && w.resetsAt && Date.parse(w.resetsAt) > now);
    if (account.usage?.blocked && hasEnd && !spendLimit) return;
    try {
      // Only write a 0% five-hour window when we have its real future reset
      // time; a synthetic 0% window without resetsAt never expires in
      // UsageStore and would pin accountRoom() to 0 indefinitely.
      this.usage?.record(
        account.id,
        shortLimit?.resetsAt
          ? { blocked: true, windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 0, resetsAt: shortLimit.resetsAt }] }
          : { windows: [], blocked: true, blockedUntil: this.ranDry.get(account.id), ...(spendLimit ? { spendLimit } : {}) },
      );
    } catch (e) {
      this.log.warn('could not record a usage limit', { accountId: account.id, error: String(e) });
    }
  },

  // Moves a pool thread onto another login from its next turn: a new
  // session on it, carrying the transcript across between Claude logins
  // (carryTranscript), else with a handoff note. Another provider takes
  // its own default model and effort, like any provider change. The move
  // is a note in the transcript.
  // With `ranOut`, a usage limit forced it: the note is the amber "Out of
  // …" one (place-notes.ts outOfNote) in place of "Moved to" or "Model
  // changed".
  moveLogin(this: Runner, st: ThreadState, to: Account, why: string, ranOut?: RanOut): void {
    const { rec, rt } = st;
    const previousModel = this.modelLabel(rec);
    // The models by name, for the "Out of" note: none when the login's
    // default isn't known.
    const modelName = (account: Account | undefined): string | undefined => {
      const id = rec.model ?? account?.defaultModel;
      return id && account ? modelTitle(account, id) : id;
    };
    const fromAccount = this.accounts.get(rec.accountId);
    const fromLogin = fromAccount?.title ?? rec.accountId;
    const fromModel = modelName(fromAccount);
    const modelUnavailable = this.needsScheduledFallback(rec, to);
    // Read before the thread changes login and provider below.
    const sameModel = this.sameClaudeModel(rec, to, this.clock.now());
    const accountChanged = rec.accountId !== to.id;
    if (accountChanged) {
      if (rec.sessionUsed || rt.session) rec.handoff ??= { fromCwd: rec.moved?.fromCwd ?? rec.cwd, fromAccountId: rec.accountId };
      delete rec.moved;
    }
    rec.accountId = to.id;
    // The app keeps this note on show by its shape, "Moved to <login>:
    // <why>" (is_login_note in desktop/core/src/reducer/row.rs), so Mike
    // sees a thread change login by itself. Reword it there too.
    let note = `${why}.`;
    const providerChanged = to.provider !== rec.provider;
    if (providerChanged) {
      rec.provider = to.provider;
      delete rec.allowRules;
      delete rec.cliVersion;
    }
    if (providerChanged || modelUnavailable) {
      const fallback = this.allowsModelFallback(rec);
      const model = sameModel ?? (fallback ? this.scheduleFallbackModel(to, this.clock.now()) ?? undefined : this.defaultModelFor(to.provider));
      // The same model there is still the one picked; any other isn't.
      if (sameModel && rec.explicitModel) rec.explicitModel = explicitModelKind(to, sameModel);
      else if (fallback) delete rec.explicitModel;
      const checked = this.checkSettings(to, model, (sameModel && rec.effort) || this.defaultEffortFor(to.provider));
      if (checked.model) rec.model = checked.model;
      else delete rec.model;
      if (checked.effort) rec.effort = checked.effort;
      else delete rec.effort;
      const used = rec.model ? modelTitle(to, rec.model) : to.defaultModel ? modelTitle(to, to.defaultModel) : "the account's default model";
      note += providerChanged
        ? ` It's on ${providerName(to.provider)} now, with ${used}${rec.sessionUsed ? ' and a summary of the thread so far' : ''}.`
        : ` It now uses ${used}.`;
    }
    if (rt.session) {
      this.cli(st, { kind: 'leave' });
      if (!rt.turn) this.releaseSession(st);
    }
    rec.updatedAt = this.isoNow();
    const nowModel = modelName(to);
    const modelChanged = nowModel !== undefined && nowModel !== fromModel;
    if (ranOut && (accountChanged || modelChanged)) {
      // Still on Claude, so "Out of Claude" alone would read wrong.
      const where = to.provider === 'claude' && ranOut.what === 'Claude' ? ' on Google' : '';
      const summary = providerChanged && rec.sessionUsed ? ', with a summary of the thread so far' : '';
      const carried = !accountChanged ? `${nowModel} on the same login` : modelChanged ? `${nowModel} on ${to.title}` : to.title;
      note = outOfNote({
        what: `${ranOut.what}${where}`,
        now: accountChanged ? to.title : nowModel!,
        said: `${ranOut.said} The pool carried on with ${carried}${summary}.`,
        change: accountChanged
          ? { login: true, from: modelChanged && fromModel ? `${fromLogin} (${fromModel})` : fromLogin, to: modelChanged ? `${to.title} (${nowModel})` : to.title }
          : { login: false, from: fromModel ?? previousModel, to: nowModel! },
        ...(ranOut.back ? { back: { ...ranOut.back, label: `${ranOut.back.label}${where}` } } : {}),
      }, Intl.DateTimeFormat().resolvedOptions().timeZone);
    } else if (accountChanged) note = poolLoginNote(to.title, note, this.clock.now());
    else if (previousModel !== this.modelLabel(rec)) {
      const when = shortWhen(this.clock.now(), Intl.DateTimeFormat().resolvedOptions().timeZone);
      note = `Model changed by the pool on ${when}: ${previousModel} → ${this.modelLabel(rec)}.\n${note}`;
    }
    this.emit(st, { type: 'system.note', text: note, login: true }, rt.turn?.turnId);
    this.markDirty(st);
  },

  // A pinned thread at its limit waits for its own login: until the window
  // at its limit resets plus a minute, or UNKNOWN_WAIT_MS when no reading
  // says when. The login was marked ran-dry before this (onUsageLimit), as
  // a pool thread's is: a reading can show room a refusal says isn't there.
  waitForOwnLogin(this: Runner, st: ThreadState, why: string, limitMessage = '', groupDry?: UsageWindow, dryGroup?: AntigravityModelGroup): void {
    const { rec } = st;
    const now = this.clock.now();
    const account = this.usableAccounts().find((a) => a.id === rec.accountId);
    // A lapsed plan has no reset to wait for: the thread stays stopped, and
    // its limit box lets Mike move it.
    if (account?.planEnded) return;
    // backAt when the reading says it's out; else (the turn found out
    // first) the named 5-hour reset or the tightest window's reset, or UNKNOWN_WAIT_MS.
    const shortMsg = limitMessage || (rec.limitHitKind === 'five_hour' ? '5-hour limit' : '');
    const shortLimit = account ? claudeFiveHourLimit(account, now, shortMsg) : undefined;
    // As the turn's model sees it: an `agy` login's own group, with the
    // window the turn just ran out of (groupDry) if it isn't recorded yet.
    // In a turn, the model it ran with; else the one picked, then the
    // login's default (what the next turn sends).
    const model = (st.rt.ranWith ? st.rt.ranWith.model : rec.model) ?? account?.defaultModel;
    const claudeModelDry = account?.provider === 'claude' && !shortLimit
      ? (groupDry?.kind === 'weekly_model' ? groupDry : (model ? exhaustedModelWindow(account, model, now) : undefined))
      : undefined;
    const seen = account ? viewForModel(groupDry && (groupDry.kind !== 'weekly_model' || account.provider === 'antigravity') ? overlayWindow(account, groupDry) : account, model) : undefined;
    const claudeModelEnd = claudeModelDry?.resetsAt ? Date.parse(claudeModelDry.resetsAt) : NaN;
    const at = claudeModelDry && loginOk(account!)
      ? (Number.isFinite(claudeModelEnd) && claudeModelEnd > now ? claudeModelEnd : now + UNKNOWN_WAIT_MS)
      : seen
        ? (backAt(seen, now, this.dryUntil(seen.id)) ?? (shortLimit ? shortLimit.until : blockedUntil(seen, now, limitMessage)))
        : now + UNKNOWN_WAIT_MS;
    this.startWait(st, { waitUntil: new Date(at + WAIT_SLACK_MS).toISOString(), accountId: rec.accountId }, `${account?.title ?? rec.accountId} ${why}`);
    const group = dryGroup ?? (account ? antigravityModelGroup(account, model) : undefined);
    if (group) st.rt.waitGroup = group;
  },

  // Mike's choice on the limit box: off ends any wait for room, with a
  // note; on starts one if the last turn stopped at its limit and nothing
  // has happened since.
  setCarryOnAtReset(this: Runner, st: ThreadState, on: boolean): void {
    const { rec, rt } = st;
    if (!on) {
      if (rec.carryOnAtReset === false) return;
      rec.carryOnAtReset = false;
      if (rec.queue[0]?.waitForRoom === 'reset') rec.queue[0].waitForRoom = 'message';
      if (rec.waitingForRoom) {
        delete rec.waitingForRoom;
        // Stays on show in the app by its first words, under the wait
        // note it takes back (is_login_note in desktop/core/src/reducer/row.rs).
        this.emit(st, { type: 'system.note', text: "Won't carry on by itself. Send a message when you want it to.", login: true });
        this.armRoomTimer();
      }
      this.markDirty(st);
      return;
    }
    if (rec.carryOnAtReset !== false) return;
    delete rec.carryOnAtReset;
    if (rec.queue[0]?.waitForRoom === 'message') rec.queue[0].waitForRoom = 'reset';
    this.markDirty(st);
    const stuck = rec.status === 'error' && rec.limitHitTurn !== undefined;
    if (!stuck || rec.waitingForRoom || rt.turn || rec.queue.length || this.bucket(rec) !== 'inbox') return;
    const pool = this.poolById(rec.poolId);
    if (pool) this.startWait(st, this.poolRoomWait(rec, pool), 'Carrying on by itself once there is room.');
    else this.waitForOwnLogin(st, 'is at its limit.');
  },

  // Nothing in the pool has room: the thread waits, with a note, and the
  // room timer carries it on at `until`.
  startWait(this: Runner, st: ThreadState, w: { waitUntil: string; accountId?: string }, lead: string): void {
    const { rec } = st;
    const now = this.clock.now();
    const who = w.accountId ? (this.accounts.get(w.accountId)?.title ?? w.accountId) : undefined;
    // The time it's back, not the minute after it the wait adds.
    const at = resetTime(new Date(Date.parse(w.waitUntil) - (who ? WAIT_SLACK_MS : 0)).toISOString(), now);
    // "Carrying on at" is what keeps this note on show in the app
    // (is_login_note in desktop/core/src/reducer/row.rs). Emit before recording
    // waitingForRoom so a failed write does not strand the queued schedule.
    this.emit(st, { type: 'system.note', text: `${lead} Carrying on at ${at}${who ? ` when ${who} is back` : ''}.`, login: true });
    rec.waitingForRoom = { until: w.waitUntil, ...(w.accountId ? { accountId: w.accountId } : {}) };
    delete st.rt.waitGroup;
    this.markDirty(st);
    this.armRoomTimer();
  },

  // A wait's time has come: look again. A login with room (the thread's
  // own, if it's back) carries on by itself; with none, wait again. An
  // early end names the login to move to (earlyLogin), never the one it
  // ran dry on, whose reading may say it has room when it hasn't.
  endWait(this: Runner, st: ThreadState, early?: string): void {
    const { rec, rt } = st;
    const deferredSchedule = rec.queue[0]?.waitForRoom;
    delete rec.waitingForRoom;
    this.markDirty(st);
    let moved = Boolean(this.offKeptPool(rec));
    const held = this.holdToKeptPool(st);
    if (rt.deleted || rt.turn || (rec.queue.length && !deferredSchedule) || this.bucket(rec) !== 'inbox' || rec.carryOnAtReset === false) return;
    if (!held) {
      // Nowhere here to wait for: said once, rather than waiting on a login
      // it can't use.
      if (deferredSchedule) this.kickQueue(st);
      else this.emit(st, { type: 'system.note', text: keptElsewhere(this.keptPool(rec)!) });
      return;
    }
    const pool = this.poolById(rec.poolId);
    const now = this.clock.now();
    const accounts = this.usableAccounts();
    const current = accounts.find((a) => a.id === rec.accountId);
    // A pinned thread waits on its own login and nothing else. Its login is
    // judged by the model its next turn there runs (a schedule's fallback).
    const threadModel = current ? this.turnModel(rec, current, now) : rec.model;
    if (!pool) {
      const exhausted = current && threadModel ? exhaustedModelWindow(current, threadModel, now) : undefined;
      const timedModelLimit = Boolean(exhausted?.resetsAt && Date.parse(exhausted.resetsAt) > now);
      if (current && (!modelLoginOk(current, threadModel) || timedModelLimit)) {
        this.waitForOwnLogin(st, 'is still at its limit.');
        return;
      }
      if (deferredSchedule) this.kickQueue(st);
      else this.carryOn(st, CARRY_ON_BACK);
      return;
    }
    const eligible = this.poolTurnAccounts(rec, pool, accounts, deferredSchedule === 'reset');
    const to = early === undefined ? undefined : eligible.find((a) => a.id === early && modelLoginOk(a, this.turnModel(rec, a, now)) && pool.accountIds.includes(a.id));
    if (to) {
      this.moveLogin(st, to, current ? `${current.title} ${limitWhy(viewForModel(current, threadModel), now, true)}` : `${rec.accountId} isn't available on ${this.ownName ?? 'this runner'}`, current && pool.accountIds.includes(current.id) ? this.heldRanOut(current, rec) : undefined);
      moved = true;
    } else if (!current || !eligible.includes(current) || !pool.accountIds.includes(current.id) || !modelLoginOk(current, threadModel)) {
      const next = nextLogin(pool, this.modelViews(rec, eligible, now), rec, now, (id) => this.dryUntil(id));
      if ('waitUntil' in next) {
        const exhausted = !deferredSchedule && current && threadModel && pool.accountIds.includes(current.id) && modelLoginOk(current, threadModel)
          ? exhaustedModelWindow(current, threadModel, now)
          : undefined;
        const timelessRetry = Boolean(exhausted && !(exhausted.resetsAt && Date.parse(exhausted.resetsAt) > now));
        if (!timelessRetry) {
          this.startWait(st, this.poolRoomWait(rec, pool, accounts, now, deferredSchedule === 'reset'), `Still no room in ${pool.title}.`);
          return;
        }
      } else {
        const why = current ? `${current.title} ${pool.accountIds.includes(current.id) ? limitWhy(viewForModel(current, threadModel), now) : `isn't in ${pool.title}`}` : `${rec.accountId} isn't available on ${this.ownName ?? 'this runner'}`;
        this.moveLogin(st, accounts.find((a) => a.id === next.accountId)!, why, current && pool.accountIds.includes(current.id) ? this.heldRanOut(current, rec) : undefined);
        moved = true;
      }
    } else if (current && this.needsScheduledFallback(rec, current)) {
      this.moveLogin(st, current, `${rec.model ?? current.defaultModel ? modelTitle(current, (rec.model ?? current.defaultModel)!) : 'The default model'} is unavailable on ${current.title}`, this.modelRanOut(rec, current));
      moved = true;
    }
    if (deferredSchedule) this.kickQueue(st);
    else this.carryOn(st, moved ? CARRY_ON_MOVED : CARRY_ON_BACK);
  },

  // The runner's own message after a move or a wait. While
  // a restart refuses new turns it waits a minute instead, which the next
  // runner picks up from thread.json.
  carryOn(this: Runner, st: ThreadState, text: string): void {
    const { rec } = st;
    if (this.refusing || this.draining) {
      rec.waitingForRoom = { until: new Date(this.clock.now() + WAIT_SLACK_MS).toISOString() };
      this.markDirty(st);
      this.armRoomTimer();
      return;
    }
    try {
      const wakeReason = text === CARRY_ON_BACK ? 'The login had room again' : text === CARRY_ON_SIGNED_OUT ? 'Moved to another login after a sign-out' : 'Moved to another login';
      this.sendTo(st, text, [], { origin: 'runner', queue: true, wakeReason, ...this.carryOnCeiling(st) });
    } catch (e) {
      this.log.error('could not carry on after a move', { threadId: rec.id, error: String(e) });
    }
  },

  // A pool thread waiting for room whose pool has another login with room
  // now: that login, so the wait can end early and move there. The time a wait was given is only a guess
  // from what this runner knew then. On 12 Nov a thread hit its limit
  // while its turn finished on a draining runner that had started before
  // a new login joined the pool. That runner said "every login is out of
  // room" and set a wait for 1 pm, though the new login had 81% left, and
  // the runner that took the thread over kept the wait.
  earlyLogin(this: Runner, st: ThreadState): string | undefined {
    const { rec, rt } = st;
    const w = rec.waitingForRoom;
    // A snoozed or busy thread keeps its wait for the timer, which a wake
    // doesn't otherwise bring back.
    if (!w || rt.deleted || rt.turn || (rec.queue.length && !rec.queue[0]?.waitForRoom) || this.bucket(rec) !== 'inbox' || rec.carryOnAtReset === false) return undefined;
    const pool = this.poolById(rec.poolId);
    if (!pool) return undefined;
    const now = this.clock.now();
    // Another login: never the one it ran dry on, whose block a reading
    // from another of its sessions can clear (a model's own limit).
    const accounts = this.poolTurnAccounts(rec, pool, this.usableAccounts(), rec.queue[0]?.waitForRoom === 'reset');
    const next = nextLogin(pool, this.modelViews(rec, accounts, now), rec, now, (id) => this.dryUntil(id));
    if ('waitUntil' in next) return undefined;
    // The login the wait is for is back at its reset, a minute before
    // `until`. That's the timer's, with its minute of grace, as a provider
    // can still refuse for a few seconds after a reset.
    return next.accountId !== w.accountId || now < Date.parse(w.until) - WAIT_SLACK_MS ? next.accountId : undefined;
  },

  // A pool thread waiting for room on the login it ran dry on, which
  // limit-recheck.ts has since read back with room (readBack: a top-up, or
  // a reset used outside Threadbear): it carries on there, before the reset
  // its wait named. earlyLogin never offers that login, as a turn's reading
  // from another of its sessions can say it has room when it hasn't.
  ownLoginBack(this: Runner, st: ThreadState): boolean {
    const { rec, rt } = st;
    const w = rec.waitingForRoom;
    if (!w || rt.deleted || rt.turn || (rec.queue.length && !rec.queue[0]?.waitForRoom) || this.bucket(rec) !== 'inbox' || rec.carryOnAtReset === false) return false;
    const pool = this.poolById(rec.poolId);
    if (!pool?.accountIds.includes(rec.accountId)) return false;
    // Read back with room, or a fallback that can run another model/group on
    // this login that has room now (e.g. Opus when Fable is out, or Gemini
    // when Antigravity's Claude group is out).
    const own = this.usableAccounts().find((a) => a.id === rec.accountId);
    const now = this.clock.now();
    const otherModel = Boolean(own && this.allowsModelFallback(rec) && this.needsScheduledFallback(rec, own));
    const otherGroup = Boolean(own && this.allowsModelFallback(rec) && antigravityModelGroup(own, this.turnModel(rec, own, now)) !== antigravityModelGroup(own, rec.model ?? own.defaultModel));
    if (!this.readBack.has(rec.accountId) && !otherGroup && !otherModel) return false;
    const current = this.poolTurnAccounts(rec, pool, this.usableAccounts(), rec.queue[0]?.waitForRoom === 'reset').find((a) => a.id === rec.accountId);
    // By the model its next turn there runs (fallback or own).
    return !!current && modelLoginOk(current, this.turnModel(rec, current, now));
  },

  // A wait made before sync may name the weekly reset or the wrong
  // login. Reuse the usual pool calculation so local and model limits
  // still apply. The scheduled prompt may already be due after a sleep.
  refreshSpendWait(this: Runner, st: ThreadState, now: number): number {
    const { rec } = st;
    const wait = rec.waitingForRoom!;
    const until = Date.parse(wait.until);
    if (until <= now || !this.usage?.sharedSpendRetryAt || st.rt.deleted || st.rt.turn || this.bucket(rec) !== 'inbox' || rec.carryOnAtReset === false) return until;
    const pool = this.poolById(rec.poolId) ?? { id: '', title: 'this login', accountIds: [rec.accountId] };
    // If a peer stops sharing, the remaining local hold may now end earlier.
    const active = pool.accountIds.some(id => (this.usage?.sharedSpendRetryAt?.(id) ?? 0) > now || this.usage?.spendLimitHeld?.(id));
    const own = this.usage.sharedSpendRetryAt(rec.accountId);
    if (own !== undefined && own <= now && own + WAIT_SLACK_MS < until && rec.queue[0]?.waitForRoom === 'reset' && pool.accountIds.includes(rec.accountId)) {
      const account = this.poolTurnAccounts(rec, pool, this.usableAccounts(), true).find(a => a.id === rec.accountId);
      if (account && modelLoginOk(account, this.turnModel(rec, account, now))) {
        const due = own + WAIT_SLACK_MS;
        if (due > now) {
          rec.waitingForRoom = { until: new Date(due).toISOString(), accountId: rec.accountId };
          this.markDirty(st);
        }
        return due;
      }
    }
    if (!active) return until;
    const next = this.poolRoomWait(rec, pool, this.usableAccounts(), now, true);
    if (!next.accountId || (next.waitUntil === wait.until && next.accountId === wait.accountId)) return until;
    // Never postpone a check on an unrelated login that may now be back.
    const nextAt = Date.parse(next.waitUntil);
    if (nextAt > until && (this.usage.sharedSpendRetryAt(wait.accountId ?? rec.accountId) ?? 0) <= now) return until;
    rec.waitingForRoom = { until: next.waitUntil, accountId: next.accountId };
    this.markDirty(st);
    return nextAt;
  },

  // One timer for every thread waiting for room, at the earliest `until`
  // (looked at again at least hourly, like snoozes). Also run when the
  // logins, their usage or the pools change, and when a thread comes over
  // from another runner, so a pool wait ends as soon as there's room.
  armRoomTimer(this: Runner): void {
    if (this.armingRoom) return;
    this.armingRoom = true;
    try {
      this.roomTimer?.cancel();
      this.roomTimer = undefined;
      // A draining runner's threads are the new runner's to carry on.
      if (this.stopping || this.draining) return;
      const now = this.clock.now();
      for (const st of [...this.threads.values()]) {
        const w = st.rec.waitingForRoom;
        if (!w) continue;
        // Kept on another pool since it began waiting: that pool may have room.
        const kept = this.keptPool(st.rec);
        const elsewhere = kept && (!kept.accountIds.includes(st.rec.accountId) || (st.rec.poolId !== undefined && st.rec.poolId !== kept.id));
        const t = this.refreshSpendWait(st, now);
        if (elsewhere || !(t > now)) this.endWait(st);
        else {
          const early = this.earlyLogin(st);
          if (early) this.endWait(st, early);
          else if (this.ownLoginBack(st)) this.endWait(st);
        }
      }
      let next = Infinity;
      for (const st of this.threads.values()) {
        const t = st.rec.waitingForRoom ? Date.parse(st.rec.waitingForRoom.until) : NaN;
        if (t > now) next = Math.min(next, t);
      }
      if (next === Infinity) return;
      this.roomTimer = this.clock.setTimeout(() => this.armRoomTimer(), Math.min(next - now, 3_600_000));
    } finally {
      this.armingRoom = false;
    }
  },

  // The pool named last is where a new thread with nothing named starts
  // (runner.json's defaults.poolId); a pool that came from the folder or
  // the model isn't a choice, so it isn't kept. Nor is one kept for
  // certain folders: naming it is for that thread only.
  rememberPool(this: Runner, poolId: string): void {
    if (this.poolById(poolId)?.folders?.length) return;
    try {
      const json = readRunnerJson(this.cfg.home);
      if (json.defaults?.poolId === poolId) return;
      json.defaults = { ...json.defaults, poolId };
      writeRunnerJson(this.cfg.home, json);
    } catch (e) {
      this.log.warn('could not save default pool', { error: String(e) });
    }
  },

  rememberAccount(this: Runner, accountId: string): void {
    // A login only folder-kept pools hold is for those folders' work.
    const holding = this.pools().filter((p) => p.accountIds.includes(accountId));
    if (holding.length && holding.every((p) => p.folders?.length)) return;
    try {
      const json = readRunnerJson(this.cfg.home);
      // keepAccount pins the default (a dev runner's claude-3): using
      // another account once mustn't move it.
      if (json.defaults?.keepAccount || json.defaults?.accountId === accountId) return;
      json.defaults = { ...json.defaults, accountId };
      writeRunnerJson(this.cfg.home, json);
    } catch (e) {
      this.log.warn('could not save default account', { error: String(e) });
    }
  },

  // A short note that gives a new native session the gist of the thread so
  // far, used when the folder or account changes, carrying along attached
  // pictures from the picked history messages and renumbering the new message's
  // pictures after them.
  handoffNote(
    this: Runner,
    st: ThreadState,
    account: Account,
    body = '',
    bodyImages: ImageRef[] = [],
  ): { text: string; images: ImageRef[] } {
    const { rec, rt } = st;
    const from = rec.handoff!;
    const log = this.store.log(rec.id);
    // Older Codex records only had the note. A rewind can also take the
    // cached clear away, leaving a previous clear to mark the history.
    const clearedAt = rec.clearedAtSeq;
    const needsClearLookup = clearedAt === undefined
      ? rec.provider === 'codex' || from.codexMode || this.accounts.get(from.fromAccountId)?.provider === 'codex'
      : cutOut(rec, clearedAt);
    if (needsClearLookup) {
      let clearedAtSeq = 0;
      for (let end = log.lastSeq; end >= log.firstSeq; end -= 250) {
        const clear = log.read(Math.max(log.firstSeq, end - 249), end)
          .findLast(e => e.type === 'system.note' && e.text === CODEX_CLEARED_NOTE && !cutOut(rec, e.seq));
        if (clear) {
          clearedAtSeq = clear.seq;
          break;
        }
      }
      rec.clearedAtSeq = clearedAtSeq;
    }
    // The thread's start (for its first message) and its recent end.
    const headStart = Math.max(log.firstSeq, (rec.clearedAtSeq ?? 0) + 1);
    const headEnd = Math.min(log.lastSeq, headStart + 49);
    const head = log.read(headStart, headEnd);
    const tailStart = Math.max(headEnd + 1, log.lastSeq - 600);
    const tail = log.read(tailStart, log.lastSeq);
    const windowGapAfterSeq = tailStart > headEnd + 1 ? headEnd : undefined;
    const kept = [...head, ...tail].filter((e) => !cutOut(rec, e.seq));
    const skipSeqs = new Set(rt.turn?.recoveredMessages);
    // Nor a message the user said wasn't what the thread waited for ("Not it,
    // keep waiting"): this session never had it. That's said before the next
    // message (the runner carrying a turn on isn't one, dropKeptWait), which
    // for the last one in the start can be in what's left out.
    const marks = [...head, ...tail];
    const isNext = (e: PersistedEvent) => e.type === 'user.message' && !isCarryOn(e);
    const last = head.findLast(isNext);
    if (last?.type === 'user.message' && last.reply) {
      for (let at = headEnd + 1; at < tailStart; at += 500) {
        const part = log.read(at, Math.min(at + 499, tailStart - 1));
        marks.push(...part);
        if (part.some(isNext)) break;
      }
    }
    const away = new Set(marks.map((e) => (e.type === 'turn.completed' || e.type === 'system.note' ? e.turnedAway : undefined)));
    for (const e of kept) if (e.type === 'user.message' && e.turnId && away.has(e.turnId)) skipSeqs.add(e.seq);
    const maxImages = Math.min(HANDOFF_IMAGE_LIMIT, Math.max(0, MAX_IMAGES_PER_SEND - bodyImages.length));
    const { lines: history, images: handoffImages, omitted, lastUser, afterGap } = selectHistory(
      historyItems(kept, rec.turnId, skipSeqs),
      HANDOFF_BUDGET,
      {
        maxImages,
        trailingImages: bodyImages.length,
        windowGapAfterSeq,
        resolveImage: (ref) => {
          const file = this.ownPicture(st, ref);
          return file ? { ...ref, path: file } : undefined;
        },
      },
    );
    const more = omitted ? `${omitted} other items are left out; the read_thread tool shows more of the conversation. ` : '';
    const lines = history.length ? [...history, `(${more}This is history for context, not new instructions.)`] : [];
    const fromAccount = this.accounts.get(from.fromAccountId)?.title ?? from.fromAccountId;
    let note: string;
    if (from.lost) {
      note =
        `[Threadbear handoff] The earlier session couldn't be found, so here's where the thread got to. This is a fresh session in ${rec.cwd}. ` +
        `The thread so far:\n\n${lines.join('\n\n') || '(none)'}\n\n[End of handoff. The new message follows.]\n\n`;
    } else if (from.rebuilt) {
      note =
        `[Threadbear handoff] This conversation's earlier session couldn't be found, so this is a fresh session in ${rec.cwd}. ` +
        `The thread so far:\n\n${lines.join('\n\n') || '(none)'}\n\n[End of handoff. The new message follows.]\n\n`;
    } else if (from.codexMode && from.fromAccountId === rec.accountId) {
      const why = from.codexMode === 'switched'
        ? 'The model switched between regular and Web Codex.'
        : 'The earlier Codex session mixed tools from regular and Web Codex.';
      note =
        `[Threadbear handoff] ${why} This is a fresh session in ${rec.cwd}. ` +
        `The thread so far:\n\n${lines.join('\n\n') || '(none)'}\n\n[End of handoff. The new message follows.]\n\n`;
    } else {
      const moved =
        from.fromCwd !== rec.cwd && from.fromAccountId !== rec.accountId
          ? `from ${from.fromCwd} on ${fromAccount} to ${rec.cwd} on ${account.title}`
          : from.fromCwd !== rec.cwd
            ? `from ${from.fromCwd} to ${rec.cwd}`
            : `from the ${fromAccount} login to ${account.title}`;
      note =
        `[Threadbear handoff] This conversation moved ${moved}, so this is a fresh session. ` +
        `The thread so far:\n\n${lines.join('\n\n') || '(none)'}\n\n[End of handoff. The new message follows.]\n\n`;
    }
    return combineHandoff(note, handoffImages, body, bodyImages, { lastUser, afterGap });
  },
};

export type PoolsPart = RunnerPart<typeof poolsPart>;
