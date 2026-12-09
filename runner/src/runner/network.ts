// Waiting out a dropped connection to the API: probing until it is back, then carrying the turn on. The wait's moves are net-wait.ts's.
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { ThreadState } from '../runner.ts';
import { runningSession } from '../cli-session.ts';
import { CARRY_ON_NETWORK, NET_PROBE_FIRST_MS, NET_PROBE_MAX_MS } from './carry-on.ts';
import { moveNetWaitRecord, NET_GAVE_UP_NOTE, NET_LOST_NOTE, type NetWaitEvent, type NetWaitMove } from '../net-wait.ts';

function probeModel(st: ThreadState): string | undefined {
  return st.rec.model ?? st.rec.modelInUse;
}

function probeKey(st: ThreadState): string {
  const model = probeModel(st);
  const vendor = st.rec.provider === 'opencode' && model ? model.split('/')[0]?.toLowerCase() : undefined;
  return vendor ? `${st.rec.provider}:${vendor}` : st.rec.provider;
}

export const networkPart = {
  // Remember that the network dropped or the Mac slept, so an ACP silence
  // stall that follows it can still recognise the cause even if connectivity
  // came back before the watchdog fired.
  noteNetworkDisruption(this: Runner): void {
    this.lastNetworkDisruptionAt = this.clock.now();
  },

  hadNetworkDisruptionSince(this: Runner, sinceMs: number): boolean {
    this.checkClockJump?.();
    return this.lastNetworkDisruptionAt !== undefined && this.lastNetworkDisruptionAt >= sinceMs;
  },

  // The Mac woke from sleep (ClockJumpWatch): tell active sessions so their
  // silence watches don't treat sleep as a local hang, and reset the probe
  // backoff for any threads waiting for the connection.
  onClockJump(this: Runner, gapMs: number): void {
    this.noteNetworkDisruption();
    for (const st of this.threads.values()) runningSession(st.rt)?.onClockJump?.(gapMs);
    if ([...this.threads.values()].some((st) => st.rec.waitingForNetwork)) this.armNetTimer(true);
  },

  // Every move of a thread's network wait (net-wait.ts): saves the record,
  // says the wait's notes, and keeps the probe timer running while any
  // thread waits. The carry-on, when the move asks for one, is the
  // caller's (endNetWait).
  netWait(this: Runner, st: ThreadState, e: NetWaitEvent): NetWaitMove {
    const was = st.rec.waitingForNetwork ? 'waiting' : 'other';
    if (e.kind === 'turnStarted') st.rt.netStartedTurn = e.turnId;
    const move = moveNetWaitRecord(st.rec, e);
    for (const fx of move.effects) {
      if (fx.kind === 'note') this.emit(st, { type: 'system.note', text: fx.note === 'lost' ? NET_LOST_NOTE : NET_GAVE_UP_NOTE });
    }
    if (move.changed) this.markDirty(st);
    // A new outage: the next probe comes in 5 s. One going on keeps the
    // probe already due. A turn that
    // ended still waiting keeps the probe already due, so CLI wakes coming
    // often can't keep putting every thread's probe off.
    if (move.state.kind === 'waiting' && e.kind === 'lost') this.armNetTimer(was !== 'waiting');
    else if (move.state.kind === 'waiting' && e.kind === 'turnEnded') this.armNetTimer();
    // Over without a carry-on: a helper's result held for the wait goes to
    // its coordinator now (settleHelperPending waits while a wait is on).
    // Or the carry-on held back as it left the queue (withheld).
    if (((was === 'waiting' && !move.effects.some((fx) => fx.kind === 'carryOn')) || (e.kind === 'withheld' && move.changed)) && move.state.kind === 'none' && !st.rt.turn) this.settleHelperPending(st);
    return move;
  },

  // A turn failed because the API couldn't be reached (errorKind network,
  // after the CLI's own retries): the thread waits, with a note, and
  // carries on by itself once a probe reaches the API again (3 Nov 2026:
  // Mike's internet went for five minutes and six threads stopped dead
  // until he told each one to continue). A carry-on that can't get
  // through either waits again, up to NET_CARRY_ON_MAX times or
  // NET_WAIT_MAX_MS from the first failure; then it's left to him. Only
  // the network: limits, the login and real errors never retry by
  // themselves. A message already queued goes next instead.
  onNetworkLost(this: Runner, st: ThreadState, turnId: string): void {
    const { rec } = st;
    const canWait = this.bucket(rec) === 'inbox' && !rec.queue.length && !rec.interruptedMessages?.length;
    this.netWait(st, { kind: 'lost', turnId, now: this.clock.now(), canWait });
  },

  // One timer for every thread waiting for the network. `restart` starts
  // the backoff again (a new wait, a restart); otherwise a pending probe
  // is left be. A draining runner's waits are the next runner's.
  armNetTimer(this: Runner, restart = false): void {
    if (this.stopping || this.draining) return;
    const waiting = [...this.threads.values()].some((st) => st.rec.waitingForNetwork);
    if (!waiting) {
      this.netTimer?.cancel();
      this.netTimer = undefined;
      this.netProbes = 0;
      return;
    }
    if (restart) this.netProbes = 0;
    else if (this.netTimer) return;
    this.netTimer?.cancel();
    const delay = Math.min(NET_PROBE_MAX_MS, NET_PROBE_FIRST_MS * 2 ** this.netProbes);
    this.netTimer = this.clock.setTimeout(() => {
      this.netTimer = undefined;
      void this.probeNetwork();
    }, delay);
  },

  // Tries each waiting provider's API once; the threads whose API answers
  // carry on, the rest wait for the next probe.
  async probeNetwork(this: Runner): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      const now = this.clock.now();
      const waiting: ThreadState[] = [];
      for (const st of this.threads.values()) {
        if (!st.rec.waitingForNetwork || st.rt.deleted) continue;
        if (this.netWait(st, { kind: 'tick', now }).state.kind !== 'waiting') continue;
        waiting.push(st);
      }
      const targets = new Map<string, { provider: ThreadState['rec']['provider']; model?: string }>();
      for (const st of waiting) {
        const key = probeKey(st);
        if (!targets.has(key)) targets.set(key, { provider: st.rec.provider, model: probeModel(st) });
      }
      const up = new Map<string, boolean>();
      for (const [key, { provider, model }] of targets) {
        up.set(key, await this.reachable(provider, model).catch(() => false));
      }
      if (this.stopping || this.draining) return;
      for (const st of waiting) if (st.rec.waitingForNetwork && up.get(probeKey(st))) this.endNetWait(st);
      this.netProbes++;
    } catch (e) {
      this.log.error('could not check the network', { error: String(e) });
    } finally {
      this.probing = false;
    }
    this.armNetTimer();
  },

  // The API answers again: carry on, unless the thread's moved on by
  // itself meanwhile (a message waiting, archived or snoozed). A turn
  // running (one the CLI opened by itself, still retrying) keeps the wait:
  // its end says whether it got through (net-wait.ts, turnEnded).
  endNetWait(this: Runner, st: ThreadState): void {
    const { rec, rt } = st;
    if (!rec.waitingForNetwork || rt.deleted) return;
    if (this.refusing) return; // a restart is coming; the next runner carries on
    const move = this.netWait(st, {
      kind: 'up',
      now: this.clock.now(),
      // An edit rewinding the session sends its own message once it's done.
      busy: Boolean(rt.turn || rt.editing),
      movedOn: Boolean(rt.deleted || rec.queue.length || rec.interruptedMessages?.length || this.bucket(rec) !== 'inbox'),
      // A coordinator's helper carries on only for a run its coordinator still
      // has going: after a pause or restart the coordinator reconciles it.
      helperDone: Boolean(rec.coordinatorHelperFor && !this.coordinators?.helperRunActive(rec.id)),
    });
    const carry = move.effects.find((fx) => fx.kind === 'carryOn');
    if (!carry) return;
    try {
      const turnId = this.sendTo(st, CARRY_ON_NETWORK, [], { origin: 'runner', queue: true, wakeReason: 'The connection came back', ...this.carryOnCeiling(st) });
      // Held back instead (raised above its ceiling since, or outside
      // content holding the thread): no turn runs to end a wait carrying
      // it, which would keep a coordinator's reports to it waiting, so the
      // wait just ends, and a helper's result held for it goes on.
      if (rt.turn?.turnId !== turnId && !rt.turn?.messages.includes(turnId) && !rec.queue.some((q) => q.turnId === turnId)) {
        this.log.info('the carry-on after the network came back was held back', { threadId: rec.id });
        if (!rt.turn) this.settleHelperPending(st);
        return;
      }
      this.netWait(st, { kind: 'carriedOn', turnId, since: carry.since, tries: carry.tries + 1 });
      this.log.info('carried on after the network came back', { threadId: rec.id, tries: carry.tries + 1 });
    } catch (e) {
      this.log.error('could not carry on after the network came back', { threadId: rec.id, error: String(e) });
      // Nothing else would end its run.
      if (rec.coordinatorHelperFor) this.coordinators?.onHelperTurn(rec.id, 'failed', `Couldn't carry on after the network came back: ${String(e)}`);
    }
  },
};

export type NetworkPart = RunnerPart<typeof networkPart>;
