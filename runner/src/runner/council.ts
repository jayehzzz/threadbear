// A council (experiment `council`, docs/council-plan.md): the runner's
// half. `/council <question>` in a thread starts up to three seats on three
// labs, each a thread of its own in its own copy of the thread's folder
// (folder-copy.ts). Then a model with no tools reads the answers for what
// they all took for granted, a chair picks one measurement and its pass
// mark, the seat that proposed it writes the script and a seat on another
// lab runs it in a fresh copy, the seats read each other by letter with
// that evidence, and a chair picks one design. The asking thread sits under
// Running, waiting on whichever of those threads is working, with two chips
// over its message box (Finish now, Stop council), and ends with "Council's
// answer" as a reply the runner writes and a card under it.
// council.ts has the record, the briefs and the rules; this file starts and
// stops threads and moves the record along.
//
// The record is on the asking thread (`council`), each seat's and the
// chair's thread is marked with it (`councilOf`), and what happens next is
// worked out from those records every time something could have changed
// (reconcileCouncil): a seat's turn ending, the time running out, a start,
// a thread coming across from a runner handing over. Mike's runner moves to
// a new release many times a day, so a council that needed the runner it
// started on would rarely finish. Only the timers are kept in memory, and
// they are set again from the record's deadline.
//
// The asking thread's agent takes no part and hears nothing while it runs:
// today's waitOn would hand it each seat's answer as it came, and it may
// have a favourite. What the user writes in the thread meanwhile is a fact
// for the seats and the chair, not a message to that agent. It is told the
// answer with the user's next message after.
//
// Each method's `this` is the Runner; runner.ts puts them on its prototype.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Runner, ThreadState } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { TimerHandle } from '../clock.ts';
import type { Account, Action, TurnOutcome } from '../protocol.ts';
import { ErrorCode, LIMITS, RpcError, sentByAgent } from '../protocol.ts';
import type { QueuedSend, ThreadRecord } from '../store.ts';
import { experimentOn } from '../experiments.ts';
import { peekRunnerJson } from '../config.ts';
import { providerName } from '../providers.ts';
import { cutSafely } from '../safe-cut.ts';
import { parseLabReviewers, type LabReviewer } from '../lab-reviewers.ts';
import { createFolderCopy, deleteFolderCopy, deleteUnwantedFolderCopies, folderCopiesRoot, type FolderCopyResult } from '../folder-copy.ts';
import { placeOf } from '../place.ts';
import { fromMike, oneLine } from './messages.ts';
import { heldMode } from './outside.ts';
import { ceilingMode } from './ceiling.ts';
import { keptForPool, labOfModel, paidPerToken, reviewMode, reviewPicker } from './lab-review.ts';
import {
  COUNCIL_ANSWER_CHARS, COUNCIL_ANSWER_REASON, COUNCIL_WORK_REASON, COUNCIL_ATTACK_MS, COUNCIL_CAP_MS, COUNCIL_CHAIR_MS, COUNCIL_EXPERIMENT, COUNCIL_FACTS, COUNCIL_LABEL, COUNCIL_MEASURE_MS, COUNCIL_PICK_MS,
  COUNCIL_REPLACE_MS, COUNCIL_ROUND_MS, COUNCIL_SCRIPT_MS, COUNCIL_SEATS, COUNCIL_USAGE, FRESH_EYES_SYSTEM, COUNCIL_ASKED_REASON, COUNCIL_OWN_LIMIT,
  askedNotice, askedQuestion, askedStarted, councilAskAction, ownCouncilRefusal,
  addCouncilFact, attackBrief, beginAttack, beginEvidence, chairBrief, closeCouncilWork, councilActions, councilAnswer, councilCard, councilDetails, councilNotice, councilRunning, councilStatus, councilTakesFacts,
  councilThreads, councilTookMs, councilWorked, cutOffWhy, finishCouncilEarly,
  bestReply, councilWants, councilWorkers, evidenceFiles, freshEyesPrompt, joinNames, measureBrief, moveCouncil, nextCouncilStep, noteAsked, parseCouncilCommand, pickBrief, pickSeats, scriptBrief,
  seatBrief, seatLetter, seatName, settleGone, settleReply,
  type CouncilChair, type CouncilCost, type CouncilEvidence, type CouncilFreshEyes, type CouncilRecord, type CouncilSeat, type CouncilSeatPick, type CouncilStep, type CouncilWorker,
} from '../council.ts';

// What the runner keeps in memory for a council going on here: the timer
// for its deadline, and that its seats are still being started (so one
// that answers at once doesn't end it before the rest exist).
// `freshEyes`: its model call is out, which a runner taking over has to
// make again.
export type CouncilRun = { timer?: TimerHandle; starting?: true; busy?: true; freshEyes?: true; threads: string[] };

// How long past its deadline the asking thread's own sleep runs: the
// deadline's timer ends the council first, and this is only what it wakes
// by if that never fires.
const PARK_SLACK_MS = 10 * 60_000;
// A copy this young is never swept at a start: the runner that made it may
// still be handing over, with its council's thread not here yet.
const SWEEP_SPARES_MS = 6 * 60 * 60_000;
// The fresh-eyes call's own time limit: it has no tools, so longer than
// this is a call that has hung.
const FRESH_EYES_MS = 2 * 60_000;
// Who sits when runner.json has no `councilSeats`, after the review
// panel's own list, which is the user's pick of models already.
const DEFAULT_SEATS: readonly LabReviewer[] = [{ provider: 'codex' }, { provider: 'claude' }, { provider: 'grok' }, { provider: 'antigravity' }, { provider: 'cursor' }];
const DEFAULT_CHAIRS: readonly LabReviewer[] = [{ provider: 'claude' }, { provider: 'codex' }, { provider: 'antigravity' }, { provider: 'grok' }];

// The lab a seat counts as: a front end to several labs' models (OpenCode,
// Cursor) goes by its model's, the rest by their own.
function labOf(r: LabReviewer): string {
  const through = r.provider === 'opencode' || r.provider === 'cursor';
  return (through && r.model ? labOfModel(r.model) : undefined) ?? providerName(r.provider);
}

function nameOf(r: LabReviewer, account: Account, running?: string): string {
  return seatName(labOf(r), account.title, r.model && running ? running : r.model);
}

function listFrom(home: string, key: 'councilSeats' | 'councilChair'): LabReviewer[] | undefined {
  const said = (peekRunnerJson(home) as Record<string, unknown>)[key];
  return parseLabReviewers(Array.isArray(said) ? said : said && typeof said === 'object' ? [said] : undefined);
}

// How many councils a thread's agent may start on its own between two of
// the user's messages: runner.json `councilOwnLimit`, which only the user
// writes, else COUNCIL_OWN_LIMIT.
function ownLimit(home: string): number {
  const said = (peekRunnerJson(home) as Record<string, unknown>).councilOwnLimit;
  return typeof said === 'number' && Number.isInteger(said) && said >= 0 && said <= 20 ? said : COUNCIL_OWN_LIMIT;
}

export const councilPart = {
  councilOn(this: Runner): boolean {
    return experimentOn(this.cfg.home, COUNCIL_EXPERIMENT);
  },

  // Who could sit for this thread, one per lab, in order: runner.json
  // `councilSeats` if it has one, else the review panel's list and then
  // every other lab. Each on a login with room that the thread's folder
  // allows (reviewPicker), so a folder kept for a pool stays on that pool's
  // logins. A login billed per token sits only when `councilSeats` names it.
  councilCandidates(this: Runner, rec: ThreadRecord): CouncilSeatPick[] {
    const named = listFrom(this.cfg.home, 'councilSeats');
    const list = named ?? [...(this.cfg.labPanel ?? []), ...DEFAULT_SEATS];
    const pick = reviewPicker(this, rec);
    const out: CouncilSeatPick[] = [];
    for (const r of list) {
      const account = pick(r.provider);
      if (!account) continue;
      if (!named && paidPerToken({ account })) continue;
      out.push({ provider: r.provider, accountId: account.id, who: nameOf(r, account), lab: labOf(r), ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}) });
    }
    return pickSeats(out, out.length);
  },

  // Why a council can't start in this thread now, in words for it.
  councilRefusal(this: Runner, st: ThreadState): string | undefined {
    const { rec, rt } = st;
    if (rec.councilOf) return "This thread is a council's own seat, so it can't start a council.";
    if (rec.reviewOf) return "This thread is reviewing another thread's change, so it can't start a council.";
    if (councilRunning(rec.council)) return 'A council is already working in this thread. /council stop ends it.';
    if (rec.sample) return "This is one of the tour's sample threads. Start a new thread to try a council.";
    if (rec.outside) return 'An email is holding this thread back, and a council would hand its text to other models. Write to the thread first, then /council again.';
    if (rec.confined) return "This thread runs shut in a sandbox, so it can't start a council.";
    if (this.draining || this.refusing || this.stopping || rt.holds?.has('handover')) return 'The runner is restarting. Type /council again in a moment.';
    return undefined;
  },

  // `/council ...` from the message box, as the turn that message started
  // (runLocalCommand). Asking makes the copies first, which takes seconds,
  // so the turn stays open until the seats are going.
  councilCommand(this: Runner, st: ThreadState, args: string): true | Promise<true> {
    const { rec, rt } = st;
    const turn = rt.turn!;
    turn.local = true;
    const say = (text: string) => this.emit(st, { type: 'system.note', text }, turn.turnId);
    const done = (): true => {
      this.markDirty(st);
      if (rt.turn === turn) this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
      return true;
    };
    const cmd = parseCouncilCommand(args);
    if (cmd.kind === 'usage') {
      say(COUNCIL_USAGE);
      return done();
    }
    if (cmd.kind === 'stop') {
      if (councilRunning(rec.council)) this.stopCouncil(st, 'you stopped it');
      else say('No council is running in this thread.');
      return done();
    }
    if (cmd.kind === 'finish') {
      const c = rec.council;
      if (!c || !councilRunning(c)) say('No council is running in this thread.');
      else if (!finishCouncilEarly(c, this.isoNow())) say(`${councilStatus(c)}, and its answer arrives here when it's done. /council stop ends it with no answer.`);
      else say(`Council · finishing early: whatever is still working is stopped where it is, and a chair decides on what there is. It has up to ${Math.round(COUNCIL_CHAIR_MS / 60_000)} minutes.`);
      // The turn's end has the council look again (councilTurnEnded), which
      // stops what is working and starts the chair. The thread then waits
      // on it, as it did on the seats.
      done();
      this.parkOnCouncil(st);
      queueMicrotask(() => this.reconcileCouncilSafely(rec.id));
      return true;
    }
    const refusal = this.councilRefusal(st);
    if (refusal) {
      say(refusal);
      return done();
    }
    const candidates = this.councilCandidates(rec);
    if (candidates.length < 2) {
      say(`A council needs logins with room on at least two labs, and this folder has ${candidates.length ? `only ${candidates[0].lab}` : 'none'}. Usage shows each login's limits.`);
      return done();
    }
    say('Council · starting: each seat gets its own copy of this folder.');
    const started = this.clock.now();
    return this.startCouncil(st, cmd.question, candidates).then(
      (note) => {
        if (rt.turn !== turn) return true;
        if (note) say(note);
        this.markDirty(st);
        this.completeTurn(st, { outcome: 'completed', durationMs: this.clock.now() - started });
        this.parkOnCouncil(st);
        return true;
      },
      (e: unknown) => {
        this.log.warn('a council failed to start', { threadId: rec.id, error: e instanceof Error ? e.message : String(e) });
        this.dropCouncil(st, 'it could not start');
        if (rt.turn === turn) this.failTurn(st, `The council couldn't start: ${e instanceof Error ? e.message : String(e)}`);
        return true;
      },
    );
  },

  // Whether a thread's agent is offered ask_council as its session starts:
  // the experiment on, and not one of a council's own threads or a
  // reviewer. A seat's mark goes on just after its thread is made, so who
  // started it is read as well.
  councilToolFor(this: Runner, threadId: string): boolean {
    if (!this.councilOn()) return false;
    const rec = this.threads.get(threadId)?.rec;
    if (!rec) return false;
    return !(rec.councilOf || rec.reviewOf || rec.sample || (rec.startedBy?.kind === 'thread' && rec.startedBy.label === COUNCIL_LABEL));
  },

  // ask_council: the thread's own agent puts a question to a council, in
  // the turn it is running. The same run /council starts, with the same
  // refusals, seats and limits. `userAsked`: the user named a council in
  // what they said this turn, which the tool reads from the thread's
  // events, so it is theirs. Otherwise it is the agent's own, and those
  // are counted on the record since the user's last message
  // (rec.councilOwn) and refused past ownLimit. Resolves to what the agent
  // is told. When its turn ends the thread waits on the council
  // (councilTurnEnded), and the answer wakes it (councilAnswerTurn).
  async askCouncil(this: Runner, threadId: string, ask: { question: string; facts?: string[]; why: string; userAsked: boolean }): Promise<string> {
    const st = this.mustGet(threadId);
    const { rec, rt } = st;
    const refuse = (text: string): never => {
      throw new RpcError(ErrorCode.badParams, text);
    };
    if (!this.councilOn()) refuse('The council is an experiment that is switched off on this runner.');
    const turn = rt.turn;
    if (!turn || turn.local) refuse('ask_council only works during your own turn.');
    const refusal = this.councilRefusal(st);
    if (refusal) refuse(`Not started: ${refusal}`);
    const question = askedQuestion(ask.question, ask.facts);
    if (!question) refuse('Give the question to put to the council.');
    const own = !ask.userAsked;
    if (own) {
      const no = ownCouncilRefusal(rec.councilOwn ?? 0, ownLimit(this.cfg.home));
      if (no) refuse(no);
    }
    const candidates = this.councilCandidates(rec);
    if (candidates.length < 2) refuse(`Not started: a council needs logins with room on at least two labs, and this folder has ${candidates.length ? `only ${candidates[0].lab}` : 'none'}. Tell the user; Usage shows each login's limits.`);
    const why = oneLine(ask.why, 300);
    this.emit(st, { type: 'system.note', text: `Council · starting, asked by this thread's agent${own ? ' on its own' : ''}: ${why} Each seat gets its own copy of this folder.` }, turn!.turnId);
    if (own) rec.councilOwn = (rec.councilOwn ?? 0) + 1;
    this.markDirty(st);
    let note: string;
    try {
      note = await this.startCouncil(st, question, candidates, { why, ...(own ? { own: true as const } : {}) });
    } catch (e) {
      this.log.warn('a council failed to start', { threadId: rec.id, error: e instanceof Error ? e.message : String(e) });
      this.dropCouncil(st, 'it could not start');
      return refuse(`The council couldn't start: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!councilRunning(rec.council)) return refuse(note || "The council didn't start: the turn was stopped as it started.");
    this.emit(st, { type: 'system.note', text: note }, turn!.turnId);
    this.markDirty(st);
    return askedStarted(note);
  },

  // Makes the copies and starts the seats, one lab after another until
  // COUNCIL_SEATS are going: a lab that won't start (its model list still
  // loading) leaves its copy to the next. Resolves to the note for the
  // thread. The record is on the thread before the first seat starts, so a
  // seat that ends at once is still heard.
  async startCouncil(this: Runner, st: ThreadState, question: string, candidates: CouncilSeatPick[], by?: CouncilRecord['by']): Promise<string> {
    const { rec, rt } = st;
    const turn = rt.turn;
    // An earlier council's copies go: this one's replace them.
    this.deleteCouncilCopies(rec.council);
    const run: CouncilRun = { starting: true, threads: [] };
    this.councilRuns.set(rec.id, run);
    const now = this.clock.now();
    const c: CouncilRecord = { id: crypto.randomUUID().slice(0, 8), question, startedAt: new Date(now).toISOString(), phase: 'round1', round: 1, seats: [], deadline: new Date(now + COUNCIL_ROUND_MS).toISOString(), ...(by ? { by } : {}) };
    rec.council = c;
    this.markDirty(st);
    const root = folderCopiesRoot(this.cfg.home);
    const gone = () => rt.deleted || rt.turn !== turn || Boolean(turn?.interruptRequested) || rec.council !== c || !councilRunning(c);
    let spare: FolderCopyResult | undefined;
    let none: FolderCopyResult | undefined;
    try {
      for (const pick of candidates) {
        if (c.seats.length >= COUNCIL_SEATS) break;
        const made = spare ?? none ?? (await createFolderCopy({ root, source: rec.cwd, owner: rec.id }));
        spare = undefined;
        if (made.kind === 'none') none = made;
        if (gone()) {
          spare = made;
          break;
        }
        try {
          const seat = this.startCouncilSeat(st, pick, seatLetter(c.seats.length), made);
          c.seats.push(seat);
          run.threads.push(seat.threadId);
          this.markDirty(st);
        } catch (e) {
          spare = made;
          this.log.warn('a council seat failed to start', { threadId: rec.id, account: pick.accountId, error: e instanceof Error ? e.message : String(e) });
        }
      }
    } finally {
      delete run.starting;
      if (spare?.kind === 'copy') void deleteFolderCopy(root, spare.copy.id).catch(() => undefined);
    }
    if (gone()) {
      if (rec.council === c && councilRunning(c)) this.dropCouncil(st, 'it was stopped as it started');
      return '';
    }
    if (c.seats.length < 2) {
      this.dropCouncil(st, 'fewer than two labs could start');
      return `The council didn't start: ${c.seats.length ? 'only one lab' : 'no lab'} could start a seat. Usage shows each login's limits.`;
    }
    // The limit counts from when the seats were going, not from before
    // the copies were made.
    c.capAt = new Date(this.clock.now() + COUNCIL_CAP_MS).toISOString();
    this.setCouncilDeadline(st, COUNCIL_ROUND_MS);
    const where = none ? `reading this folder where it is, as no copy could be made (${none.kind === 'none' ? none.detail : ''})` : 'each in its own copy of this folder';
    this.log.info('council started', { threadId: rec.id, council: c.id, seats: c.seats.map((s) => s.threadId) });
    // A seat may have ended while the others were being started.
    queueMicrotask(() => this.reconcileCouncilSafely(rec.id));
    return `${councilStatus(c)}: ${joinNames(c.seats.map((s) => s.who))} are working on it alone, ${where}. They have up to ${Math.round(COUNCIL_ROUND_MS / 60_000)} minutes. Then one measurement is run, they read each other's answers, and a fresh chair picks one design. Their threads are listed under this one. A message you write here meanwhile goes to them as a fact, not to this thread's agent. Finish now (/council finish) has the chair decide on what there is so far, and Stop council (/council stop) ends it with no answer.`;
  },

  // One seat: a thread of its own on `pick`'s login, in its copy (or the
  // folder itself, read only, when none could be made), with no more access
  // than the asking thread has (as a reviewer's, lab-review.ts). Throws
  // when it won't start.
  startCouncilSeat(this: Runner, st: ThreadState, pick: CouncilSeatPick, letter: string, made: FolderCopyResult, minutes = Math.round(COUNCIL_ROUND_MS / 60_000)): CouncilSeat {
    const { rec } = st;
    const copy = made.kind === 'copy' ? made.copy : undefined;
    const { thread } = this.create({
      text: seatBrief({ question: rec.council!.question, copy: Boolean(copy), folder: copy?.folder ?? rec.cwd, minutes, seats: COUNCIL_SEATS, lean: paidPerToken({ account: { provider: pick.provider } }), byAgent: Boolean(rec.council!.by) }),
      cwd: copy?.folder ?? rec.cwd,
      accountId: pick.accountId,
      model: pick.model ?? this.defaultModelFor(pick.provider),
      effort: pick.effort ?? 'high',
      permissionMode: reviewMode(heldMode(rec)),
      title: cutSafely(`Council · seat ${letter} · ${pick.lab}`, 120),
      worktree: false,
      startedBy: { kind: 'thread', label: COUNCIL_LABEL, threadId: rec.id, threadTitle: rec.title, why: 'works a design question alone, for the council' },
    });
    const seat = this.threads.get(thread.id);
    if (seat) {
      seat.rec.councilOf = rec.id;
      this.markDirty(seat);
    }
    const account = this.accounts.get(pick.accountId);
    return { letter, who: account ? nameOf(pick, account, thread.model) : pick.who, lab: pick.lab, threadId: thread.id, ...(copy ? { copyId: copy.id } : {}), state: 'working' };
  },

  // A chair: a fresh session that reads the answers by letter, in the
  // asking thread's folder and told to change nothing. `picker`: the one
  // that picks a measurement; else the one that picks the design. Two
  // sessions, so the pass mark is set by one that never sees the result.
  // runner.json `councilChair` names its login's lab and model; else the
  // folder's Claude login on its default model, then any other lab with room.
  startCouncilChair(this: Runner, st: ThreadState, kind: 'picker' | 'chair'): CouncilChair | undefined {
    const { rec } = st;
    const c = rec.council!;
    const pick = reviewPicker(this, rec);
    const minutes = Math.round((kind === 'picker' ? COUNCIL_PICK_MS : COUNCIL_CHAIR_MS) / 60_000);
    for (const r of [...(listFrom(this.cfg.home, 'councilChair') ?? []), ...DEFAULT_CHAIRS]) {
      const account = pick(r.provider);
      if (!account) continue;
      try {
        const { thread } = this.create({
          text: kind === 'picker' ? pickBrief(c, minutes) : chairBrief(c, minutes),
          cwd: rec.cwd,
          accountId: account.id,
          model: r.model ?? this.defaultModelFor(r.provider),
          effort: r.effort ?? 'high',
          permissionMode: reviewMode(heldMode(rec)),
          title: kind === 'picker' ? 'Council · chair · the measurement' : 'Council · chair',
          worktree: false,
          startedBy: { kind: 'thread', label: COUNCIL_LABEL, threadId: rec.id, threadTitle: rec.title, why: kind === 'picker' ? 'picks one measurement for the council to run' : "picks one design from the council's answers" },
        });
        const chair = this.threads.get(thread.id);
        if (chair) {
          chair.rec.councilOf = rec.id;
          this.markDirty(chair);
        }
        return { who: nameOf(r, account, thread.model), threadId: thread.id, state: 'working' };
      } catch (e) {
        this.log.warn('a council chair failed to start', { threadId: rec.id, account: account.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return undefined;
  },

  // The phase under way ends at `ms` from now, or when the time for
  // everything before the chair does, whichever is first.
  setCouncilDeadline(this: Runner, st: ThreadState, ms: number): void {
    const c = st.rec.council!;
    const cap = c.phase !== 'chair' && c.capAt ? Date.parse(c.capAt) : Infinity;
    c.deadline = new Date(Math.min(this.clock.now() + ms, cap)).toISOString();
    this.markDirty(st);
    this.armCouncilTimer(st);
  },

  // The asking thread goes under Running, waiting on the council's threads
  // that are working now (place.ts waitOn, marked `council` so their
  // replies wake nobody: reconcileWaitsOf). Not while it has a turn or a
  // message of its own to get on with.
  parkOnCouncil(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    const c = rec.council;
    if (!c || !councilRunning(c) || rt.deleted || rec.archivedAt || rt.turn || rec.queue.length) return;
    const on = councilWorkers(c);
    if (!on.length) return;
    const waits = on.map((x) => ({ threadId: x.threadId, title: this.threads.get(x.threadId)?.rec.title ?? x.who, council: true as const }));
    const until = new Date(Math.max(this.clock.now(), Date.parse(c.deadline)) + PARK_SLACK_MS).toISOString();
    this.update({ threadId: rec.id, snoozedUntil: until, noted: true }, { thenPark: [{ kind: 'waitOn', waits }] });
    this.markDirty(st);
  },

  parkedOnCouncil(this: Runner, rec: ThreadRecord): boolean {
    return placeOf(rec).kind === 'snoozed' && Boolean(rec.waitingOn?.length) && rec.waitingOn!.every((w) => w.council);
  },

  armCouncilTimer(this: Runner, st: ThreadState): void {
    const id = st.rec.id;
    const c = st.rec.council;
    if (!c || !councilRunning(c)) return;
    const run = this.councilRuns.get(id) ?? { threads: [] };
    this.councilRuns.set(id, run);
    run.threads = councilThreads(c);
    run.timer?.cancel();
    run.timer = this.clock.setTimeout(() => {
      run.timer = undefined;
      const owner = this.threads.get(id);
      // Gone to a new runner, which has its own timer: what is still
      // working here stops at the same time.
      if (!owner || owner.rt.deleted) {
        this.councilRuns.delete(id);
        for (const t of run.threads) this.stopCouncilThread(t);
        return;
      }
      this.reconcileCouncilSafely(id);
    }, Math.max(0, Date.parse(c.deadline) - this.clock.now()) + 250);
  },

  reconcileCouncilSafely(this: Runner, threadId: string): void {
    const st = this.threads.get(threadId);
    if (!st) return;
    try {
      this.reconcileCouncil(st);
    } catch (e) {
      this.recoveryFailed(st, e);
    }
  },

  // A turn ended (completeTurn): in one of a council's threads, its council
  // looks again; in the asking thread, an answer that came while it was
  // busy goes in now. `local`: a command the runner answered itself, which
  // is no reply of a seat's.
  councilTurnEnded(this: Runner, st: ThreadState, outcome: TurnOutcome, lastText: string | undefined, local: boolean): void {
    const { rec } = st;
    if (rec.council) {
      this.reconcileCouncil(st);
      // The agent that asked (ask_council) has ended its turn: the thread
      // waits on the council, as it does after /council, until the answer
      // wakes it.
      if (rec.council.by && !local) this.parkOnCouncil(st);
      return;
    }
    if (!rec.councilOf) return;
    const owner = this.threads.get(rec.councilOf);
    if (owner && !local) this.reconcileCouncil(owner, { threadId: rec.id, outcome, lastText });
    this.reconcileCouncil(st);
  },

  // A thread is being deleted: its council stops, or its council goes on
  // without it.
  councilThreadDeleted(this: Runner, st: ThreadState): void {
    const { rec } = st;
    if (rec.council) {
      if (councilRunning(rec.council)) this.endCouncil(st, 'stopped', 'this thread was deleted');
      this.deleteCouncilCopies(rec.council);
      return;
    }
    const owner = rec.councilOf ? this.threads.get(rec.councilOf) : undefined;
    const c = owner?.rec.council;
    if (!owner || !c || !councilRunning(c)) return;
    const w = councilWorkers(c).find((x) => x.threadId === rec.id);
    if (w) settleGone(c, w, 'its thread was deleted');
    // A seat that answered and was deleted before the attack round has no
    // thread to be asked in: its answer stays, and it gives no second one.
    this.markDirty(owner);
    this.reconcileCouncilSafely(owner.rec.id);
  },

  // Where a council stands, from the records: called whenever that could
  // have changed (a turn ending, a finish, an archive, a delete, the
  // deadline, a start, a thread coming across from a runner handing over).
  // `ended`: the thread whose turn has just ended, with its reply.
  reconcileCouncil(this: Runner, st: ThreadState, ended?: CouncilTurnEnd): void {
    const { rec, rt } = st;
    if (rt.deleted) return;
    if (rec.councilOf && !rec.council) {
      // One of a council's threads that it has no more use for.
      const owner = this.threads.get(rec.councilOf);
      const c = owner?.rec.council;
      if (owner && !(c && councilWants(c, rec.id))) this.retireCouncilThread(st);
      return;
    }
    const c = rec.council;
    if (!c) return;
    if (!councilRunning(c)) {
      // Over: its copies go with the thread, and an answer that couldn't
      // go in before (a turn was running, the runner was handing over)
      // goes in now.
      if (rec.archivedAt) {
        if (c.seats.some((s) => s.copyId) || c.evidence?.some((e) => e.copyId)) {
          this.deleteCouncilCopies(c);
          this.markDirty(st);
        }
      } else if (!c.delivered) this.deliverCouncil(st);
      return;
    }
    let run = this.councilRuns.get(rec.id);
    if (run?.starting || run?.busy) return;
    if (rec.archivedAt) return this.stopCouncil(st, 'this thread was archived');
    // Started on a runner that has gone (a new release, a restart): it
    // carries on here, with its deadline's timer set again and the
    // fresh-eyes call made again if it was out.
    if (!run?.timer) {
      this.armCouncilTimer(st);
      run = this.councilRuns.get(rec.id)!;
    }
    if (c.freshEyes?.state === 'working' && !run.freshEyes) this.startCouncilFreshEyes(st);
    run.busy = true;
    try {
      this.stepCouncil(st, ended);
    } finally {
      delete run.busy;
    }
  },

  stepCouncil(this: Runner, st: ThreadState, ended?: CouncilTurnEnd): void {
    const { rec } = st;
    const c = rec.council!;
    for (let i = 0; i < 12 && councilRunning(c); i++) {
      this.settleCouncilThreads(st, ended);
      // A seat is being replaced, or a measurement's copy made.
      if (this.councilRuns.get(rec.id)?.starting) return;
      const step = nextCouncilStep(c, this.clock.now());
      if (step.kind === 'wait') return;
      if (step.kind === 'timeUp') {
        for (const w of councilWorkers(c)) {
          if (!step.threadIds.includes(w.threadId)) continue;
          // What a seat had written so far counts if it is a whole answer.
          const reply = w.kind === 'seat' || w.kind === 'attack' ? bestReply(w.kind, this.councilTexts(w.threadId, w.since)) : undefined;
          settleGone(c, w, cutOffWhy(c), { reply, ...(w.kind === 'measure' ? { output: this.councilOutput(c) } : {}) });
          this.stopCouncilThread(w.threadId);
        }
        this.markDirty(st);
        continue;
      }
      if (step.kind === 'end') return this.endCouncil(st, step.phase, step.why);
      // The thread waits on whoever works next, if it was still waiting
      // (the user may have written to it since).
      const parked = this.parkedOnCouncil(rec);
      const goes = this.startCouncilStage(st, step);
      this.markDirty(st);
      if (!councilRunning(c)) return;
      for (const id of councilThreads(c)) if (!councilWants(c, id)) this.retireCouncilThread(this.threads.get(id));
      if (parked) this.parkOnCouncil(st);
      if (!goes) return;
    }
  },

  // One stage begins. False when it is being started off to one side (a
  // copy is being made) or the council ended: the step is not looked at
  // again until that says so.
  startCouncilStage(this: Runner, st: ThreadState, step: Exclude<CouncilStep, { kind: 'wait' | 'timeUp' | 'end' }>): boolean {
    const { rec } = st;
    const c = rec.council!;
    const say = (text: string) => this.emit(st, { type: 'system.note', text });
    const mins = (ms: number) => Math.round(ms / 60_000);
    if (step.kind === 'startFreshEyes') {
      this.startCouncilFreshEyes(st);
      // Its call is out: where nothing else is waited on meanwhile (a
      // folder with no copies, so no measurement), this is how long for.
      if (c.freshEyes?.state === 'working') this.setCouncilDeadline(st, FRESH_EYES_MS + 10_000);
      else c.freshEyes ??= { state: 'gone', why: 'it could not be asked' };
      return true;
    }
    if (step.kind === 'startPick') {
      // No login to pick one: it goes on with nothing measured.
      c.picker = this.startCouncilChair(st, 'picker') ?? { who: 'nobody', threadId: '', state: 'gone', why: 'no login had room to pick one' };
      moveCouncil(c, 'pick', this.isoNow());
      this.setCouncilDeadline(st, COUNCIL_PICK_MS);
      const dropped = c.seats.filter((s) => s.state !== 'answered');
      const again = (c.round ?? 1) > 1;
      if (c.picker.threadId) say(`${councilStatus(c)}: ${c.picker.who} is ${again ? 'deciding whether a new check the seats named is worth running' : `choosing one thing to measure before the seats read each other's answers`}.${!again && dropped.length ? ` ${joinNames(dropped.map((s) => s.who))} gave no answer.` : ''}`);
      return true;
    }
    if (step.kind === 'startScript') {
      const e = beginEvidence(c, step.pick);
      const by = c.seats.find((s) => s.letter === e.by);
      const runBy = c.seats.find((s) => s.letter === e.runBy);
      moveCouncil(c, 'script', this.isoNow());
      this.setCouncilDeadline(st, COUNCIL_SCRIPT_MS);
      // Its seat wrote the script with its answer: nobody to wait for.
      if (e.state === 'ready') {
        say(`${councilStatus(c)}: the chair picked one thing to measure. ${by?.who ?? `Seat ${e.by}`} proposed it and wrote its script with its answer, so ${runBy?.who ?? `seat ${e.runBy}`} runs it now in a fresh copy of this folder.`);
        return true;
      }
      if (!by || !this.askCouncilThread(st, { kind: 'script', threadId: by.threadId, who: by.who }, scriptBrief(e, mins(COUNCIL_MEASURE_MS)), 'The council picked its measurement')) {
        Object.assign(e, { state: 'unrun', why: `seat ${e.by} couldn't be asked for its script` });
        return true;
      }
      say(`${councilStatus(c)}: the chair picked one thing to measure. ${by.who} proposed it and is writing the script, then ${runBy?.who ?? `seat ${e.runBy}`} runs it in a fresh copy of this folder.`);
      return true;
    }
    if (step.kind === 'startMeasure') {
      void this.startCouncilMeasure(st);
      return false;
    }
    if (step.kind === 'startAttack') {
      if (step.unmeasured) c.unmeasured = step.unmeasured;
      // Fresh eyes is read in this round or not at all.
      if (c.freshEyes?.state === 'working') c.freshEyes = { state: 'gone', why: "it hadn't answered when the seats began reading each other" };
      const seats = beginAttack(c);
      moveCouncil(c, 'attack', this.isoNow());
      this.setCouncilDeadline(st, COUNCIL_ATTACK_MS);
      for (const s of seats) {
        if (this.askCouncilThread(st, { kind: 'attack', threadId: s.threadId, who: s.who }, attackBrief(c, s, mins(COUNCIL_ATTACK_MS)), "The council's next round")) continue;
        Object.assign(s.attacks!.at(-1)!, { state: 'gone', why: "it couldn't be asked" });
      }
      const e = c.evidence?.at(-1);
      const measured = e?.state === 'done' && e.round === c.round;
      say(`${councilStatus(c)}: ${joinNames(seats.map((s) => s.who))} are reading each other's answers by letter${measured ? `, with what Evidence ${e.n} measured` : ''}, and attacking them. ${measured ? '' : `Nothing was measured first: ${e && e.state !== 'done' && e.round === c.round ? e.why ?? 'the measurement was not run' : c.unmeasured ?? 'no measurement was picked'}. `}They have up to ${mins(COUNCIL_ATTACK_MS)} minutes.`);
      return true;
    }
    if (step.unmeasured && !c.evidence?.length) c.unmeasured = step.unmeasured;
    if (c.freshEyes?.state === 'working') c.freshEyes = { state: 'gone', why: "it hadn't answered when the chair began" };
    const chair = this.startCouncilChair(st, 'chair');
    if (!chair) {
      this.endCouncil(st, 'short', 'no login had room to chair it');
      return false;
    }
    const answers = c.seats.filter((s) => s.state === 'answered');
    c.chair = chair;
    moveCouncil(c, 'chair', this.isoNow());
    this.setCouncilDeadline(st, COUNCIL_CHAIR_MS);
    say(`${councilStatus(c)}: ${chair.who} is picking one design from ${answers.length} answers${(c.round ?? 1) > 1 ? ' and what the seats said of each other' : ''}.`);
    return true;
  },

  // Sends one of a council's threads its next job (or a reminder), noting
  // where its thread stood, so an older turn's end isn't read as the reply.
  // False when it can't be sent.
  askCouncilThread(this: Runner, st: ThreadState, w: CouncilWorker, text: string, wakeReason: string): boolean {
    const t = this.threads.get(w.threadId);
    if (!t || t.rt.deleted) return false;
    try {
      const since = this.store.log(t.rec.id).lastSeq;
      // A seat put away since its last turn comes back out for this, as
      // any thread sent a message does.
      this.sendTo(t, text, [], { origin: 'runner', queue: true, wakeReason });
      noteAsked(st.rec.council!, w, since);
      this.markDirty(st);
      return true;
    } catch (e) {
      this.log.warn("couldn't ask a council's thread", { threadId: w.threadId, error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  },

  // The script is in hand: a fresh copy of the folder is made, the script
  // written into it by the runner (so what runs is what was written), and
  // a seat on another lab started there to run and check it. The seat the
  // chair named, else any other that answered.
  async startCouncilMeasure(this: Runner, st: ThreadState): Promise<void> {
    const { rec } = st;
    const c = rec.council!;
    const e = c.evidence!.at(-1)!;
    const run = this.councilRuns.get(rec.id);
    if (!run || run.starting) return;
    run.starting = true;
    const root = folderCopiesRoot(this.cfg.home);
    const still = () => !st.rt.deleted && rec.council === c && c.phase === 'script' && e.state === 'ready' && !c.finished;
    let made: FolderCopyResult | undefined;
    try {
      made = await createFolderCopy({ root, source: rec.cwd, owner: rec.id });
      if (!still()) return;
      if (made.kind === 'none') {
        Object.assign(e, { state: 'unrun', why: `no fresh copy of this folder could be made to run it in (${made.detail})` });
        return;
      }
      const copy = made.copy;
      fs.writeFileSync(path.join(copy.folder, evidenceFiles(e.n).script), `${e.script ?? ''}\n`, { mode: 0o755 });
      const order = [e.runBy, ...c.seats.filter((s) => s.state === 'answered' && s.letter !== e.by && s.letter !== e.runBy).map((s) => s.letter)];
      for (const letter of order) {
        const seat = c.seats.find((s) => s.letter === letter);
        const from = seat ? this.threads.get(seat.threadId)?.rec : undefined;
        if (!seat || !from) continue;
        try {
          const { thread } = this.create({
            text: measureBrief({ question: c.question, evidence: { ...e, runBy: letter }, folder: copy.folder, minutes: Math.round(COUNCIL_MEASURE_MS / 60_000), byAgent: Boolean(c.by) }),
            cwd: copy.folder,
            accountId: from.accountId,
            model: from.model,
            effort: from.effort ?? 'high',
            permissionMode: reviewMode(heldMode(rec)),
            title: cutSafely(`Council · Evidence ${e.n} · run by seat ${letter}`, 120),
            worktree: false,
            startedBy: { kind: 'thread', label: COUNCIL_LABEL, threadId: rec.id, threadTitle: rec.title, why: "runs and checks the council's measurement" },
          });
          const t = this.threads.get(thread.id);
          if (t) {
            t.rec.councilOf = rec.id;
            this.markDirty(t);
          }
          Object.assign(e, { state: 'measuring', runBy: letter, copyId: copy.id, folder: copy.folder, threadId: thread.id, who: seat.who });
          made = undefined;
          break;
        } catch (err) {
          this.log.warn("a council's measurement failed to start", { threadId: rec.id, seat: letter, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (e.state !== 'measuring') {
        Object.assign(e, { state: 'unrun', why: 'no seat on another lab could be started to run it' });
        return;
      }
      const parked = this.parkedOnCouncil(rec);
      moveCouncil(c, 'measure', this.isoNow());
      this.setCouncilDeadline(st, COUNCIL_MEASURE_MS);
      this.emit(st, { type: 'system.note', text: `${councilStatus(c)}: ${e.who} is running Evidence ${e.n} in a fresh copy of this folder and checking it. It has up to ${Math.round(COUNCIL_MEASURE_MS / 60_000)} minutes.` });
      if (parked) this.parkOnCouncil(st);
    } catch (err) {
      this.log.warn("a council's measurement couldn't be set up", { threadId: rec.id, error: err instanceof Error ? err.message : String(err) });
      if (still()) Object.assign(e, { state: 'unrun', why: "the fresh copy to run it in couldn't be made" });
    } finally {
      delete run.starting;
      if (made?.kind === 'copy') void deleteFolderCopy(root, made.copy.id).catch(() => undefined);
      this.markDirty(st);
      queueMicrotask(() => this.reconcileCouncilSafely(rec.id));
    }
  },

  // What a measurement's script printed, read from the file it was told to
  // print to in its copy. The seat that ran it could have written that
  // file by hand; what it can't do is leave the seat that wrote the script
  // to report its own numbers.
  councilOutput(this: Runner, c: CouncilRecord): string | undefined {
    const e = c.evidence?.at(-1);
    if (!e?.copyId || !e.folder) return undefined;
    try {
      const file = path.join(e.folder, evidenceFiles(e.n).output);
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return undefined;
      const fd = fs.openSync(file, 'r');
      try {
        // The start and the end are what is kept (clipOutput): a file of
        // any size is read no further than that.
        const max = 64_000;
        const head = Buffer.alloc(Math.min(stat.size, max));
        fs.readSync(fd, head, 0, head.length, 0);
        if (stat.size <= max) return head.toString('utf8');
        const tail = Buffer.alloc(max);
        fs.readSync(fd, tail, 0, max, stat.size - max);
        return `${head.toString('utf8')}\n${tail.toString('utf8')}`;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return undefined;
    }
  },

  // The read by a model with no tools and no sight of the folder: one call
  // (models/index.ts), which is Claude on the logins set aside for small
  // jobs. Skipped, and said so, where that call may not see this folder's
  // text: a private folder, or one kept for a pool's own logins.
  startCouncilFreshEyes(this: Runner, st: ThreadState): void {
    const { rec } = st;
    const c = rec.council!;
    const run = this.councilRuns.get(rec.id);
    if (!run || run.freshEyes || (c.freshEyes && c.freshEyes.state !== 'working')) return;
    const settle = (next: CouncilFreshEyes) => {
      delete run.freshEyes;
      if (rec.council !== c || (c.freshEyes && c.freshEyes.state !== 'working')) return;
      c.freshEyes = next;
      this.markDirty(st);
    };
    const models = this.models;
    if (!models) return settle({ state: 'skipped', why: 'this runner has no logins set aside for small jobs' });
    if (models.isPrivateFolder?.(rec.cwd)) return settle({ state: 'skipped', why: 'this is a private folder' });
    if (keptForPool(this, rec)) return settle({ state: 'skipped', why: "this folder is kept for one pool's logins, and the call would go outside them" });
    c.freshEyes = { state: 'working' };
    run.freshEyes = true;
    this.markDirty(st);
    const why: Record<string, string> = { private: 'this is a private folder', 'no-pool': 'no logins are set aside for small jobs', off: 'small jobs are turned off', 'no-room': 'its login had no room', timeout: 'it took too long', provider: 'the call failed' };
    void models
      .generate({ feature: 'councilFreshEyes', cwd: rec.cwd, system: FRESH_EYES_SYSTEM, prompt: freshEyesPrompt(c), maxTokens: 700, strong: true, timeoutMs: FRESH_EYES_MS })
      .then(
        (res) => settle(res.ok ? { state: 'answered', text: res.value } : { state: res.reason === 'private' || res.reason === 'no-pool' || res.reason === 'off' ? 'skipped' : 'gone', why: why[res.reason] ?? 'the call failed' }),
        () => settle({ state: 'gone', why: 'the call failed' }),
      )
      .finally(() => queueMicrotask(() => this.reconcileCouncilSafely(rec.id)));
  },

  // Each thread the council is waiting on, read from the thread: its reply
  // once its turn is over and nothing of its is still going. One not here
  // is on a runner handing over; the deadline settles it.
  settleCouncilThreads(this: Runner, st: ThreadState, ended?: CouncilTurnEnd): void {
    const c = st.rec.council!;
    for (const who of councilWorkers(c)) {
      const t = this.threads.get(who.threadId);
      if (!t || t.rt.deleted) continue;
      const tr = t.rec;
      if (t.rt.turn || tr.queue.length > 0 || t.rt.tasks.length > 0 || tr.subagents?.some((a) => a.status === 'running')) continue;
      const heard = ended?.threadId === who.threadId ? ended : undefined;
      // Waiting for its login's limit to reset, the network or room: it
      // carries on by itself, and the deadline is what gives up on it.
      // But a seat in round 1 hands its place to the next lab.
      const stalled = tr.limitHitTurn !== undefined || Boolean(tr.waitingForNetwork) || Boolean(tr.waitingForRoom);
      if (who.kind === 'seat' && (tr.limitHitTurn !== undefined || tr.waitingForRoom) && this.replaceCouncilSeat(st, who)) return;
      const gone = (why: string) => {
        settleGone(c, who, why, who.kind === 'measure' ? { output: this.councilOutput(c) } : undefined);
        this.markDirty(st);
      };
      if (!heard && !tr.finished) {
        if (tr.archivedAt) {
          gone('its thread was put away');
          continue;
        }
        // Not begun yet, or stalled, or (a thread asked a second time) the
        // turn that answers it hasn't ended.
        if (stalled || !tr.lastTurnCompletedSeq || (who.since !== undefined && tr.lastTurnCompletedSeq <= who.since)) continue;
      }
      const how = heard?.outcome ?? (tr.finished ? 'completed' : this.councilTurnOutcome(t));
      if (how !== 'completed') {
        if (!stalled) gone(how === 'interrupted' ? 'it was stopped' : how === 'failed' ? 'its turn failed' : 'its turn never ended');
        continue;
      }
      // The reply that is what it was asked for, among what it said since:
      // a thread often ends its turn with a line of summary after it.
      const reply = bestReply(who.kind, this.councilTexts(who.threadId, who.since)) ?? heard?.lastText ?? tr.finished?.reply;
      const { remind } = settleReply(c, who, reply ? cutSafely(reply.trim(), COUNCIL_ANSWER_CHARS, '…') : reply, who.kind === 'measure' ? this.councilOutput(c) : undefined);
      this.markDirty(st);
      if (remind && !this.askCouncilThread(st, who, remind, 'Its reply had no answer in it')) settleGone(c, who, "it couldn't be asked again");
    }
  },

  // A seat whose login ran out in round 1 gives its place to the next lab
  // that isn't sitting, as a review's does (lab-review.ts,
  // replaceReviewer), in a fresh copy and with what is left of the round.
  // Said in the thread: a council never swaps a model in silently. False
  // when there is nobody to take it, or too little of the round left.
  replaceCouncilSeat(this: Runner, st: ThreadState, w: CouncilWorker): boolean {
    const { rec } = st;
    const c = rec.council!;
    const run = this.councilRuns.get(rec.id);
    const seat = c.seats.find((s) => s.threadId === w.threadId);
    const left = Date.parse(c.deadline) - this.clock.now();
    if (!run || run.starting || !seat || c.phase !== 'round1' || left < COUNCIL_REPLACE_MS) return false;
    const next = this.councilCandidates(rec).find((p) => !c.seats.some((s) => s.lab === p.lab) && !c.seats.some((s) => this.threads.get(s.threadId)?.rec.accountId === p.accountId));
    if (!next) return false;
    run.starting = true;
    Object.assign(seat, { state: 'gone', why: `its login ran out of room, and ${next.lab} took its place` });
    this.stopCouncilThread(seat.threadId);
    this.deleteCouncilCopies({ ...c, seats: [seat], evidence: [] });
    this.markDirty(st);
    this.emit(st, { type: 'system.note', text: `${councilStatus(c)}: ${seat.who} ran out of room on its login, so ${next.who} takes its place with the ${Math.round(left / 60_000)} minutes left.` });
    const root = folderCopiesRoot(this.cfg.home);
    let made: FolderCopyResult | undefined;
    void (async () => {
      try {
        made = seat.copyId === undefined && !c.seats.some((s) => s.copyId) ? { kind: 'none', reason: 'not-a-repo', detail: '' } : await createFolderCopy({ root, source: rec.cwd, owner: rec.id });
        if (st.rt.deleted || rec.council !== c || c.phase !== 'round1' || c.finished) return;
        const parked = this.parkedOnCouncil(rec);
        const put = this.startCouncilSeat(st, next, seatLetter(c.seats.length), made, Math.max(1, Math.round((Date.parse(c.deadline) - this.clock.now()) / 60_000)));
        c.seats.push(put);
        made = undefined;
        this.armCouncilTimer(st);
        if (parked) this.parkOnCouncil(st);
      } catch (e) {
        this.log.warn("a council seat's replacement failed to start", { threadId: rec.id, account: next.accountId, error: e instanceof Error ? e.message : String(e) });
        seat.why = 'its login ran out of room';
      } finally {
        delete run.starting;
        if (made?.kind === 'copy') void deleteFolderCopy(root, made.copy.id).catch(() => undefined);
        this.markDirty(st);
        queueMicrotask(() => this.reconcileCouncilSafely(rec.id));
      }
    })();
    return true;
  },

  // How a thread's last turn ended, from its log.
  councilTurnOutcome(this: Runner, t: ThreadState): 'completed' | 'failed' | 'interrupted' | undefined {
    try {
      const log = this.store.log(t.rec.id);
      for (let to = log.lastSeq; to >= 1; to -= 200) {
        for (const e of log.read(Math.max(1, to - 199), to).reverse()) {
          if (e.type === 'turn.completed') return (e as unknown as { outcome: 'completed' | 'failed' | 'interrupted' }).outcome;
        }
      }
    } catch {
      // Unreadable: said as unknown.
    }
    return undefined;
  },

  // What a thread's agent has said since `since` (its log's last event
  // when it was last asked something; the start, for one asked once),
  // oldest first.
  councilTexts(this: Runner, threadId: string, since = 0): string[] {
    try {
      const log = this.store.log(threadId);
      const said = new Map<string, string>();
      for (const e of log.read(Math.max(1, since + 1, log.lastSeq - 3000), log.lastSeq)) {
        if (e.type !== 'assistant.text') continue;
        const text = e.text.trim();
        if (text) said.set(e.itemId || String(e.seq), text);
      }
      return [...said.values()];
    } catch {
      return [];
    }
  },

  // Stops one of a council's threads' turns, if it is here and in one.
  stopCouncilThread(this: Runner, threadId: string): void {
    const t = this.threads.get(threadId);
    if (!t || t.rt.deleted || !t.rt.turn || t.rt.turn.interruptRequested) return;
    try {
      this.interrupt(threadId);
    } catch (e) {
      this.log.warn("couldn't stop a council's thread", { threadId, error: e instanceof Error ? e.message : String(e) });
    }
  },

  // One of a council's threads, its part over, is put away, as a review's
  // is: unless the user took it over (wrote in it, starred it, brought it
  // back out), and not mid-turn (its turn's end comes back here).
  retireCouncilThread(this: Runner, t: ThreadState | undefined): void {
    if (!t || t.rt.deleted || t.rec.archivedAt || t.rt.turn || t.rec.queue.length || !t.rec.councilOf) return;
    if (t.rec.starredAt || t.rec.keptOut || t.rec.interruptedMessages?.length) return;
    try {
      const log = this.store.log(t.rec.id);
      const said = log.read(1, log.lastSeq).filter((e) => e.type === 'user.message');
      if (said.slice(1).some((m) => (!m.origin || m.origin === 'phone') && !m.notOwner && !sentByAgent(m.text))) return;
    } catch {
      return;
    }
    this.update({ threadId: t.rec.id, archived: true, archivedBy: 'threadbear', why: 'its answer went back to the council' });
  },

  // A council ends: its timer goes, its threads stop and are put away, and
  // what it found goes to the thread that asked (deliverCouncil). The
  // copies stay while the thread does, so a seat's thread still opens on
  // what it built; they go when the thread is archived, or asks again.
  endCouncil(this: Runner, st: ThreadState, phase: 'answered' | 'short' | 'failed' | 'stopped', why?: string): void {
    const { rec } = st;
    const c = rec.council;
    if (!c || !councilRunning(c)) return;
    closeCouncilWork(c, phase === 'stopped' ? 'the council was stopped' : 'the council ended first');
    if (c.freshEyes?.state === 'working') c.freshEyes = { state: 'gone', why: 'the council ended first' };
    moveCouncil(c, phase, this.isoNow(), why);
    // Nothing to deliver for one that was stopped.
    if (phase === 'stopped') c.delivered = true;
    this.markDirty(st);
    const run = this.councilRuns.get(rec.id);
    run?.timer?.cancel();
    this.councilRuns.delete(rec.id);
    for (const id of councilThreads(c)) {
      this.stopCouncilThread(id);
      this.retireCouncilThread(this.threads.get(id));
    }
    this.log.info('council ended', { threadId: rec.id, council: c.id, phase, why });
    // Nothing worth keeping a copy for.
    if (phase === 'stopped' || phase === 'failed') this.deleteCouncilCopies(c);
    if (phase === 'stopped') {
      if (!st.rt.deleted && !rec.archivedAt) {
        this.emit(st, { type: 'system.note', text: `The council stopped: ${why ?? 'it was stopped'}.` });
        if (this.parkedOnCouncil(rec)) {
          this.park(st, { kind: 'unsnooze' });
          this.armSnoozeTimer();
          this.markDirty(st);
        }
      }
      return;
    }
    this.deliverCouncil(st);
  },

  // /council stop, Stop, the thread archived or deleted.
  stopCouncil(this: Runner, st: ThreadState, why: string): void {
    if (councilRunning(st.rec.council)) this.endCouncil(st, 'stopped', why);
  },

  // One that never got going: its record goes too, as there is nothing to
  // show for it.
  dropCouncil(this: Runner, st: ThreadState, why: string): void {
    const c = st.rec.council;
    if (!c) return;
    if (councilRunning(c)) {
      moveCouncil(c, 'stopped', this.isoNow(), why);
      c.delivered = true;
    }
    this.councilRuns.get(st.rec.id)?.timer?.cancel();
    this.councilRuns.delete(st.rec.id);
    for (const id of councilThreads(c)) {
      this.stopCouncilThread(id);
      this.retireCouncilThread(this.threads.get(id));
    }
    this.deleteCouncilCopies(c);
    this.markDirty(st);
  },

  // The seats' copies and the one a measurement ran in. What it measured
  // stays in the record: the script, what it printed, what was said of it.
  deleteCouncilCopies(this: Runner, c: Pick<CouncilRecord, 'seats' | 'evidence'> | undefined): void {
    const root = folderCopiesRoot(this.cfg.home);
    for (const x of [...(c?.seats ?? []), ...(c?.evidence ?? [])] as (CouncilSeat | CouncilEvidence)[]) {
      if (!x.copyId) continue;
      const id = x.copyId;
      delete x.copyId;
      void deleteFolderCopy(root, id).catch((e: unknown) => this.log.warn("couldn't delete a council's copy", { copy: id, error: e instanceof Error ? e.message : String(e) }));
    }
  },

  // The answer goes to the thread that asked, as a message the runner
  // sends itself and answers itself (councilAnswerTurn), so it lands as a
  // turn like any other: after whatever the thread is doing now.
  deliverCouncil(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    const c = rec.council;
    if (!c || c.delivered || councilRunning(c) || c.phase === 'stopped' || rt.deleted || rec.archivedAt) return;
    if (rt.turn || rec.queue.length || this.stopping || this.draining || rt.holds?.has('handover')) return;
    c.delivered = true;
    this.markDirty(st);
    try {
      // Two turns, one behind the other. The first holds what the council
      // did, which is long. The second is the answer, written as that
      // turn's summary, so an app that folds finished work shows the answer
      // and its card with the first turn inside the line of work above
      // them (docs/protocol/needs-you.md, "The summary"). What starts the
      // answer's turn is the run in one line.
      if (c.phase !== 'failed' && councilDetails(c)) this.sendTo(st, 'What the council did, before its answer.', [], { origin: 'runner', queue: true, wakeReason: COUNCIL_WORK_REASON });
      this.sendTo(st, c.phase === 'failed' ? 'The council gave no answer.' : councilWorked(c, this.councilCost(c)), [], { origin: 'runner', queue: true, wakeReason: COUNCIL_ANSWER_REASON });
    } catch (e) {
      delete c.delivered;
      this.log.warn("couldn't deliver a council's answer", { threadId: rec.id, error: e instanceof Error ? e.message : String(e) });
    }
  },

  // The chips over the asking thread's message box while its council runs
  // (worktrees.ts, actionsOf): Finish now and Stop council.
  councilChips(this: Runner, st: ThreadState): Action[] {
    const { rec, rt } = st;
    if (rec.archivedAt) return [];
    if (rec.council && councilRunning(rec.council)) return councilActions(rec.council);
    // Ask the council, while the thread waits on the user with a choice.
    if (rt.turn || rec.queue.length || rec.councilOf || rec.reviewOf || rec.sample || rec.confined || rec.outside) return [];
    const card = rec.needs?.needs === 'you' && rec.needs.seq === rec.lastTurnCompletedSeq ? rec.needs : undefined;
    return councilAskAction({ on: this.councilOn(), council: rec.council, asks: card?.asks, resolved: card?.resolved });
  },

  // What the council's threads cost, as their CLIs said (rec.costUsd): the
  // ones that are still here, and only some CLIs say.
  councilCost(this: Runner, c: CouncilRecord): CouncilCost {
    const ids = councilThreads(c);
    const costs = ids.map((id) => this.threads.get(id)?.rec.costUsd).filter((x): x is number => typeof x === 'number' && x > 0);
    return { usd: costs.reduce((a, b) => a + b, 0), said: costs.length, threads: ids.length };
  },

  // Whether a queued message is the runner's own for a council's answer,
  // or for its work just before it.
  isCouncilAnswer(this: Runner, msg: Pick<QueuedSend, 'origin' | 'wakeReason'>): boolean {
    return msg.origin === 'runner' && (msg.wakeReason === COUNCIL_ANSWER_REASON || msg.wakeReason === COUNCIL_WORK_REASON);
  },

  // The turn that message starts: the runner writes the answer as the
  // reply and ends the turn, with nothing sent to the thread's agent. The
  // agent hears it with the user's next message (agentNotice), unless a
  // thread of the council's had less access than this thread has now: then
  // it's the user's to read and pass on, as any thread's words are
  // (hibernation.ts, mayHear).
  councilAnswerTurn(this: Runner, st: ThreadState, msg: Pick<QueuedSend, 'wakeReason'>): true {
    const { rec, rt } = st;
    const turn = rt.turn!;
    turn.local = true;
    const c = rec.council;
    if (msg.wakeReason === COUNCIL_WORK_REASON) {
      // The long part, as a turn of its own just before the answer's.
      const details = c && !councilRunning(c) && c.phase !== 'stopped' ? councilDetails(c) : undefined;
      if (details) this.emit(st, { type: 'assistant.text', itemId: crypto.randomUUID(), text: details, final: true }, turn.turnId);
      this.markDirty(st);
      this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
      return true;
    }
    if (c && !councilRunning(c) && c.phase !== 'stopped') {
      const answer = councilAnswer(c, this.councilCost(c));
      const details = councilDetails(c);
      const from = [...c.seats.filter((s) => s.state === 'answered').map((s) => s.threadId), ...(c.chair?.state === 'answered' ? [c.chair.threadId] : []), ...(c.evidence ?? []).flatMap((e) => (e.state === 'done' && e.threadId ? [e.threadId] : []))];
      const me = this.authorityNow(rec.id);
      const tellAgent = c.phase !== 'failed' && from.every((id) => this.mayTellOf(me, id) && !this.threads.get(id)?.rec.outside);
      const held = c.phase !== 'failed' && !tellAgent ? "\n\nThis thread's agent hasn't been told: a seat had less access than this thread has now. Paste in what you want it to use." : '';
      // As this turn's summary: the one reply of the stretch back to the
      // user's /council, wherever a summary is read (the preview, a
      // notification, the phone, read_thread).
      this.emit(st, { type: 'assistant.text', itemId: crypto.randomUUID(), text: `${answer}${held}`, final: true, summary: true }, turn.turnId);
      rec.preview = oneLine(answer.replace(/^#+\s*/, ''), LIMITS.previewChars);
      // Its own agent asked (ask_council) and may hear it: the answer wakes
      // it as the next turn, and what the thread needs then is its to say.
      const wake = Boolean(c.by) && tellAgent;
      if (wake) this.sendTo(st, askedNotice(c, answer, details), [], { origin: 'runner', queue: true, wakeReason: COUNCIL_ASKED_REASON, ceiling: ceilingMode(me.mode) });
      else if (tellAgent) {
        const notice = councilNotice(c, answer, details);
        rec.agentNotice = rec.agentNotice ? `${rec.agentNotice}\n\n${notice}` : notice;
      }
      // The user's to act on: the card under the answer, in Needs you.
      if (!wake) {
        turn.localCard = councilCard(c, tellAgent);
        rec.forceUnread = true;
      }
      // This turn is as long as the council was: its length is what an
      // app's "Worked for 9m" over the answer adds up (completeTurn
      // measures from startedAt).
      turn.startedAt = this.clock.now() - councilTookMs(c);
    }
    this.markDirty(st);
    this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
    return true;
  },

  // Whether a message in the asking thread is a fact for its council: the
  // user's own words (not a command, not another thread's or a schedule's),
  // while the seats or the chair have yet to read what there is.
  councilTakesMessage(this: Runner, st: ThreadState, msg: QueuedSend): boolean {
    const c = st.rec.council;
    return Boolean(c && councilTakesFacts(c) && !this.councilRuns.get(st.rec.id)?.starting && fromMike(msg.text, msg) && !this.commandPlan(st, msg.text));
  },

  // The turn such a message starts: the runner keeps it for the seats'
  // next round and the chair, says so, and ends the turn with nothing sent
  // to the thread's agent, which may have a favourite and takes no part.
  // No limit is moved by it. The thread goes back to waiting.
  councilFactTurn(this: Runner, st: ThreadState, msg: QueuedSend): true {
    const { rec, rt } = st;
    const turn = rt.turn!;
    turn.local = true;
    const c = rec.council!;
    const kept = addCouncilFact(c, msg.text, this.isoNow());
    const pictures = msg.images?.length ? ' Only its words: a council takes no pictures or files.' : '';
    const when = c.phase === 'attack' ? 'the chair reads it, and the seats if there is another round' : 'the seats read it at their next round, and the chair after them';
    this.emit(
      st,
      { type: 'system.note', text: kept ? `${councilStatus(c)}: your message is a fact for the council, so ${when}.${pictures} It didn't go to this thread's agent. /council stop ends the council.` : `${councilStatus(c)}: the council already has ${COUNCIL_FACTS} messages from you and took no more. This one went to nobody. /council stop ends the council.` },
      turn.turnId,
    );
    this.markDirty(st);
    this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
    this.parkOnCouncil(st);
    return true;
  },

  // The user wrote to a thread whose council's chair is already deciding:
  // too late to be a fact, so it goes to the thread's agent as ever, and
  // they are told where the answer will turn up.
  councilHeardUser(this: Runner, st: ThreadState): void {
    const c = st.rec.council;
    if (!c || !councilRunning(c) || councilTakesFacts(c) || this.councilRuns.get(st.rec.id)?.starting) return;
    this.emit(st, { type: 'system.note', text: `${councilStatus(c)}, and its answer will arrive here when it's done. Your message went to this thread's agent, not to the council. /council stop ends it.` });
  },

  // Copies nobody wants any more, at a start: a thread's council's copies
  // stay while the thread is here and not archived.
  sweepCouncilCopies(this: Runner): void {
    const wanted = new Set<string>();
    for (const st of this.threads.values()) {
      if (st.rt.deleted || st.rec.archivedAt) continue;
      for (const x of [...(st.rec.council?.seats ?? []), ...(st.rec.council?.evidence ?? [])]) if (x.copyId) wanted.add(x.copyId);
    }
    const now = this.clock.now();
    void deleteUnwantedFolderCopies(folderCopiesRoot(this.cfg.home), (copy) => wanted.has(copy.id) || now - copy.createdAt < SWEEP_SPARES_MS)
      .then((r) => {
        if (r.deleted.length || r.failed.length) this.log.info('swept folder copies', { deleted: r.deleted.length, failed: r.failed.length });
      })
      .catch((e: unknown) => this.log.warn("couldn't sweep folder copies", { error: e instanceof Error ? e.message : String(e) }));
  },
};

export type CouncilPart = RunnerPart<typeof councilPart>;

// One of a council's threads' turns as it ended, for the council's look.
export type CouncilTurnEnd = { threadId: string; outcome: TurnOutcome; lastText?: string };
