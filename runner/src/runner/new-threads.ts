// Making threads: create, the tour's sample threads, and checking the settings a new thread asks for.
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import { SAMPLE_THREADS, WELCOME_PATCH } from '../samples.ts';
import type { Account, EffortLevel, ImageRef, MessageOrigin, PermissionMode, Provider, ThreadStartedBy, ThreadSummary } from '../protocol.ts';
import { CARRY_ON_GONE, CARRY_ON_MOVING, ErrorCode, LIMITS, PERSISTENT_EFFORT, RpcError } from '../protocol.ts';
import type { CloudStart, ThreadRecord } from '../store.ts';
import { expandHome, peekRunnerJson } from '../config.ts';
import { isDirectory } from '../fsutil.ts';
import { ceilingMode, higherMode, LOWERED_SINCE, raises } from '../access.ts';
import { poolLoginNote } from '../place-notes.ts';
import { poolAccounts, standInFor } from '../pools.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { SendOptions, ThreadState } from '../runner.ts';
import { checkImages, checkVideos, oneLine, titleFrom, userMessage } from './messages.ts';
import type { PhoneVideoInput } from '../media.ts';
import { effortTitle, explicitModelKind, modelRow, modelTitle, ModelListsPending, nativeModelProvider } from './models.ts';
import { newRuntime } from './runtime.ts';
import { providerInfo, providerName } from '../providers.ts';
import { cutSafely } from '../safe-cut.ts';
import type { Spare } from './warm-start.ts';
import { heldMode } from './outside.ts';
import { keptElsewhere, keptFrom } from './pools.ts';

// A message from the main Mac's queue for a thread on this cloud runner
// (cloud-starts.ts there): its id, whatever held it back there, and for the
// first, a line to say under it.
export type FromMac = { messageId: string; notOwner?: true; outside?: string; ceiling?: PermissionMode; origin?: 'runner' | 'schedule'; note?: string };
const asSent = ({ note: _, ...m }: FromMac): SendOptions => m;

// What a box's thread says when it was made again (boxThreadLost).
export const BOX_THREAD_LOST_NOTE = "This thread's earlier messages are gone: its last cloud machine stopped before it saved them. It carries on here in a fresh copy of the repo.";

// The most access a new thread may have when its first message reaches
// its agent (runner/ceiling.ts), kept on its record so a queue, a restart
// or a handover keeps it too (Daybreak finding 224, 2 Dec 2026: an Ask
// thread's child raised to Full while its worktree was made got the Ask
// thread's words at Full). Another thread's: what that thread had as it
// asked (creatorMode), or the child's own mode if Mike allowed more on a
// card; with no creatorMode (another Mac's thread asked), the child's own
// mode, as for one another Mac's thread asked for (fromThread). A
// schedule's: the mode it starts the thread at, as its maker was allowed
// to set it. Mike's own and the runner's: none.
function startCeiling(params: { origin?: MessageOrigin; startedBy?: ThreadStartedBy; creatorMode?: PermissionMode; fromThread?: true }, mode: PermissionMode): { scheduleStartCeiling?: PermissionMode } {
  const own = ceilingMode(mode);
  if (params.creatorMode !== undefined) return { scheduleStartCeiling: higherMode(ceilingMode(params.creatorMode), own) };
  if (params.fromThread || params.origin === 'schedule' || params.startedBy?.kind === 'thread' || params.startedBy?.kind === 'schedule') return { scheduleStartCeiling: own };
  return {};
}

// The new thread's first message: the row, then one plain line back to
// where it came from, for an agent that wants the context.
function carryOnText(row: string, source: { id: string; title: string }): string {
  const title = source.title.trim() || 'a thread';
  return `${row}\n\n(Carried on from "${title}", thread ${source.id.slice(0, 8)}. Use read_thread on it for the context.)`;
}

// Where a carried-on thread starts: the source's main checkout, at the same
// subfolder, when it has a worktree of its own (so a repo that asks for
// worktrees gives the new one a fresh one), else the source's folder.
function carryOnCwd(rec: ThreadRecord): string {
  const wt = rec.worktree;
  if (!wt?.mainCheckout) return rec.cwd;
  const rel = path.relative(wt.path, rec.cwd);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const there = path.join(wt.mainCheckout, rel);
    if (isDirectory(there)) return there;
  }
  return wt.mainCheckout;
}

// startFollowUp's one go. The source is read again as the thread is made
// (after any wait for model lists): its card must still have the row, and
// the new thread takes the mode the source works at then (held back by
// outside content, that's the held mode, as a held thread's create_thread
// starts one: threadbear-mcp.ts), with its first message held to it
// (startCeiling, via creatorMode). A draining runner makes no threads: it
// refuses until the thread has moved (cross-lab review, 21 Dec 2026).
async function startFollowUpOnce(r: Runner, params: { threadId: string; index: number; text: string; origin?: 'phone' }): Promise<{ thread: ThreadSummary }> {
  const src = r.mustGet(params.threadId);
  const { index, text } = params;
  const card = () => {
    const needs = src.rec.needs;
    if (r.threads.get(params.threadId) !== src || src.rt.deleted) throw new RpcError(ErrorCode.threadNotFound, `Thread not found: ${params.threadId}`);
    if (!Number.isInteger(index) || index < 0 || !needs?.next || index >= needs.next.length || needs.next[index] !== text) throw new RpcError(ErrorCode.badParams, CARRY_ON_GONE);
    return needs;
  };
  const before = card().carried?.find((c) => c.index === index && c.text === text);
  if (before) {
    if (r.threads.has(before.threadId)) return { thread: r.get(before.threadId) };
  }
  const build = (): Parameters<Runner['create']>[0] => {
    card();
    const { rec } = src;
    const projectIds = (rec.projects ?? []).map((m) => m.id).filter((id) => r.projects?.record(id));
    // A thread outside content holds back wrote this row: the new one
    // starts held back too, until Mike writes there (runner/outside.ts).
    const outside = rec.outside?.source;
    return {
      text: carryOnText(text, { id: rec.id, title: rec.title }),
      cwd: carryOnCwd(rec),
      ...(rec.poolId ? { poolId: rec.poolId, provider: rec.provider } : { accountId: rec.accountId }),
      ...(rec.model ? { model: rec.model } : {}),
      ...(rec.effort ? { effort: rec.effort } : {}),
      permissionMode: heldMode(rec),
      creatorMode: heldMode(rec),
      ...(projectIds.length ? { projectIds } : {}),
      ...(outside ? { outside } : {}),
      ...keptFrom(r, rec),
      ...(params.origin ? { origin: params.origin } : {}),
    };
  };
  if (r.draining) throw new RpcError(ErrorCode.busy, CARRY_ON_MOVING);
  const made = await r.createAfterModelProbe(build);
  // Unless it went meanwhile (deleted while the model lists loaded).
  if (r.threads.get(src.rec.id) === src && !src.rt.deleted) {
    const needs = src.rec.needs;
    if (needs?.next?.[index] === text) {
      needs.carried = [...(needs.carried ?? []).filter((c) => c.index !== index), { index, text, threadId: made.thread.id }];
      r.markDirty(src);
    }
    r.emit(src, { type: 'system.note', text: `Started a new thread from a follow-up: "${cutSafely(text, 120, '...')}".`, startedThreadId: made.thread.id });
  }
  return { thread: made.thread };
}

export const newThreadsPart = {
  // The Done card's "Start it in a new thread" (threads.carryOn; a phone's
  // or another Mac's `create` with `carryOn`, sync.ts): one of the card's
  // follow-ups as a thread of its own, made as threads.create makes Mike's
  // (no startedBy, so it neither nests nor goes in the quiet inbox), on
  // the source's folder, login, model, effort, mode and projects. The
  // source keeps its card and gets a note naming the new thread. Once per
  // row: a repeat (a retry after a timeout, a second tap) gets the thread
  // already made, until the card changes (needs.carried).
  startFollowUp(this: Runner, params: { threadId: string; index: number; text: string; origin?: 'phone' }): Promise<{ thread: ThreadSummary }> {
    const key = JSON.stringify([params.threadId, params.index, params.text]);
    const going = this.followUpsGoing.get(key);
    if (going) return going;
    const run = startFollowUpOnce(this, params).finally(() => this.followUpsGoing.delete(key));
    this.followUpsGoing.set(key, run);
    return run;
  },

  // A message the main Mac started this thread with, or was sent meanwhile
  // (cloud-arrivals.ts), and whether one has been had: recorded as had, or
  // cut off just before that, with its words in.
  sendFromMac(this: Runner, threadId: string, text: string, images: ImageRef[], m: FromMac): void {
    const st = this.mustGet(threadId);
    this.checkAccepting();
    this.sendTo(st, text, images, asSent(m));
    this.keepFromMac(st, m.messageId);
  },

  hadFromMac(this: Runner, threadId: string, messageId: string): boolean {
    const { rec, rt } = this.mustGet(threadId);
    if (rec.fromMac?.includes(messageId) || rt.turn?.turnId === messageId || rec.queue.some((q) => q.turnId === messageId)) return true;
    const log = this.store.log(threadId);
    return log.read(log.firstSeq, log.lastSeq).some((e) => e.turnId === messageId && e.type === 'user.message');
  },

  keepFromMac(this: Runner, st: ThreadState, messageId: string): void {
    st.rec.fromMac = [...(st.rec.fromMac ?? []), messageId];
    this.store.save(st.rec);
  },

  create(this: Runner, params: {
    persistentOnce?: true;
    fastOnce?: 'claude' | 'codex';
    text: string;
    images?: ImageRef[];
    videos?: PhoneVideoInput[];
    cwd?: string;
    accountId?: string;
    poolId?: string;
    provider?: Provider;
    onlyProvider?: Provider;
    model?: string;
    modelFallback?: boolean;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    title?: string;
    origin?: MessageOrigin;
    wakeReason?: string;
    scheduleId?: string;
    // false: start in the folder as it is, even in a repo that asks for a
    // worktree per thread.
    worktree?: boolean;
    startedBy?: ThreadStartedBy;
    // The saved mode startedBy's thread had when this was allowed (the RPC
    // gate's, or create_thread's caller): lowered since, while the call
    // waited, nothing is made (Daybreak finding 222). Left out, nothing is
    // checked (Mike's, the runner's own).
    creatorMode?: PermissionMode;
    // Not to sit under the thread in startedBy in the sidebar
    // (docs/protocol/threads.md, "Nested threads").
    detached?: boolean;
    // Projects it starts in (New Thread on a project's page), joined
    // before its first turn, so that turn already has the project's brief.
    projectIds?: string[];
    // Box mode's one thread, made under the id the backend gave it
    // (boxThread), or one the main Mac started on this cloud runner, which
    // chose it (`fromMac`, sync.ts create).
    id?: string;
    fromMac?: FromMac;
    // It waits here to start on Cloud (cloud-starts.ts).
    cloudStart?: CloudStart;
    // Starts starred, in the Starred section (a schedule's starThreads).
    starred?: boolean;
    // The CLI the app had started ahead of it (threads.warm,
    // runner/warm-start.ts): the thread is made under its id.
    warmId?: string;
    // Its first message is another thread's words though no startedBy says
    // so: a create relayed from the main Mac for one of its threads
    // (sync.ts). Held to the new thread's own mode (startCeiling).
    fromThread?: true;
    // Its first message is outside content (an email) with nobody watching:
    // held back until Mike writes there (runner/outside.ts). A thread that
    // a held-back one starts is held back too.
    outside?: string;
    // The pool the thread it comes from is kept on (Pool.keepThreads): a
    // follow-up, a review or a council's seat is too, wherever it runs.
    keptPoolId?: string;
  }, { probed }: { probed?: ReadonlySet<string> } = {}): { thread: ThreadSummary; turnId: string } {
    if (!params.text && !params.images?.length && !params.videos?.length) throw new RpcError(ErrorCode.badParams, 'text or images required');
    checkImages(params.images ?? []);
    checkVideos(params.videos ?? []);
    this.checkCreator(params.startedBy?.threadId, params.creatorMode);
    const projectIds = params.projectIds ?? [];
    if (projectIds.length) {
      const projects = this.projects;
      if (!projects) throw new RpcError(ErrorCode.badParams, 'projects are not available on this runner');
      // Every one checked before the thread exists: a bad id makes nothing.
      for (const p of projectIds) projects.get(p);
    }
    const warmId = params.id === undefined && !projectIds.length ? params.warmId : undefined;
    const { st, notes, loginNote, spare } = this.makeThread(params, warmId, probed);
    if (params.starred) st.rec.starredAt = this.isoNow();
    // Before its message is sent, which then waits in the queue.
    if (params.cloudStart) {
      st.rec.cloudStart = params.cloudStart;
      this.holdTurns(st.rec.id, 'cloud');
    }
    if (spare) this.cli(st, { kind: 'claim', spare });
    if (projectIds.length) this.projects!.changeMembership(st.rec.id, { add: projectIds, by: 'mike' });
    const by = params.startedBy;
    // Started (or its schedule made or changed) by a thread outside content
    // holds back: it starts held back too (runner/outside.ts).
    const starters = [by?.threadId ?? (by?.kind === 'schedule' ? by.scheduledBy : undefined), ...(by?.kind === 'schedule' ? (by.editedBy ?? []) : [])];
    const outside = params.outside ?? starters.map((id) => (id ? this.threads.get(id)?.rec.outside?.source : undefined)).find(Boolean);
    const turnId = this.sendTo(st, params.text ?? '', params.images ?? [], {
      fastOnce: params.fastOnce, persistentOnce: params.persistentOnce,
      origin: params.origin, wakeReason: params.wakeReason, scheduleId: params.scheduleId,
      ceiling: st.rec.scheduleStartCeiling,
      // Another Mac's thread's words, whatever line they start with (a
      // "Started by thread" brief isn't sentByAgent): not Mike's writing.
      // Only where its runner said a thread asked (sync.ts, create).
      ...(params.fromThread && params.startedBy ? { notOwner: true as const } : {}),
      ...(outside ? { outside } : {}),
      ...(params.fromMac ? asSent(params.fromMac) : {}),
      ...(params.videos?.length ? { videos: params.videos } : {}),
    });
    // Under the first turn, so they read as part of starting it.
    if (params.cloudStart) this.onCloudStart?.();
    if (params.fromMac) this.keepFromMac(st, params.fromMac.messageId);
    for (const text of params.fromMac?.note ? [...notes, params.fromMac.note] : notes) this.emit(st, { type: 'system.note', text }, st.rt.turn?.turnId ?? turnId);
    // Kept on show by its shape, as moveLogin's is (is_login_note).
    if (loginNote) this.emit(st, { type: 'system.note', text: loginNote, login: true }, st.rt.turn?.turnId ?? turnId);
    if (!st.rec.titleSet && params.text?.trim()) void this.titleFromModel(st, params.text);
    return { thread: this.summary(st), turnId };
  },

  // A thread a thread starts is allowed at the mode that thread had as it
  // asked (create's creatorMode). Lowered since, while the call waited on a
  // folder, a card or the model lists, nothing is made: create runs in one
  // go from here, so no other call lowers it in between. One a draining
  // runner has goes by the mode that runner says; one deleted meanwhile, or
  // not known here at all, counts as Ask (a create relayed from another Mac
  // carries no creatorMode: it was checked where it asked).
  checkCreator(this: Runner, threadId: string | undefined, creatorMode: PermissionMode | undefined): void {
    if (!threadId || creatorMode === undefined) return;
    const st = this.threads.get(threadId);
    const now = st && !st.rt.deleted ? heldMode(st.rec) : (this.modeElsewhere?.(threadId) ?? 'ask');
    if (raises(ceilingMode(creatorMode), ceilingMode(now))) throw new RpcError(ErrorCode.notAllowed, LOWERED_SINCE);
  },

  // A thread's send_message, allowed at `mode` (runner.ts SendOptions
  // sender): lowered since, refused here as it's queued (finding 226). On a
  // draining runner a sender it doesn't know is the primary's, sending to a
  // thread it still has, and was checked there just before; on the primary
  // one it doesn't know (deleted meanwhile) counts as Ask, as for a creator.
  checkSender(this: Runner, sender: { threadId: string; mode: PermissionMode }): void {
    const st = this.threads.get(sender.threadId);
    const now = st && !st.rt.deleted ? heldMode(st.rec) : (this.modeElsewhere?.(sender.threadId) ?? (this.draining ? undefined : 'ask'));
    if (now !== undefined && raises(ceilingMode(sender.mode), ceilingMode(now))) throw new RpcError(ErrorCode.notAllowed, LOWERED_SINCE);
  },

  // Box mode: the box's thread never reached it. Its last box stopped
  // before it saved anything, so this one started with nothing to restore,
  // and the create was that box's. Before, it said there was nothing to
  // save every time it was asked, so it never slept and ran until its
  // day's hours were up. The thread is made again here as it was named,
  // with no turn and a note saying what was lost, so it saves and sleeps,
  // and the next message carries on from it.
  // Fails closed to `ask` if the original permissionMode isn't known, and
  // seeds the event log past `afterSeq` so new events never collide with
  // seqs already mirrored on the backend.
  boxThreadLost(this: Runner, params: { id: string; cwd: string; title?: string; model?: string; permissionMode?: PermissionMode; afterSeq?: number }): ThreadSummary {
    const { st } = this.makeThread({
      text: params.title?.trim() || 'Cloud thread',
      id: params.id,
      cwd: params.cwd,
      accountId: 'claude-main',
      ...(params.title?.trim() ? { title: params.title } : {}),
      ...(params.model ? { model: params.model } : {}),
      permissionMode: params.permissionMode ?? 'ask',
      worktree: false,
      keepPick: true,
    });
    if (params.afterSeq && params.afterSeq > 0) {
      this.store.log(st.rec.id).seedSeq(params.afterSeq);
      st.rec.lastSeq = params.afterSeq;
    }
    this.emit(st, { type: 'system.note', text: BOX_THREAD_LOST_NOTE, boxLost: true });
    this.markDirty(st);
    return this.summary(st);
  },

  // The tour's sample threads (docs/protocol.md, threads.samples; samples.ts):
  // made up exchanges written as finished turns, in the
  // folder the app gives (~/ThreadbearThreads/Welcome, where its example patch
  // is), so someone new has threads to hibernate, archive and look round.
  // Asking again makes them afresh; remove deletes them all, archived and
  // hibernating ones too.
  samples(this: Runner, params: { cwd: string; remove?: boolean }): { threads: ThreadSummary[] } {
    // Any there are go first, made fresh each time: ones left by a tour that
    // didn't finish could be hibernating, archived, in another folder, or
    // from a runner that didn't trust the patch yet (Tinker Desk, 30 Oct).
    for (const st of [...this.threads.values()].filter((st) => st.rec.sample)) this.delete(st.rec.id);
    if (params.remove) return { threads: [] };
    // The folder and its example patch, written here and trusted as written:
    // one changed since is someone's code, and waits like any other.
    const cwd = path.resolve(expandHome(params.cwd));
    const patchFile = path.join(cwd, '.threadbear', 'patches', 'welcome.ts');
    fs.mkdirSync(path.dirname(patchFile), { recursive: true });
    if (!fs.existsSync(patchFile)) fs.writeFileSync(patchFile, WELCOME_PATCH);
    if (fs.readFileSync(patchFile, 'utf8') === WELCOME_PATCH) this.trustAgentPatches([{ path: patchFile, sha256: crypto.createHash('sha256').update(WELCOME_PATCH).digest('hex'), base: null }], cwd);
    const made: ThreadSummary[] = [];
    // Oldest first, so the first in SAMPLE_THREADS is the newest in the list.
    for (const sample of [...SAMPLE_THREADS].reverse()) {
      const { st } = this.makeThread({ text: sample.question, cwd, title: sample.title, worktree: false });
      const { rec } = st;
      rec.sample = true;
      const turnId = crypto.randomUUID();
      this.emit(st, userMessage({ turnId, text: sample.question, images: [] }), turnId);
      this.emit(st, { type: 'turn.started', turnId }, turnId);
      this.emit(st, { type: 'assistant.text', itemId: crypto.randomUUID(), text: sample.answer }, turnId);
      const done = this.emit(st, {
        type: 'turn.completed', turnId, outcome: 'completed', durationMs: 4000, needs: sample.needs,
        ...(sample.asks ? { asks: sample.asks } : {}),
      }, turnId);
      rec.needs = { seq: done.seq, needs: sample.needs, ...(sample.asks ? { asks: sample.asks } : {}) };
      rec.preview = oneLine(sample.answer, LIMITS.previewChars);
      rec.lastTurnCompletedSeq = done.seq;
      // Unseen: Needs you, or the blue dot; the rest read.
      if (sample.needs === 'nothing' && !sample.unread) rec.lastSeenSeq = done.seq;
      this.markDirty(st);
      made.push(this.summary(st));
    }
    return { threads: made.reverse() };
  },

  // The record and state of a new thread, before anything is sent to it:
  // its folder, login, model and effort as create picks them.
  makeThread(this: Runner, params: {
    text: string;
    images?: ImageRef[];
    videos?: PhoneVideoInput[];
    cwd?: string;
    accountId?: string;
    poolId?: string;
    provider?: Provider;
    onlyProvider?: Provider;
    model?: string;
    modelFallback?: boolean;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    title?: string;
    origin?: MessageOrigin;
    scheduleId?: string;
    worktree?: boolean;
    startedBy?: ThreadStartedBy;
    creatorMode?: PermissionMode;
    fromThread?: true;
    detached?: boolean;
    id?: string;
    fromMac?: FromMac;
    keepPick?: boolean;
  }, warmId?: string, probed?: ReadonlySet<string>): { st: ThreadState; notes: string[]; loginNote?: string; spare?: Spare } {
    // A request waiting for model catalogs can try again with the warm CLI.
    const warm = warmId && this.spare?.id === warmId && !this.threads.has(warmId) ? this.spare : undefined;
    let draft;
    try {
      this.checkAccepting();
      draft = this.draftRecord(params, warm, probed);
    } catch (e) {
      if (!(e instanceof ModelListsPending)) this.claimSpare(warm?.id)?.session.kill();
      throw e;
    }
    const spare = this.claimSpare(warm?.id);
    const { rec, account, poolId, notes, loginNote } = draft;
    try {
      this.store.create(rec);
    } catch (e) {
      spare?.session.kill();
      throw e;
    }
    const st: ThreadState = { rec, rt: newRuntime(this.clock.now()) };
    this.threads.set(rec.id, st);
    // What Mike picked last is what the next thread starts on, so a
    // automatic review, schedule, or restored box thread keeps the last pick.
    if (params.keepPick || params.origin === 'schedule' || params.startedBy?.label === 'Review') {
      /* keep the last pick */
    } else if (!poolId) this.rememberAccount(account.id);
    else if (params.poolId !== undefined) this.rememberPool(poolId);
    return { st, notes, loginNote, spare };
  },

  // A new thread's record as create works it out, without making the
  // thread: makeThread's, and a CLI started ahead of one
  // (runner/warm-start.ts), under the ids given.
  draftRecord(this: Runner, params: {
    text: string;
    images?: ImageRef[];
    videos?: PhoneVideoInput[];
    cwd?: string;
    accountId?: string;
    poolId?: string;
    provider?: Provider;
    onlyProvider?: Provider;
    model?: string;
    modelFallback?: boolean;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    title?: string;
    origin?: MessageOrigin;
    scheduleId?: string;
    worktree?: boolean;
    startedBy?: ThreadStartedBy;
    creatorMode?: PermissionMode;
    keptPoolId?: string;
    fromThread?: true;
    detached?: boolean;
    id?: string;
    fromMac?: FromMac;
  }, ids?: { id: string; sessionId: string }, probed?: ReadonlySet<string>): { rec: ThreadRecord; account: Account; poolId?: string; notes: string[]; loginNote?: string } {
    // A box runs one thread (docs/virtual-runners.md, decision 1): only that
    // one, once, under its own id. Anything else asks the main Mac
    // (create_thread from a box files a request, as from any runner key).
    if (this.boxThread !== undefined) {
      if (params.id !== this.boxThread || this.threads.has(this.boxThread)) throw new RpcError(ErrorCode.badParams, "This runner is a box for one thread, so it can't start another here.");
    } else if (params.id !== undefined && (!params.fromMac || this.threads.has(params.id))) throw new RpcError(ErrorCode.badParams, 'Only a box names the id of a new thread.');
    // New threads belong on the new release.
    if (this.draining) throw new RpcError(ErrorCode.busy, 'This runner is handing over to a new one; start the thread there.');
    // A blank folder means the default, not the runner's own folder.
    const cwd = path.resolve(expandHome(params.cwd?.trim() ? params.cwd.trim() : this.cfg.defaults.cwd));
    // An accountId pins the thread to that login. Otherwise a pool picks
    // the login (docs/protocol/settings.md, "Pools"), except on a dev runner whose
    // keepAccount pins new threads to its own account.
    // A folder that keeps its threads on a pool overrides both: another
    // login or pool named (a schedule's, the phone's last pick) gives way.
    const kept = this.keptPool({ cwd, keptPoolId: params.keptPoolId });
    if (kept && !poolAccounts(kept, this.usableAccounts()).length) {
      throw new RpcError(ErrorCode.badParams, keptElsewhere(kept));
    }
    const offPool = kept && (params.accountId !== undefined ? !kept.accountIds.includes(params.accountId) : params.poolId !== undefined && params.poolId !== kept.id);
    if (kept && (offPool || params.accountId === undefined)) params = { ...params, accountId: undefined, poolId: kept.id };
    let poolId: string | undefined;
    let accountId = params.accountId;
    let model = params.model;
    let usesFallback = false;
    let movedOffGoogle = false;
    const strictModel = params.origin === 'schedule' && params.modelFallback === false;
    const scheduleFallback = Boolean(params.origin === 'schedule' && params.poolId && params.model && params.modelFallback === true && !accountId);
    const allowFallback = Boolean(model && !accountId && !strictModel);
    if (accountId === undefined && (params.poolId !== undefined || !peekRunnerJson(this.cfg.home).defaults?.keepAccount)) {
      const picked = this.pickForNew({ poolId: params.poolId, cwd, model, modelFallback: allowFallback, scheduleFallback, provider: params.provider, onlyProvider: params.onlyProvider, probed });
      if (picked) {
        ({ poolId, accountId } = picked);
        usesFallback = picked.useDefaultModel === true;
        if (picked.model) {
          model = picked.model;
          movedOffGoogle = true;
        }
      }
    }
    // A schedule pinned to a signed-out login runs this time on a pool
    // holding it (pools.ts, standInFor), saying so as a pool move would.
    let loginNote: string | undefined;
    if (params.origin === 'schedule' && accountId !== undefined && params.poolId === undefined) {
      const accounts = this.usableAccounts();
      const stand = standInFor(kept ? [kept] : this.pools(), accounts, accountId, cwd);
      if (stand) {
        const title = (id: string) => accounts.find((a) => a.id === id)?.title ?? id;
        const ended = accounts.find((a) => a.id === accountId)?.planEnded;
        loginNote = poolLoginNote(title(stand.accountId), `${title(accountId)}${ended ? "'s plan has ended" : ' is signed out'}.`, this.clock.now());
        ({ poolId, accountId } = stand);
      }
    }
    accountId ??= this.defaultAccountId();
    const account = this.accounts.get(accountId);
    if (!account) throw new RpcError(ErrorCode.accountNotFound, accountId === 'codex-main' ? this.formatLoginNotice(accountId, 'codex') : `No account called ${accountId}`);
    const fallbackModel = usesFallback ? this.scheduleFallbackModel(account, this.clock.now()) : undefined;
    if (usesFallback) model = fallbackModel ?? undefined;
    this.checkProvider(account);
    if (model && account.models === undefined && account.provider !== 'claude' && account.provider !== 'codex') throw new ModelListsPending([account]);
    if (!isDirectory(cwd)) throw new RpcError(ErrorCode.badParams, `Folder not found: ${cwd}`);
    // A folder the old sandbox experiment shut threads in (config.ts).
    const retired = this.retiredSandbox(cwd);
    if (retired) throw new RpcError(ErrorCode.badParams, retired);
    const now = this.isoNow();
    const id = params.id ?? ids?.id ?? crypto.randomUUID();
    const permissionMode = params.permissionMode ?? this.cfg.defaults.permissionMode ?? 'full';
    const rec: ThreadRecord = {
      id,
      title: params.title?.trim() ? cutSafely(params.title.trim(), 200) : titleFrom(params.text, !params.images?.length && params.videos?.length ? 'Video' : 'Image'),
      titleSet: Boolean(params.title?.trim()),
      cwd,
      accountId,
      ...(poolId ? { poolId } : {}),
      ...(kept ? { keptPoolId: kept.id } : {}),
      ...(poolId && scheduleFallback ? { modelFallback: true as const } : poolId && strictModel && params.model ? { modelFallback: false as const } : {}),
      ...startCeiling(params, permissionMode),
      provider: account.provider,
      // None named: runner.json's default (a new install's is auto), else full.
      permissionMode,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      preview: '',
      lastSeq: 0,
      lastSeenSeq: 0,
      nativeSessionId: ids?.sessionId ?? crypto.randomUUID(),
      sessionUsed: false,
      lastTurnCompletedSeq: 0,
      queue: [],
      pendingApprovals: [],
    };
    const selectedModel = usesFallback ? model : model || this.defaultModelFor(account.provider);
    const checked = this.checkSettings(account, selectedModel, params.effort ?? this.defaultEffortFor(account.provider));
    if (offPool) checked.notes.unshift(`This folder's threads are kept on ${kept.title}, so this one runs there.`);
    if (movedOffGoogle) checked.notes.unshift(`Your Google login can't run Claude right now, so this thread runs on ${account.title}.`);
    if (usesFallback && fallbackModel !== null) {
      const uses = checked.model ?? account.defaultModel;
      const where = params.origin === 'schedule' ? "the schedule's pool" : 'the pool';
      checked.notes.unshift(`${params.model} is unavailable in ${where}, so this ${params.origin === 'schedule' ? 'run' : 'thread'} uses ${uses ? modelTitle(account, uses) : "the account's default model"}.`);
    }
    if (checked.model) {
      rec.model = checked.model;
      if (!usesFallback && model === checked.model) {
        rec.explicitModel = explicitModelKind(account, checked.model);
      }
    }
    if (checked.effort) rec.effort = checked.effort;
    // Whether the first turn should look for a worktree patch. Reading the
    // patch files is async, so it happens there; a folder with no patch
    // files at all (most of them) starts its CLI straight away as before.
    if (params.worktree !== false && this.mayWantWorktree(cwd)) rec.worktreePending = true;
    if (params.origin === 'schedule' && params.scheduleId) rec.schedule = { id: params.scheduleId, title: params.title?.trim() || rec.title };
    const { scheduledBy, editedBy } = params.startedBy?.kind === 'schedule' ? params.startedBy : {};
    const startedBy = params.origin === 'schedule' && params.scheduleId ? { kind: 'schedule' as const, label: 'Schedule', ...(scheduledBy ? { scheduledBy } : {}), ...(editedBy?.length ? { editedBy } : {}) } : params.startedBy;
    if (startedBy) {
      // Its title as it is now, for the row's tooltip: that thread may be
      // renamed, archived or deleted later.
      const from = startedBy.threadId ? this.threads.get(startedBy.threadId) : undefined;
      rec.startedBy = { ...startedBy, ...(from ? { threadTitle: from.rec.title } : {}) };
      // Only means something for a thread another thread started.
      if (params.detached && startedBy.kind === 'thread' && startedBy.threadId) rec.detached = true;
    }
    return { rec, account, ...(poolId ? { poolId } : {}), notes: checked.notes, loginNote };
  },

  // An account whose CLI this runner can't drive (a Codex login found
  // before the Codex adapter is wired) is refused up front, rather than
  // making a thread whose first turn can only fail.
  checkProvider(this: Runner, account: Account): void {
    if (!this.adapters[account.provider]) {
      throw new RpcError(ErrorCode.badParams, `This runner can't run ${providerName(account.provider)} threads yet, so ${account.id} can't be used.`);
    }
  },

  // Checks a model and effort against the account's provider (protocol,
  // "Models and effort across providers"). A model of the other provider,
  // or a Codex id the account doesn't list, gives way to the provider's
  // default; an effort the model doesn't offer is dropped. Each says so in
  // a note rather than failing the call, since an older app always sends a
  // model and can't get past an error.
  checkSettings(this: Runner, account: Account, model: string | undefined, effort: EffortLevel | undefined): { model?: string; effort?: EffortLevel; notes: string[] } {
    const notes: string[] = [];
    const provider = account.provider;
    if (model && !this.modelFits(account, model)) {
      const replacement = this.defaultModelFor(provider);
      const fallback = replacement && this.modelFits(account, replacement) ? replacement : undefined;
      const uses = fallback ? modelTitle(account, fallback) : account.defaultModel ? modelTitle(account, account.defaultModel) : "the account's default model";
      notes.push(`${model} isn't a ${providerName(provider)} model, so this thread uses ${uses}.`);
      model = fallback;
    }
    // No effort levels of ours on this provider (providers.ts).
    if (effort && providerInfo(provider).effort === 'none') effort = undefined;
    if (effort) {
      const row = modelRow(account, model ?? account.defaultModel);
      const noUltra = providerInfo(provider).effort === 'claude';
      // Until OpenCode checks this model, let the session's own options
      // decide. A sibling's levels say nothing about an unchecked model.
      const pending = row && this.pendingEfforts.get(account.id)?.has(row.id);
      const hasEffortList = Boolean(account.models?.some((m) => m.effortLevels?.length));
      // Persistent mode only where the model's own list says so: it can
      // run a turn for hours, so it's never assumed for a model whose list
      // hasn't loaded or that lists no levels.
      const offered = (e: EffortLevel) =>
        e === PERSISTENT_EFFORT ? row?.effortLevels?.includes(e) === true : !(noUltra && e === 'ultra') && (pending || (row?.effortLevels ? row.effortLevels.includes(e) : !(row && hasEffortList)));
      if (!offered(effort)) {
        const fallback = this.defaultEffortFor(provider);
        const next = fallback && fallback !== effort && offered(fallback) ? fallback : undefined;
        const what = effort === PERSISTENT_EFFORT ? 'Persistent mode' : `${effortTitle(effort)} effort`;
        const why = noUltra && effort === 'ultra' ? `${what} is Codex only` : `${row ? row.title : 'This model'} doesn't offer ${what}`;
        notes.push(`${why}, so this thread uses ${next ? `${effortTitle(next)} effort` : "the model's own level"}.`);
        effort = next;
      }
    }
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), notes };
  },

  // A loaded list is authoritative. A native id can be tried while its
  // list loads unless another provider already lists that id.
  modelFits(this: Runner, account: Account, model: string): boolean {
    if (modelRow(account, model)) return true;
    if (account.models !== undefined) return false;
    return nativeModelProvider(model) === account.provider
      && !this.safeAccounts().some((a) => a.provider !== account.provider && modelRow(a, model));
  },
};

export type NewThreadsPart = RunnerPart<typeof newThreadsPart>;
