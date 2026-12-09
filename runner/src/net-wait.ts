// A thread waiting out a dropped connection to the API, as one state type
// with every move in `moveNetWait`. Before 7 Dec 2026 this was two loose
// record fields (`waitingForNetwork`, `netCarryOn`) written by hand at seven
// sites in runner.ts and runner/network.ts, and threads stopped dead when a
// site got it wrong: on 7 Dec (thread 96dea95b, plane wifi) a turn the
// Claude CLI opened by itself to read a killed shell came back "completed"
// in 5 ms with no tokens, never having reached the API, and ending it was
// taken as "the agent has carried on", so the wait went and nothing carried
// the thread on. A probe finding the API back while a turn was running
// ended the wait the same way, before that turn had said how it went.
//
// The record keeps the fields as they are on disk, on the wire to the apps
// and in older runners' hands: `netWaitOf` reads them as a NetWait and every
// write goes through `moveNetWaitRecord` (the only writer, which
// net-wait.test.ts holds the rest of runner/src to).
//
//   none ──lost──▶ waiting ──up (idle)──▶ none, carry-on sent ──carriedOn──▶ carrying
//                    │  ▲                                                       │
//                    │  └──────────────lost (the carry-on's turn)───────────────┘
//                    └──turnStarted / turnEnded (reached or stopped) / expired──▶ none
//
// Events and where they come from:
//   lost        a turn failed with errorKind network (Runner.onNetworkLost,
//               from afterTurn). The same outage if it was the carry-on's
//               turn or the thread was already waiting (a turn the CLI
//               opened by itself during the wait); else a new one, with a
//               note. `canWait` false (snoozed, archived, a message queued
//               or saved to go next): no wait, as what's next goes anyway.
//   turnStarted a message's turn (Runner.startTurn, or steered into a
//               running one, Runner.steer): Mike's, another
//               thread's or the runner's own. Any but the carry-on's ends
//               the wait: it goes now, and if the line is still down it
//               fails and a new wait starts.
//   turnEnded   a turn ended without losing the line (completeTurn, and
//               failTurn for a CLI that died or was stopped). One that
//               reached the API, that someone stopped (Mike, an archive,
//               a move), or that failed some other way (a limit, the login,
//               an error the API sent) ends the wait; one that never reached
//               it (a no-token "completed", a CLI aborting or killed on its
//               way out, a CLI that died) leaves it, so the probe still
//               carries the thread on.
//   up          a probe reached the API (Runner.endNetWait). Idle: carry on
//               (the `carryOn` effect; the caller sends it, then
//               `carriedOn`). A turn running: wait on, as that turn's end
//               says whether it got through. Moved on by itself (deleted,
//               a message waiting, snoozed or archived) or a coordinator's
//               helper whose run is over: the wait just ends.
//   carriedOn   the runner's carry-on was sent, as turnId.
//   withheld    a queued message was held back or dropped as it left the
//               queue (raised above its ceiling meanwhile, runner/ceiling.ts;
//               outside content on a Codex thread, runner/outside.ts; a
//               helper's run over): if it was the carry-on, no turn will run
//               for it, so the wait ends.
//   tick        a probe round: a wait older than NET_WAIT_MAX_MS ends with
//               a note.
//   reset       the runner carries the thread on some other way (a
//               coordinator's helper after a restart).
//
// A restart or handover carries the fields as they are: no event. The
// runner that loads them probes again (armNetTimer at start and on adopt).
import type { ThreadRecord } from './store.ts';
import { NET_CARRY_ON_MAX, NET_WAIT_MAX_MS } from './runner/carry-on.ts';

export type NetWait =
  | { kind: 'none' }
  | { kind: 'waiting'; since: string; tries: number }
  | { kind: 'carrying'; turnId: string; since: string; tries: number };

export type NetWaitEvent =
  | { kind: 'lost'; turnId: string; now: number; canWait: boolean }
  | { kind: 'turnStarted'; turnId: string }
  // outcome as the turn ended; reached: it reached the model (reachedApi);
  // stopped: someone asked it to stop (Mike, an archive, a move), not a
  // released CLI taking it down on its way out; crashed: the CLI died
  // without saying how the turn went; errorKind: a failure's kind.
  | { kind: 'turnEnded'; turnId: string; outcome: 'completed' | 'interrupted' | 'failed'; reached: boolean; stopped: boolean; crashed?: boolean; errorKind?: 'usageLimit' | 'auth' }
  | { kind: 'up'; now: number; busy: boolean; movedOn: boolean; helperDone: boolean }
  | { kind: 'carriedOn'; turnId: string; since: string; tries: number }
  | { kind: 'withheld'; turnId: string }
  | { kind: 'tick'; now: number }
  | { kind: 'reset' };

// What the runner does after a move: a note in the thread, and the carry-on
// to send (with the outage it counts against).
export type NetWaitEffect =
  | { kind: 'note'; note: 'lost' | 'gaveUp' }
  | { kind: 'carryOn'; since: string; tries: number };

export type NetWaitMove = { state: NetWait; effects: NetWaitEffect[] };

export const NET_LOST_NOTE = "Lost the connection to the API partway through that turn. This thread carries on by itself once it's back.";
export const NET_GAVE_UP_NOTE = "Still can't reach the API, so this thread has stopped trying by itself. Send a message to carry on.";

export const NET_WAIT_FIELDS = ['waitingForNetwork', 'netCarryOn'] as const;

const NONE: NetWait = { kind: 'none' };

function expired(since: string, now: number): boolean {
  return now - Date.parse(since) > NET_WAIT_MAX_MS;
}

export function moveNetWait(s: NetWait, e: NetWaitEvent): NetWaitMove {
  const stay: NetWaitMove = { state: s, effects: [] };
  switch (e.kind) {
    case 'lost': {
      const chain = s.kind === 'carrying' ? (s.turnId === e.turnId ? s : undefined) : s.kind === 'waiting' ? s : undefined;
      if (!e.canWait) return { state: NONE, effects: [] };
      if (!chain) return { state: { kind: 'waiting', since: new Date(e.now).toISOString(), tries: 0 }, effects: [{ kind: 'note', note: 'lost' }] };
      if (chain.tries >= NET_CARRY_ON_MAX || expired(chain.since, e.now)) return { state: NONE, effects: [{ kind: 'note', note: 'gaveUp' }] };
      return { state: { kind: 'waiting', since: chain.since, tries: chain.tries }, effects: [] };
    }
    case 'turnStarted':
      if (s.kind === 'waiting') return { state: NONE, effects: [] };
      if (s.kind === 'carrying' && s.turnId !== e.turnId) return { state: NONE, effects: [] };
      return stay;
    case 'turnEnded':
      if (s.kind === 'waiting') return endsWait(e) ? { state: NONE, effects: [] } : stay;
      if (s.kind === 'carrying' && s.turnId === e.turnId) return { state: NONE, effects: [] };
      return stay;
    case 'up':
      if (s.kind !== 'waiting') return stay;
      if (expired(s.since, e.now)) return { state: NONE, effects: [{ kind: 'note', note: 'gaveUp' }] };
      if (e.helperDone) return { state: NONE, effects: [] };
      if (e.busy) return stay;
      if (e.movedOn) return { state: NONE, effects: [] };
      return { state: NONE, effects: [{ kind: 'carryOn', since: s.since, tries: s.tries }] };
    case 'carriedOn':
      if (s.kind !== 'none') return stay;
      return { state: { kind: 'carrying', turnId: e.turnId, since: e.since, tries: e.tries }, effects: [] };
    case 'withheld':
      if (s.kind === 'carrying' && s.turnId === e.turnId) return { state: NONE, effects: [] };
      return stay;
    case 'tick':
      if (s.kind === 'waiting' && expired(s.since, e.now)) return { state: NONE, effects: [{ kind: 'note', note: 'gaveUp' }] };
      return stay;
    case 'reset':
      return { state: NONE, effects: [] };
  }
}

// Whether a turn that ended during a wait without losing the line ends it.
// Completed: only if it reached the model (the agent carried on) or someone
// stopped it. Interrupted: only if someone stopped it, not a CLI aborting
// its own turn as it closed. Failed: a limit or a refused login has its own
// handling, and the API answering with an error is an answer, so those end
// it; a CLI that died without a word leaves it, as before.
function endsWait(e: Extract<NetWaitEvent, { kind: 'turnEnded' }>): boolean {
  if (e.outcome === 'completed') return e.reached || e.stopped;
  if (e.outcome === 'interrupted') return e.stopped;
  return !e.crashed || e.errorKind !== undefined;
}

// The record's fields as a NetWait. Both set (never written by this module,
// but a record from before it could have them) reads as the wait.
export function netWaitOf(rec: Pick<ThreadRecord, 'waitingForNetwork' | 'netCarryOn'>): NetWait {
  const w = rec.waitingForNetwork;
  if (w) return { kind: 'waiting', since: w.since, tries: w.tries ?? 0 };
  const c = rec.netCarryOn;
  if (c) return { kind: 'carrying', turnId: c.turnId, since: c.since, tries: c.tries };
  return NONE;
}

function writeNetWait(rec: ThreadRecord, s: NetWait): void {
  delete rec.waitingForNetwork;
  delete rec.netCarryOn;
  if (s.kind === 'waiting') rec.waitingForNetwork = { since: s.since, tries: s.tries };
  else if (s.kind === 'carrying') rec.netCarryOn = { turnId: s.turnId, since: s.since, tries: s.tries };
}

// The only writer of the record's network-wait fields. `changed`: whether
// they changed, so the caller knows to save the record.
export function moveNetWaitRecord(rec: ThreadRecord, e: NetWaitEvent): NetWaitMove & { changed: boolean } {
  const was = netWaitOf(rec);
  const move = moveNetWait(was, e);
  const changed = JSON.stringify(was) !== JSON.stringify(move.state);
  if (changed) writeNetWait(rec, move.state);
  return { ...move, changed };
}

// Whether a turn reached the model: its usage counts some tokens. A CLI
// that says nothing of usage (some ACP agents) is taken at its word that
// it did, as before; only a reading of all zeroes says it never got there
// (the Claude CLI's 5 ms "completed" turn for a shell it couldn't report on).
export function reachedApi(r: { usage?: Record<string, unknown> }): boolean {
  const counts = Object.values(r.usage ?? {}).filter((v): v is number => typeof v === 'number');
  return counts.length === 0 || counts.some((n) => n > 0);
}
