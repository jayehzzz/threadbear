// Words written for a thread's agent earlier, by a thread with less access
// (or by one whose access can't be known here), that reach it later: a held
// report from a thread it started (runner/nested.ts), a reply from a thread
// it started on another runner (far-reports.ts), a schedule another thread
// set up for it (schedules.ts), a waited-on thread's closing reply
// (runner/hibernation.ts). Each carries a ceiling: the most access the
// receiving thread may have when the words reach its agent, as send_message
// would have let them reach it then. If Mike has raised it above that since,
// they aren't handed to its agent: he's shown the thread instead, with a
// note, and no turn (Daybreak findings 162, 163 and 164, 22 Nov 2026; the
// waits had this since 12 Nov).
//
// The check is made where the words are handed over (sendTo, for a message
// that starts or joins a turn now) and again as a queued one is taken off
// the queue (kickQueue), so a message that waited behind a busy turn while
// Mike raised the thread is held too. Each method's `this` is the Runner;
// runner.ts puts them on its prototype.
import type { Runner, ThreadState, Turn } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { PermissionMode, TurnOutcome } from '../protocol.ts';
import type { QueuedSend } from '../store.ts';
import { above, CEILING_REFUSED, ceilingMode, higherMode, lowerMode, raises, type Authority } from '../access.ts';
export { CEILING_REFUSED, ceilingMode, higherMode, lowerMode };
import { senderPrefix } from './nested.ts';
import { ErrorCode, RpcError, sentByAgent } from '../protocol.ts';
import { heldMode } from './outside.ts';

export const ceilingPart = {
  // Whether words with this ceiling may go to the agent of a thread with
  // access `me`: it has no more than the ceiling, or (`from`, a thread on
  // this runner that wrote them) the writer has as much as it has now, as
  // send_message goes by (mayTellOf). Without a ceiling, only the second.
  mayPassOn(this: Runner, me: Authority, ceiling: PermissionMode | undefined, from?: string): boolean {
    if (from && this.mayTellOf(me, from)) return true;
    return ceiling !== undefined && !above(me, { mode: ceilingMode(ceiling) });
  },

  // Whether a message with this ceiling may reach `st`'s agent now. One
  // with none isn't held to one (Mike's, a thread's own, the runner's).
  underCeiling(this: Runner, st: ThreadState, ceiling: unknown): boolean {
    if (ceiling === undefined) return true;
    return !above(this.authorityNow(st.rec.id), { mode: ceilingMode(ceiling) });
  },

  // A restricted helper brief or update may be with the adapter while it
  // prepares the prompt, and the run goes on past its turn by itself (a
  // background job waking the CLI, the network or a login coming back).
  // Keep the helper within the run's ceiling until the run ends, since the
  // runner cannot tell when every provider has read the input.
  checkRaiseOverCeiling(this: Runner, st: ThreadState, mode: PermissionMode): void {
    // Lowering it, or setting what it has (effective, including any outside
    // hold), gives no words more access.
    if (!raises(mode, this.modeOf(st.rec))) return;
    const turn = st.rt.turn;
    const ceiling = turn?.helperRunId ? turn.ceilings?.get(turn.turnId) : undefined;
    const run = st.rec.coordinatorHelperFor ? this.coordinators?.helperCarryOn(st.rec.id)?.ceiling : undefined;
    if ((ceiling && raises(mode, ceiling)) || (run && raises(mode, run))) {
      throw new RpcError(ErrorCode.busy, 'This helper is working on words from its coordinator, which has less access. Try raising its permissions after its task is done.');
    }
    // A message its CLI holds to start a turn with later, at the mode it
    // has then (Session.unstarted): not raised above that message's ceiling
    // till its agent has it, as the runner's own queue is checked
    // (Codex's review of Daybreak finding 224, 2 Dec 2026).
    for (const id of st.rt.session?.unstarted?.() ?? []) {
      const own = turn?.ceilings?.get(id);
      const merged = turn?.mergedCeilings?.get(id);
      const held = own !== undefined && merged !== undefined ? lowerMode(ceilingMode(own), merged) : own ?? merged;
      if (held !== undefined && raises(mode, ceilingMode(held))) {
        throw new RpcError(ErrorCode.busy, "This thread's agent hasn't started on a message from a thread with less access yet. Try raising its permissions in a moment.");
      }
    }
  },

  // What a carry-on the runner sends by itself (the network or a login
  // back, a restart, a nudge) holds to: a helper's run ceiling, and the
  // lowest ceiling of words since its last completed turn, which its agent
  // may never have read (Gemini's third review of Daybreak finding 224).
  // A helper goes by its run (raising it is refused until the run ends),
  // so a carry-on it withholds always reaches the run's end.
  carryOnCeiling(this: Runner, st: ThreadState): { ceiling?: PermissionMode; helperRunId?: string } {
    if (st.rec.coordinatorHelperFor) return this.coordinators?.helperCarryOn(st.rec.id) ?? {};
    return st.rec.carryCeiling !== undefined ? { ceiling: ceilingMode(st.rec.carryCeiling) } : {};
  },

  // A message with a ceiling below Full is in a turn: kept on the record
  // until a turn completes (carryCeiling), and for a saved stopped message
  // by its seq (interruptedCeilings).
  noteTurnCeiling(this: Runner, st: ThreadState, ceiling: PermissionMode | undefined): void {
    if (ceiling === undefined || ceilingMode(ceiling) === 'full') return;
    if (st.rt.turn) {
      st.rt.turn.freshWork = false;
      st.rt.turn.clearsCarry = false;
    }
    const rec = st.rec;
    rec.carryCeiling = rec.carryCeiling !== undefined ? lowerMode(ceilingMode(rec.carryCeiling), ceilingMode(ceiling)) : ceilingMode(ceiling);
    this.markDirty(st);
  },

  // Mike raised `st` to Full while a turn ran (`held`, what its agent gets
  // now; `was`, what it had): the turn is marked, and its model going on
  // once the CLI has Full in effect (Session.fullNow) marks it as carried
  // on at Full (noteFullSeen). Anything below Full meanwhile (a lower, an
  // outside hold) takes the marks off. Not an agent's raise (`notMike`, as
  // update_thread from another thread), nor with a session on its way out
  // (another folder or login in the same call: also `notMike`; picked in
  // another, raiseEndsCarry sees the handoff), a turn the
  // runner answered itself, a compaction (its message still to go), or a
  // coordinator's helper, which goes by its run's ceiling.
  noteRaiseMidTurn(this: Runner, st: ThreadState, held: PermissionMode, was: PermissionMode, notMike: boolean): void {
    const turn = st.rt.turn;
    if (!turn) return;
    if (held !== 'full') {
      delete turn.raisedFull;
      delete turn.fullSeen;
      return;
    }
    if (!raises(held, was) || notMike || !turn.dispatched || turn.local || turn.housekeeping || turn.precompact || turn.helperRunId || st.rec.coordinatorHelperFor) return;
    turn.raisedFull = true;
  },

  // Its model gave output with the CLI at Full after the raise: Full
  // reached the turn while it was live. Not a compaction's.
  noteFullSeen(this: Runner, st: ThreadState): void {
    const turn = st.rt.turn;
    if (turn?.raisedFull && !turn.precompact && st.rt.session?.fullNow?.()) turn.fullSeen = true;
  },

  // Whether a turn that ended ends the carry ceiling because Mike raised it
  // to Full mid-turn. His raise of a running turn is his say for it to go
  // on at Full on what it holds, as the cards Full wouldn't have shown are
  // allowed on the spot, so a carry-on resuming it gives those words nothing
  // he didn't (thread 60a6fb86, 7 Dec 2026: a schedule's Auto thread raised
  // to Full mid-turn lost the line two hours on, and the network carry-on
  // was held at Auto for good). Only once Full really reached the live turn
  // (noteFullSeen: a raise the CLI didn't take, one still switching, or a
  // Codex turn whose sandbox stays as it started never counts), the turn
  // not stopped (Mike, an archive, a mode switch that failed), and the
  // thread still Full. A raise while idle never counts: a carry-on would be
  // the first time those words run at Full. Words its CLI hadn't started on
  // refused the raise (checkRaiseOverCeiling); queued and saved stopped
  // messages keep their own ceilings.
  raiseEndsCarry(this: Runner, st: ThreadState, turn: Turn, outcome: TurnOutcome | undefined): boolean {
    // Not with a handoff waiting (another folder or login, picked before or
    // after the raise): the next turn is a fresh session told the thread.
    return Boolean(turn.raisedFull && turn.fullSeen) && outcome !== 'interrupted' && this.modeOf(st.rec) === 'full' && !st.rec.handoff;
  },

  noteInterruptedCeiling(this: Runner, st: ThreadState, seq: number, ceiling: PermissionMode | undefined): void {
    if (ceiling === undefined || ceilingMode(ceiling) === 'full') return;
    (st.rec.interruptedCeilings ??= {})[String(seq)] = ceilingMode(ceiling);
  },

  // The ceiling of another thread's message as it's accepted for `st`: what
  // `st` has now, which the send was allowed for (with no card, the sender
  // had as much; with one, Mike said yes at this). Not the sender's own, as
  // the line naming it is only words another Mac could have written.
  agentCeiling(this: Runner, st: ThreadState): PermissionMode {
    return ceilingMode(this.authorityNow(st.rec.id).mode);
  },

  // A queued message from before ceilings (22 Nov 2026), as it leaves the
  // queue: a schedule's goes by the schedule's own ceiling (schedules.ts,
  // "Ceilings"), another thread's by what its sender has now (as
  // send_message would), anything else (Mike's, the runner's) by none.
  legacyCeiling(this: Runner, q: Pick<QueuedSend, 'text' | 'origin' | 'scheduleId'>): PermissionMode | undefined {
    // (main.ts sets scheduleCeiling wherever a Scheduler runs.)
    if (q.origin === 'schedule') return this.scheduleCeiling ? (q.scheduleId ? this.scheduleCeiling(q.scheduleId) : 'ask') : undefined;
    // The runner's own were often another thread's words (a held report, a
    // wake with a reply, a panel's answers), so they count as Ask.
    if (q.origin === 'runner') return 'ask';
    if (q.origin || !sentByAgent(q.text)) return undefined;
    const id8 = senderPrefix(q.text);
    const hits = id8 ? [...this.threads.values()].filter((t) => !t.rt.deleted && t.rec.id.startsWith(id8)) : [];
    return hits.length === 1 ? ceilingMode(this.authoritySaved(hits[0].rec.id).mode) : 'ask';
  },

  // Just before a turn's message goes to its CLI, after whatever the turn
  // waited for (a CLI closing, a worktree, a compaction): raised above its
  // ceiling meanwhile, it isn't sent, and the turn ends there with nothing
  // sent, as a command the runner answers itself does. True if so.
  heldAtDispatch(this: Runner, st: ThreadState, msg: Pick<QueuedSend, 'turnId' | 'text' | 'origin' | 'scheduleId' | 'ceiling' | 'helperRunId'>): boolean {
    const turn = st.rt.turn;
    const ceilings = [msg.ceiling, ...(turn?.ceilings ? [...turn.ceilings.values()] : []), ...(turn?.mergedCeilings ? [...turn.mergedCeilings.values()] : [])].filter((c) => c !== undefined);
    if (!turn || ceilings.every((c) => this.underCeiling(st, c))) return false;
    // Its row is in the transcript already: kept out of what a fresh
    // session is told the thread said (a handoff's history), and the rest.
    const seqs = [...(turn.inputs?.values() ?? [])];
    if (seqs.length) st.rec.withheldSeqs = [...new Set([...(st.rec.withheldSeqs ?? []), ...seqs])];
    this.withholdMessage(st, msg);
    turn.local = true;
    turn.messages = [];
    turn.precompact = undefined;
    this.completeTurn(st, { outcome: 'completed', durationMs: 0 });
    return true;
  },

  // The ceiling of its agent's snooze words, `said`, as they come back to
  // it (a topic wake, an email's, a check at the latest time, the note
  // about one): what it had as it wrote them, Ask if not kept for those
  // words. None for Mike's own Wake when (`by` not 'agent').
  snoozeCeiling(this: Runner, st: ThreadState, w: { said: string; by?: 'agent' } | undefined): PermissionMode | undefined {
    if (!w || w.by !== 'agent') return undefined;
    return st.rec.wakeCeiling?.said === w.said ? st.rec.wakeCeiling.ceiling : 'ask';
  },

  // Pending agent snoozes in words from before ceilings (22 Nov 2026):
  // bound at the thread's saved mode as this runner starts, as schedules
  // from before are (schedules.ts, "Ceilings").
  bindOldWakeCeilings(this: Runner): void {
    for (const st of this.threads.values()) {
      const w = st.rec.wakeWhen;
      if (!w || w.by !== 'agent' || st.rec.wakeCeiling?.said === w.said) continue;
      st.rec.wakeCeiling = { said: w.said, ceiling: ceilingMode(st.rec.permissionMode ? heldMode(st.rec) : 'ask') };
      this.markDirty(st);
    }
  },

  // Shown to Mike instead of its agent: a note saying what wasn't passed on
  // and where to read it, and the thread in Needs you (woken, if it was
  // hibernating). No turn: he reads it, and a message from him carries on.
  withhold(this: Runner, st: ThreadState, why: string, note: string): void {
    if (st.rec.snoozedUntil && !st.rec.archivedAt) {
      this.wake(st, { why });
      this.armSnoozeTimer();
    } else {
      st.rec.forceUnread = true;
      st.rec.updatedAt = this.isoNow();
      this.markDirty(st);
    }
    this.emit(st, { type: 'system.note', text: note });
    this.log.info('held back words from a thread with less access than this one has now', { threadId: st.rec.id, why });
  },

  // A schedule's run held by its ceiling (schedules.ts, "Ceilings"): the
  // thread it was for is shown to Mike with a note, as the schedule pauses.
  scheduleHeld(this: Runner, threadId: string, title: string, note: string): void {
    const st = this.threads.get(threadId);
    if (!st || st.rt.deleted) return;
    this.withhold(st, `the schedule "${title}" came due`, `The schedule "${title}" wasn't sent to this thread's agent. ${note}`);
  },

  // A message about to be handed to `st`'s agent whose ceiling it's above
  // now: held back, with a note saying what it was.
  withholdMessage(this: Runner, st: ThreadState, q: Pick<QueuedSend, 'text' | 'origin' | 'scheduleId' | 'seq' | 'helperRunId'> & { turnId?: string }): void {
    if (q.helperRunId) this.coordinators?.helperUpdateWithheld(st.rec.id, q.helperRunId);
    // The runner's network carry-on, held as it left the queue: the wait
    // carrying it ends (net-wait.ts, withheld). After the helper's run is
    // told why, so a result held for the wait doesn't end it first.
    if (q.turnId) this.netWait(st, { kind: 'withheld', turnId: q.turnId });
    // Queued again after its first showing never reached the agent: that
    // row is kept out of what an agent is told the thread said too.
    if (q.seq !== undefined) st.rec.withheldSeqs = [...new Set([...(st.rec.withheldSeqs ?? []), q.seq])];
    const first = q.text.slice(0, q.text.indexOf('\n') < 0 ? q.text.length : q.text.indexOf('\n')).trim().slice(0, 200);
    const what = q.origin === 'schedule' ? `A scheduled message (${first})` : first ? `A message (${first})` : 'A message';
    this.withhold(
      st,
      'a message came for it from a thread with less access',
      `${what} wasn't passed to this thread's agent: it was written by a thread with less access than this one has now (it was raised since). Read it where it came from, and send a message here to carry on.`,
    );
  },
};

export type CeilingPart = RunnerPart<typeof ceilingPart>;
