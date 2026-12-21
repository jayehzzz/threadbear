// PR auto-fix's watch (pr-watch.ts): kept in
// <home>/pr-watch.json, looked at every minute while anything is watched,
// and its messages and snoozes done here. A PR a thread opens with
// `gh pr create` is watched by itself (Settings.prAutoFix). Each method's
// `this` is the Runner; runner.ts puts them on its prototype.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Runner, ThreadState } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import { ErrorCode, RpcError, type EventBody } from '../protocol.ts';
import { createdPrs, createsPr } from '../highlights.ts';
import { prAutoFixOn, prAutoFixRepos } from '../settings.ts';
import { atomicWriteFileSync } from '../fsutil.ts';
import { gh as realGh } from '../land-gate.ts';
import { parsePrUrl } from '../github-pr.ts';
import { autoAllowed, autoNever, due, fetchWatched, noteLook, plan, prKey, whoAmI, type PrWatchState } from '../pr-watch.ts';
import type { PrRef } from '../github-pr.ts';

const LOOK_MS = 60_000;
// The first look after a wand is turned on, so a problem it already has goes
// to the thread soon.
const FIRST_LOOK_MS = 2_000;
// Where the user can keep their own auto-fix rules; the fix message points
// the thread at it when it's there.
const RULES_FILE = path.join(os.homedir(), '.threadbear', 'pr-auto-fix.md');

export const prWatchPart = {
  prWatchFile(this: Runner): string {
    return path.join(this.cfg.home, 'pr-watch.json');
  },

  prWatchState(this: Runner): PrWatchState {
    if (!this.prWatch) {
      try {
        this.prWatch = JSON.parse(fs.readFileSync(this.prWatchFile(), 'utf8')) as PrWatchState;
      } catch {
        this.prWatch = {};
      }
    }
    return this.prWatch;
  },

  savePrWatch(this: Runner): void {
    atomicWriteFileSync(this.prWatchFile(), JSON.stringify(this.prWatch ?? {}, null, 1));
  },

  /** The wand: watch `urls` for `threadId`, or stop. Returns the PR URLs
   *  watched now, for any thread. */
  setPrWatch(this: Runner, threadId: string, urls: string[], on: boolean): { watched: string[] } {
    this.mustGet(threadId);
    const state = this.prWatchState();
    for (const url of urls.slice(0, 50)) {
      const ref = parsePrUrl(url);
      if (!ref) throw new RpcError(ErrorCode.badParams, `${url} isn't a GitHub pull request link`);
      const key = prKey(ref);
      // Looked at afresh, however lately it was.
      this.prWatchLooked?.delete(key);
      // A click while gh is still being asked whose repo it is has the last word.
      this.prWatchAsking?.delete(key);
      if (!on) delete state[key];
      // One it watched by itself is the user's from here: kept in any repo.
      else if (state[key]?.thread === threadId) delete state[key].auto;
      else state[key] = { url: `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`, thread: threadId, since: this.isoNow(), seen: [] };
    }
    this.savePrWatch();
    this.prWatchTouched();
    if (on) this.armPrWatch(FIRST_LOOK_MS, true);
    return { watched: Object.values(state).map((e) => e.url) };
  },

  listPrWatch(this: Runner): { watches: { url: string; threadId: string; since: string; auto?: true; sentAt?: string; error?: string }[] } {
    return { watches: Object.values(this.prWatchState()).map((e) => ({ url: e.url, threadId: e.thread, since: e.since, ...(e.auto ? { auto: true as const } : {}), ...(e.sentAt ? { sentAt: e.sentAt } : {}), ...(e.error ? { error: e.error } : {}) })) };
  },

  // Each event as a thread logs it: a `gh pr create` that worked has its PR
  // watched for that thread, as if its wand had been clicked, while
  // Settings.prAutoFix is on. Once only, at the moment it's opened: a wand
  // turned off after stays off, and old PRs aren't picked up. One another
  // thread watches is left with that thread.
  prWatchEvent(this: Runner, st: ThreadState, body: EventBody): void {
    if (body.type === 'tool.call') {
      const command = (body.input as { command?: unknown } | undefined)?.command;
      if (typeof command === 'string' && createsPr(command)) (st.rt.prCalls ??= new Map()).set(body.itemId, command);
      return;
    }
    if (body.type !== 'tool.result') return;
    const command = st.rt.prCalls?.get(body.itemId);
    if (command === undefined) return;
    st.rt.prCalls!.delete(body.itemId);
    if (!body.ok || st.rt.deleted || !prAutoFixOn(this.cfg.home)) return;
    const state = this.prWatchState();
    const repos = prAutoFixRepos(this.cfg.home);
    const refs = createdPrs(command, body.text ?? '').slice(0, 5).map(parsePrUrl).filter((r): r is PrRef => Boolean(r && !state[prKey(r)] && !autoNever(r, repos)));
    // In a repo of the login gh was last seen as (or one Settings names),
    // watched at once: were that login stale, the first look puts it right
    // before anything is sent. Anywhere else gh is asked who it is first,
    // so a PR in someone else's repo is never watched, even for a moment,
    // and one in a login's own after `gh auth switch` still is.
    const sure = refs.filter((r) => autoAllowed(r, this.prWatchMe, repos));
    this.addAutoWatches(st, sure);
    const rest = refs.filter((r) => !sure.includes(r));
    if (!rest.length) return;
    for (const r of rest) (this.prWatchAsking ??= new Set()).add(prKey(r));
    void this.autoWatchOnceAsked(st, rest);
  },

  addAutoWatches(this: Runner, st: ThreadState, refs: PrRef[]): void {
    const state = this.prWatchState();
    let added = false;
    for (const ref of refs) {
      if (state[prKey(ref)]) continue;
      state[prKey(ref)] = { url: `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`, thread: st.rec.id, since: this.isoNow(), seen: [], auto: true };
      added = true;
    }
    if (!added) return;
    this.savePrWatch();
    // Its own Highlights haven't read this event yet, so prWatchTouched
    // would miss it.
    this.highlightsChanged(st);
    this.armPrWatch(FIRST_LOOK_MS, true);
  },

  // gh asked who it's signed in as, then the PRs watched that are in that
  // login's repos. When gh can't say, none is.
  async autoWatchOnceAsked(this: Runner, st: ThreadState, refs: PrRef[]): Promise<void> {
    const ask = this.prWatchAsk();
    let me: string | undefined;
    try {
      me = await whoAmI(this.prWatchGh ?? realGh);
    } catch (e) {
      this.log.warn("pr watch: gh couldn't say who it is, so a new pull request isn't watched", { thread: st.rec.id, error: String(e) });
    }
    // Not one whose wand was clicked, on or off, in the meantime.
    const still = refs.filter((r) => this.prWatchAsking?.delete(prKey(r)));
    if (me === undefined || this.stopping || this.draining) return;
    this.prWatchIs(ask, me);
    if (st.rt.deleted || !prAutoFixOn(this.cfg.home)) return;
    const repos = prAutoFixRepos(this.cfg.home);
    this.addAutoWatches(st, still.filter((r) => autoAllowed(r, me, repos)));
  },

  // Who gh says it is, kept from the answer to the latest question only: a
  // slow look's answer from before `gh auth switch` mustn't undo a newer one.
  prWatchAsk(this: Runner): number {
    return (this.prWatchAsks = (this.prWatchAsks ?? 0) + 1);
  },

  prWatchIs(this: Runner, ask: number, me: string): void {
    if (me && ask === this.prWatchAsks) this.prWatchMe = me;
  },

  /** Whether a PR link is watched, for its highlight's wand. */
  prWatched(this: Runner, url: string | undefined): boolean {
    const ref = url ? parsePrUrl(url) : undefined;
    return Boolean(ref && this.prWatchState()[prKey(ref)]);
  },

  // The threads whose Highlights show a watched PR: their wands moved.
  prWatchTouched(this: Runner): void {
    for (const st of this.threads.values()) {
      if (st.rec.highlights?.items.some((h) => h.kind === 'pr')) this.highlightsChanged(st);
    }
  },

  // The PRs watched by themselves that aren't to be any more: all of them
  // with Settings.prAutoFix off, and those in a repo it doesn't start in by
  // itself (not the gh login's own, or one prAutoFixNever names) once a look
  // has said who that is. Their wands go out; ones a click turned on stay.
  dropAutoWatches(this: Runner): void {
    const state = this.prWatchState();
    const on = prAutoFixOn(this.cfg.home);
    const repos = prAutoFixRepos(this.cfg.home);
    const gone = Object.keys(state).filter((k) => {
      const e = state[k]!;
      if (!e.auto) return false;
      if (!on) return true;
      const ref = parsePrUrl(e.url);
      if (!ref) return false;
      // Never needs no login to tell; whose repo it is waits for one.
      return autoNever(ref, repos) || Boolean(this.prWatchMe && !autoAllowed(ref, this.prWatchMe, repos));
    });
    for (const k of gone) delete state[k];
    if (gone.length) {
      this.savePrWatch();
      this.prWatchTouched();
    }
  },

  /** Books the next look: from start(), after a wand, and after each look. */
  armPrWatch(this: Runner, ms = LOOK_MS, sooner = false): void {
    if (this.stopping || this.draining) return;
    if (!Object.keys(this.prWatchState()).length) return;
    if (this.prWatchTimer && !sooner) return;
    this.prWatchTimer?.cancel();
    this.prWatchTimer = this.clock.setTimeout(() => void this.lookAtPrWatch(), ms);
  },

  async lookAtPrWatch(this: Runner): Promise<void> {
    this.prWatchTimer = undefined;
    if (this.stopping || this.draining || this.prWatchBusy) return;
    const state = this.prWatchState();
    this.dropAutoWatches();
    if (!Object.keys(state).length) return;
    // Only the PRs due a look: one that has been quiet a while is asked
    // about less often (pr-watch.ts, `due`). The timer still ticks a minute
    // apart, which costs nothing when none is due.
    const looked = (this.prWatchLooked ??= new Map());
    for (const k of looked.keys()) if (!state[k]) looked.delete(k);
    const at = this.clock.now();
    const keys = due(state, looked, at);
    if (!keys.length) {
      this.armPrWatch();
      return;
    }
    this.prWatchBusy = true;
    try {
      const entries = new Map(keys.map((k) => [k, state[k]!]));
      const ask = this.prWatchAsk();
      const { prs, me, asked } = await fetchWatched(keys.map((k) => state[k]!.url), this.prWatchGh ?? realGh);
      if (this.stopping || this.draining) return;
      const gone: string[] = [];
      // Only the PRs of the calls that worked were looked at: the rest stay due.
      for (const k of asked) {
        // A wand turned off, or off and on again, while GitHub answered:
        // what came back isn't about this watch.
        if (state[k] !== entries.get(k)) prs.delete(k);
        // One GitHub left out (a blip, a repo gh can't see) is asked about
        // again at the next looks, then paced by when it last changed.
        else if (noteLook(looked, k, at, prs.get(k))) gone.push(k);
      }
      // Every look says who gh is signed in as, which is what makes a repo
      // "mine", and Settings may have changed while GitHub answered: a PR
      // watched by itself where it shouldn't be goes now, before anything
      // is sent for it.
      this.prWatchIs(ask, me);
      this.dropAutoWatches();
      const threadOf = (id: string) => {
        const st = this.threads.get(id);
        if (!st || st.rt.deleted) return undefined;
        const s = st.rec.status;
        return { archived: Boolean(st.rec.archivedAt), busy: s === 'starting' || s === 'running' || s === 'waiting', ...(st.rec.snoozedUntil ? { snoozedUntil: st.rec.snoozedUntil } : {}) };
      };
      const before = Object.keys(state).length;
      const { actions, changed } = plan(state, prs, threadOf, this.clock.now(), fs.existsSync(RULES_FILE) ? RULES_FILE.replace(os.homedir(), '~') : undefined, gone);
      let saved = changed;
      for (const a of actions) {
        const keys = a.kind === 'send' ? [a.key] : a.keys;
        try {
          // The runner's own note, not words Mike typed (as red-watch's are,
          // 8e7292052): stored without an origin, the apps and every look
          // back at a thread counted it as his.
          if (a.kind === 'send') this.send(a.thread, a.text, [], { origin: 'runner', wakeReason: 'A pull request it watches needs a fix' });
          else this.update({ threadId: a.thread, snoozedUntil: new Date(this.clock.now() + 86_400_000).toISOString() });
          for (const k of keys) if (state[k]) Object.assign(state[k], a.done, { error: undefined });
        } catch (e) {
          for (const k of keys) if (state[k]) state[k].error = String((e as Error).message ?? e).split('\n')[0];
          this.log.warn('pr watch: an action failed', { thread: a.thread, kind: a.kind, error: String(e) });
        }
        saved = true;
      }
      if (saved) this.savePrWatch();
      // A merged or closed PR's wand goes.
      if (Object.keys(state).length !== before) this.prWatchTouched();
    } catch (e) {
      this.log.warn('pr watch: looking at GitHub failed', { error: String(e) });
    } finally {
      this.prWatchBusy = false;
    }
    this.armPrWatch();
  },
};

export type PrWatchPart = RunnerPart<typeof prWatchPart>;
