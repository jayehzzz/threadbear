// An ACP turn's watch: what ends a turn whose agent goes quiet, as one state
// type with every move in `moveWatch`. Before 6 Dec 2026 this was nine loose
// things on AcpSession and its Turn (turn.stall and its async process look,
// turn.settleTimer, turn.quota.deadline, turn.executorDiagnosticTimer,
// turn.unsolicited, turn.dispatched, turn.interrupted, this.state) recomputed
// by syncTurnStallWatchdog and syncUnsolicitedSettle from some forty call
// sites, and three fixes in four days each patched one hole (95d5c05da, the
// watchdog; a9a5cfb12, an unsolicited wake racing a 600 s shell timeout and
// marked completed; 4732f3a27 and the three after it, a dead shell pausing it
// for 26 hours in thread 06566c70). Holes still open then: a wake with a
// shell open, and a turn with sub-agents running a tool that wasn't local,
// waited forever, and a Stop the agent never answered held the next message
// forever.
//
// AcpSession reads what the turn is waiting on (`Wait`, from its tools,
// cards and calls: `AcpSession.waitOf`) and hands it with every event to
// `TurnWatch.send`, the only caller of `moveWatch`; turn-watch.test.ts holds
// adapter.ts to that. The holder owns the one timer and the one process look:
// a state that waits on a timer gets a fresh one when it's entered, and
// leaving it (any move to another state object) clears it, so a timer or a
// look that answers late finds the state it was for gone and does nothing.
//
// The states (docs/lifecycles.md, "On the runner", draws them). `turn` says
// whose turn it is: `prompted` (a session/prompt we sent) or `unsolicited`
// (OpenCode opening one itself when a background shell or sub-agent ends).
//
//   idle        no turn.
//   preparing   prompted, before session/prompt goes (mode, model, effort
//               requests, each with its own RPC timeout).
//   paused      waiting on Mike: a card or form open (`you`), or one of
//               Threadbear's own tools running (`threadbear`, e.g.
//               show_options). No timer: Mike, or Stop, is the way out.
//   silent      the agent is quiet with a timer on it. By what's open:
//                 nothing   prompted: fail after 20 min (sub-agents' progress
//                           resets it). unsolicited: see settling.
//                 local     only read/edit/search tools: fail after 5 min.
//                 shell     foreground shells (and local tools): after 20 min,
//                           look for a process under the agent started since
//                           the shell opened.
//                 work      anything else open (an MCP tool, a fetch, a
//                           delegate, a sub-agent's shell or tool): after 2 h,
//                           the same look.
//   looking     that look is out. A process running: silent again for
//               another window. None: fail (work checks the network first).
//               Can't tell (Windows, ps failing, or no answer within a minute):
//               silent again, until the quiet adds up to the 2 h ceiling, then
//               fail (work checks the network first).
//   checking    a quiet turn (nothing open, or work with no process left) is
//               checking whether the connection dropped: offline or timed out
//               fails as a network loss so the runner carries on once back;
//               online fails as a plain stall. Real progress cancels it.
//   settling    unsolicited, nothing open: the wake ends as completed after
//               its settle window (5 s after an accepted end_turn and text,
//               15 s after one waiting for text, 30 s after text, 60 s else),
//               unless OpenCode's own record (opencode.db) says its loop still
//               runs: then another window, until the quiet adds up to 20 min,
//               then checking (which settles instead if OpenCode is idle by
//               then; a locked database counts as busy). A model can think past 60 s with nothing to
//               stream after a tool result (Gemini, 88 s), and a wake settled
//               under it ended with no reply, and on a draining runner its CLI
//               was let go mid-thought (thread 21cbe433, 11 Dec 2026).
//   quota       Antigravity said its quota ran out: fail after its grace
//               (idle or tools), none while a card is open.
//   diagnosing  an executor error banner streamed without its detail: fail
//               after 5 s unless the prompt answers first (Stop too waits it out).
//   stopping    prompted, Stop sent (session/cancel): the agent's answer ends
//               the turn; none within 8 s stops the process.
//
// Events (in every state but idle, where only prepare and wake move):
//
//   event     from                                   moves to
//   prepare   runTurn opens a prompted turn          preparing
//   wake      OpenCode opens a turn by itself        by what's open (fresh)
//   dispatch  session/prompt sent (or the nudge)     by what's open (fresh)
//   progress  a frame of the turn's, a sub-agent's,  by what's open (fresh: the
//             a card answered, a call of ours ended  window starts again)
//   changed   something opened or moved that isn't   by what's open, keeping the
//             progress (a card, a call of ours)      timer if it waits on the same
//                                                    (unsolicited: fresh, as before)
//   clockJump Mac woke from sleep                    silent(nothing, >= 1 min):
//                                                    2 min post-sleep grace;
//                                                    other silent: fresh; settling
//                                                    runs on (a long sleep cuts
//                                                    its quiet to the grace)
//   timer     the state's own timer                  fail, look, checkNet, settle,
//                                                    settling again (OpenCode busy),
//                                                    or (what's open moved meanwhile) fresh
//   looked    the look's answer                      see looking
//   checked   the network check's answer             idle (fail, network if !up; a
//                                                    wake OpenCode says idle: settle)
//   diagnose  executor banner without detail         diagnosing
//   stop      Stop                                   stopping (prompted; diagnosing
//                                                    stays); idle
//                                                    (unsolicited, ended by the
//                                                    adapter); quota: kill at once
//   end       the turn's result, the session's exit  idle
//
// preparing, paused and stopping ignore progress and changed (but quota
// and stop); quota keeps its timer while the deadline kind stays; diagnosing
// waits out its 5 s whatever comes, but stop and end.
//
// The silent windows count only time the Mac was awake: Node's timers run
// on through sleep, so a turn quiet when the lid shut was failed on a DarkWake
// half an hour later (THREADBEAR-3S, 6 Dec 2026). A silent timer that fires
// with sleep inside its window waits out the awake time still owed.
//
// What isn't here: the turn's words and end_turn (reply-phase.ts, and the
// Turn's endTurnAccepted, sawText and lastActivity, which only pick the settle
// window), the session's own state (starting, ready, turn, closing, closed),
// and background shells and sub-agents between turns (the runner's tasks).

import { sleepClock } from '../../awake-timer.ts';

export const ACP_LOCAL_TOOL_STALL_MS = 5 * 60_000;
export const ACP_TURN_SILENCE_MS = 20 * 60_000;
// The longest a turn waits on open work with no update and nothing to show
// it running (its look can't tell, or it isn't a shell's): 2 hours.
export const ACP_OPEN_WORK_SILENCE_MS = 2 * 60 * 60_000;
export const UNSOLICITED_TOOL_STALL_MS = 5 * 60_000;
// A Mac sleep jump at least this long likely killed an open API stream; give
// the quiet turn a short post-sleep grace window before stopping it as a
// network drop so it carries on automatically once back online.
export const ACP_SLEEP_JUMP_MS = 60_000;
export const ACP_SLEEP_GRACE_MS = 2 * 60_000;
// How long a network check on stall may take before counting as offline.
export const ACP_NET_CHECK_MS = 10_000;
// The executor can send its banner in one chunk and its HTTP error in the next.
export const EXECUTOR_DIAGNOSTIC_GRACE_MS = 5_000;
// How long a Stop waits for the agent to answer session/cancel: under the
// runner's own wait (runner.ts INTERRUPT_GRACE_MS, 10 s), so the agent goes
// while the stopped turn is still the runner's, before a next message can
// reach it and be failed in its place (Codex's review, 6 Dec 2026).
export const ACP_STOP_GRACE_MS = 8_000;
// How long a process look may take before it counts as one that can't tell.
export const ACP_LOOK_MS = 60_000;

type TurnKind = 'prompted' | 'unsolicited';

// What the turn is waiting on, read from the session (AcpSession.waitOf).
// since: when the open work's first frame came (less slack), for the look.
export type Wait =
  | { on: 'you' }
  | { on: 'threadbear' }
  | { on: 'nothing' }
  | { on: 'local'; label: string }
  | { on: 'shell'; label: string; since: number }
  | { on: 'work'; label: string; since: number };

type Quiet = Extract<Wait, { on: 'nothing' | 'local' | 'shell' | 'work' }>;
type Looked = Extract<Wait, { on: 'shell' | 'work' }>;

export type WatchFacts = {
  wait: Wait;
  // Antigravity's quota note on the turn, and its deadline's kind by what's
  // running (none while a main-session card is open).
  quota?: { deadline?: 'idle' | 'tools' };
  // An unsolicited turn's settle window, by what it has said.
  settleMs: number;
  // Whether the agent's own record says its turn still runs (OpenCode's
  // session row in opencode.db): read only for a settling timer
  // (TurnWatchDeps.busy). undefined: it can't tell, so the wake settles.
  busy?: boolean;
};

export type WatchTimings = {
  localTool: number;
  silence: number;
  openWork: number;
  unsolicitedLocal: number;
  quotaIdle: number;
  quotaTools: number;
  diagnosis: number;
  stop: number;
  look: number;
  wakeGrace: number;
  netCheck: number;
};

// quiet: silence already waited out across looks that couldn't tell.
export type Watch =
  | { kind: 'idle' }
  | { kind: 'preparing'; turn: 'prompted' }
  | { kind: 'paused'; turn: TurnKind; on: 'you' | 'threadbear' }
  | { kind: 'silent'; turn: TurnKind; wait: Quiet; ms: number; quiet: number; afterSleep?: true }
  | { kind: 'looking'; turn: TurnKind; wait: Looked; ms: number; quiet: number; lookMs: number }
  | { kind: 'checking'; turn: TurnKind; why: Extract<StallWhy, { kind: 'nothing' | 'work' }>; ms: number }
  | { kind: 'settling'; turn: 'unsolicited'; ms: number; quiet: number }
  | { kind: 'quota'; turn: TurnKind; deadline?: 'idle' | 'tools'; ms?: number }
  | { kind: 'diagnosing'; turn: TurnKind; ms: number }
  | { kind: 'stopping'; turn: 'prompted'; ms: number };

export type WatchEvent =
  | { kind: 'prepare' }
  | { kind: 'wake' }
  | { kind: 'dispatch' }
  // aside: from beside the turn's own frames (a sub-agent, a sub-agent's
  // card, the session's notes, the background task list): moves a prompted
  // turn only, as an unsolicited one settles on its own frames.
  | { kind: 'progress'; aside?: true }
  | { kind: 'changed'; aside?: true }
  | { kind: 'clockJump'; gapMs: number }
  | { kind: 'timer' }
  | { kind: 'looked'; running: boolean | undefined }
  | { kind: 'checked'; up: boolean }
  | { kind: 'diagnose' }
  | { kind: 'stop' }
  | { kind: 'end' };

// Why a turn is stopped, for its words (stallText).
export type StallWhy =
  | { kind: 'nothing'; ms: number; network?: true }
  | { kind: 'local'; label: string; ms: number }
  | { kind: 'shell'; label: string; ms: number; unseen?: true }
  | { kind: 'work'; label: string; ms: number; unseen?: true; network?: true }
  | { kind: 'quota' }
  | { kind: 'diagnosis' }
  | { kind: 'stop'; ms: number };

// What a move asks the session to do.
export type WatchOut =
  | { do: 'look'; since: number }
  | { do: 'checkNet' }
  | { do: 'fail'; why: StallWhy }
  | { do: 'settle' }
  | { do: 'kill' };

export type WatchMove = { state: Watch; out?: WatchOut; refused?: true };

// Whether a state waits on a timer, and how long.
export function timerOf(state: Watch): number | undefined {
  switch (state.kind) {
    case 'silent':
    case 'checking':
    case 'settling':
    case 'diagnosing':
    case 'stopping':
      return state.ms;
    case 'quota':
      return state.ms;
    case 'looking':
      return state.lookMs;
    default:
      return undefined;
  }
}

function turnOf(state: Watch): TurnKind | undefined {
  return state.kind === 'idle' ? undefined : state.turn;
}

function windowFor(turn: TurnKind, wait: Quiet, t: WatchTimings): number {
  switch (wait.on) {
    case 'local': return turn === 'unsolicited' ? t.unsolicitedLocal : t.localTool;
    case 'shell': return t.silence;
    case 'work': return t.openWork;
    case 'nothing': return t.silence;
  }
}

// Where a turn goes by what's open, with a fresh timer.
function fresh(turn: TurnKind, facts: WatchFacts, t: WatchTimings): Watch {
  if (facts.quota) {
    const deadline = facts.quota.deadline;
    return { kind: 'quota', turn, ...(deadline ? { deadline, ms: deadline === 'tools' ? t.quotaTools : t.quotaIdle } : {}) };
  }
  const wait = facts.wait;
  if (wait.on === 'you' || wait.on === 'threadbear') return { kind: 'paused', turn, on: wait.on };
  if (turn === 'unsolicited' && wait.on === 'nothing') return { kind: 'settling', turn, ms: facts.settleMs, quiet: 0 };
  return { kind: 'silent', turn, wait, ms: windowFor(turn, wait, t), quiet: 0 };
}

// The same wait as a state already on it: keep its timer.
function sameWait(state: Watch, facts: WatchFacts): boolean {
  if (facts.quota) return state.kind === 'quota' && state.deadline === facts.quota.deadline;
  const wait = facts.wait;
  if (state.kind === 'paused') return state.on === wait.on;
  if (state.kind === 'silent' || state.kind === 'looking') return state.wait.on === wait.on;
  if (state.kind === 'checking') return state.why.kind === wait.on;
  if (state.kind === 'settling') return wait.on === 'nothing';
  return false;
}

// Every move an ACP turn's watch makes. `facts` is what the session reads
// now; only events that look at it read it.
export function moveWatch(state: Watch, event: WatchEvent, facts: WatchFacts, t: WatchTimings): WatchMove {
  const turn = turnOf(state);
  const stay: WatchMove = { state };
  const refuse: WatchMove = { state, refused: true };
  switch (event.kind) {
    case 'prepare':
      return state.kind === 'idle' ? { state: { kind: 'preparing', turn: 'prompted' } } : refuse;
    case 'wake':
      return state.kind === 'idle' ? { state: fresh('unsolicited', facts, t) } : refuse;
    case 'end':
      return { state: { kind: 'idle' } };
    case 'stop':
      if (!turn) return stay;
      if (state.kind === 'quota') return { state: { kind: 'idle' }, out: { do: 'kill' } };
      if (turn === 'unsolicited') return { state: { kind: 'idle' } };
      if (state.kind === 'stopping' || state.kind === 'diagnosing') return stay;
      return { state: { kind: 'stopping', turn: 'prompted', ms: t.stop } };
    case 'diagnose':
      if (!turn || state.kind === 'diagnosing' || state.kind === 'stopping') return stay;
      return { state: { kind: 'diagnosing', turn, ms: t.diagnosis } };
    case 'dispatch':
      if (state.kind !== 'preparing' && !(turn === 'prompted' && state.kind !== 'stopping' && state.kind !== 'diagnosing')) return refuse;
      return { state: fresh('prompted', facts, t) };
    case 'progress':
    case 'changed': {
      if (!turn || state.kind === 'preparing' || state.kind === 'stopping' || state.kind === 'diagnosing') return stay;
      if (event.aside && turn === 'unsolicited') return stay;
      // A quota note comes or goes with an Antigravity frame.
      const keep = sameWait(state, facts) && (state.kind === 'quota' || (event.kind === 'changed' && turn === 'prompted'));
      if (keep) return stay;
      return { state: fresh(turn, facts, t) };
    }
    case 'clockJump': {
      if (state.kind === 'settling') {
        if (facts.quota || facts.wait.on !== 'nothing') return { state: fresh(state.turn, facts, t) };
        // The window runs on (its timer is plain, so it ran through the
        // sleep too), and a long sleep (a dropped stream) leaves only the
        // post-sleep grace of the quiet: a jump that restarted the window
        // let repeated sleeps hold a busy wake past the cap (the reviews).
        if (event.gapMs < ACP_SLEEP_JUMP_MS || state.quiet >= t.silence - t.wakeGrace) return stay;
        return { state: { kind: 'settling', turn: state.turn, ms: state.ms, quiet: t.silence - t.wakeGrace } };
      }
      if (state.kind !== 'silent') return stay;
      if (facts.quota || !sameWait(state, facts)) return { state: fresh(state.turn, facts, t) };
      const wait = facts.wait as Quiet;
      if (wait.on === 'nothing' && event.gapMs >= ACP_SLEEP_JUMP_MS) {
        return {
          state: {
            kind: 'silent',
            turn: state.turn,
            wait,
            ms: Math.min(windowFor(state.turn, wait, t), t.wakeGrace),
            quiet: state.quiet,
            afterSleep: true,
          },
        };
      }
      return { state: { kind: 'silent', turn: state.turn, wait, ms: windowFor(state.turn, wait, t), quiet: state.quiet } };
    }
    case 'timer':
      switch (state.kind) {
        case 'stopping':
          return { state: { kind: 'idle' }, out: { do: 'fail', why: { kind: 'stop', ms: state.ms } } };
        case 'diagnosing':
          return { state: { kind: 'idle' }, out: { do: 'fail', why: { kind: 'diagnosis' } } };
        case 'quota':
          return state.deadline ? { state: { kind: 'idle' }, out: { do: 'fail', why: { kind: 'quota' } } } : refuse;
        case 'settling': {
          if (facts.quota || facts.wait.on !== 'nothing') return { state: fresh(state.turn, facts, t) };
          if (facts.busy !== true) return { state: { kind: 'idle' }, out: { do: 'settle' } };
          // The agent says it's still on its turn: wait another window, up
          // to a prompted turn's silence, then check as one does.
          const quiet = state.quiet + state.ms;
          if (quiet >= t.silence) return { state: { kind: 'checking', turn: state.turn, why: { kind: 'nothing', ms: quiet }, ms: t.netCheck }, out: { do: 'checkNet' } };
          return { state: { kind: 'settling', turn: state.turn, ms: state.ms, quiet } };
        }
        case 'silent': {
          // What's open moved without an event saying so: start again on it.
          if (!sameWait(state, facts)) return { state: fresh(state.turn, facts, t) };
          const wait = facts.wait as Quiet;
          if (wait.on === 'shell' || wait.on === 'work') {
            return { state: { kind: 'looking', turn: state.turn, wait, ms: state.ms, quiet: state.quiet + state.ms, lookMs: t.look }, out: { do: 'look', since: wait.since } };
          }
          if (wait.on === 'local') return { state: { kind: 'idle' }, out: { do: 'fail', why: { kind: 'local', label: wait.label, ms: state.ms } } };
          if (state.afterSleep) return { state: { kind: 'idle' }, out: { do: 'fail', why: { kind: 'nothing', ms: state.ms, network: true } } };
          return { state: { kind: 'checking', turn: state.turn, why: { kind: 'nothing', ms: state.ms }, ms: t.netCheck }, out: { do: 'checkNet' } };
        }
        case 'looking':
          // A look with no answer (ps hung) is one that can't tell.
          return moveWatch(state, { kind: 'looked', running: undefined }, facts, t);
        case 'checking':
          // A network check that never answers counts as offline.
          return moveWatch(state, { kind: 'checked', up: false }, facts, t);
        default:
          return refuse;
      }
    case 'looked': {
      if (state.kind !== 'looking') return refuse;
      // Output came, or what's open moved, while it looked: that wins.
      if (!sameWait(state, facts)) return { state: fresh(state.turn, facts, t) };
      const wait = facts.wait as Looked;
      if (event.running === true) return { state: { kind: 'silent', turn: state.turn, wait, ms: windowFor(state.turn, wait, t), quiet: 0 } };
      if (event.running === undefined && state.quiet < t.openWork) {
        return { state: { kind: 'silent', turn: state.turn, wait, ms: Math.min(windowFor(state.turn, wait, t), t.openWork - state.quiet), quiet: state.quiet } };
      }
      if (wait.on === 'work') {
        const why = { kind: 'work' as const, label: wait.label, ms: event.running === undefined ? state.quiet : state.ms, ...(event.running === undefined ? { unseen: true as const } : {}) };
        return { state: { kind: 'checking', turn: state.turn, why, ms: t.netCheck }, out: { do: 'checkNet' } };
      }
      return {
        state: { kind: 'idle' },
        out: { do: 'fail', why: { kind: 'shell', label: wait.label, ms: event.running === undefined ? state.quiet : state.ms, ...(event.running === undefined ? { unseen: true as const } : {}) } },
      };
    }
    case 'checked': {
      if (state.kind !== 'checking') return refuse;
      // A busy wake's check: OpenCode may have finished meanwhile with no
      // frame to say so. Settle it rather than fail it (the reviews).
      if (state.turn === 'unsolicited' && facts.busy === false && !facts.quota && facts.wait.on === 'nothing') return { state: { kind: 'idle' }, out: { do: 'settle' } };
      return { state: { kind: 'idle' }, out: { do: 'fail', why: event.up ? state.why : { ...state.why, network: true } } };
    }
  }
}

function formatStallDuration(ms: number): string {
  if (ms >= 2 * 60 * 60_000 && ms % (60 * 60_000) === 0) return `${ms / (60 * 60_000)} hours`;
  if (ms >= 60_000) {
    const minutes = Math.round(ms / 60_000);
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

// What the thread shows for a stall stop (quota and diagnosis say their own).
export function stallText(name: string, why: Exclude<StallWhy, { kind: 'quota' | 'diagnosis' }>): string {
  const wait = formatStallDuration(why.ms);
  const net = (why.kind === 'nothing' || why.kind === 'work') && why.network === true;
  const end = net ? 'so the session was stopped.' : 'so the session was stopped. Send a message to continue.';
  switch (why.kind) {
    case 'nothing':
      return `${name} stopped responding (${wait} with no update), ${end}`;
    case 'local':
      return `${name} stopped responding while running ${why.label} (${wait} with no update), ${end}`;
    case 'shell':
    case 'work':
      return why.unseen
        ? `${name} stopped responding while running ${why.label} (${wait} with no update), ${end}`
        : `${name} stopped responding while running ${why.label} (${wait} with no update and no command running), ${end}`;
    case 'stop':
      return `${name} didn't stop when asked (${wait} with no answer), ${end}`;
  }
}

export type TurnWatchDeps = {
  read: () => WatchFacts;
  act: (out: WatchOut) => void;
  look: (since: number) => Promise<boolean | undefined>;
  // Whether the connection looks up (false when offline or disrupted since
  // the turn's last activity). Returning undefined means no checker is wired,
  // so the watch fails synchronously as a plain stall.
  checkNet?: (sinceMs: number) => Promise<boolean> | undefined;
  now?: () => number;
  timings: () => WatchTimings;
  // A move nothing makes, for the log.
  refused?: (state: Watch, event: WatchEvent) => void;
  // Whether the agent's own record says its turn still runs (WatchFacts.busy),
  // asked only when a settling timer fires or a wake's network check answers.
  busy?: () => boolean | undefined;
  // The time now and the time asleep so far (awake-timer.ts sleepClock).
  clock?: { now: () => number; slept: () => number };
};

// The holder: the state, its one timer and its one look. `read` is what the
// session reads now; `act` carries out what a move asks; `look` asks whether
// a process under the agent started since a time (undefined: can't tell).
export class TurnWatch {
  private current: Watch = { kind: 'idle' };
  private timer?: NodeJS.Timeout;
  private d: TurnWatchDeps;
  private lastActivityAt = 0;
  constructor(d: TurnWatchDeps) {
    this.d = d;
  }

  get state(): Watch {
    return this.current;
  }

  send(event: WatchEvent): void {
    if (this.current.kind === 'idle' && event.kind !== 'prepare' && event.kind !== 'wake' && event.kind !== 'end') return;
    const now = this.d.now ?? Date.now;
    if (event.kind === 'prepare' || event.kind === 'wake' || event.kind === 'dispatch' || (event.kind === 'progress' && !(event.aside && turnOf(this.current) === 'unsolicited'))) {
      this.lastActivityAt = now();
    }
    const read = this.d.read();
    const asks = (this.current.kind === 'settling' && event.kind === 'timer') || (this.current.kind === 'checking' && this.current.turn === 'unsolicited' && (event.kind === 'checked' || event.kind === 'timer'));
    const facts = asks && this.d.busy ? { ...read, busy: this.d.busy() } : read;
    const move = moveWatch(this.current, event, facts, this.d.timings());
    if (move.refused) this.d.refused?.(this.current, event);
    this.enter(move.state);
    if (!move.out) return;
    if (move.out.do === 'look') {
      const looking = move.state;
      void this.d.look(move.out.since).then((running) => {
        if (this.current === looking) this.send({ kind: 'looked', running });
      });
      return;
    }
    if (move.out.do === 'checkNet') {
      const checking = move.state;
      const probe = this.d.checkNet?.(this.lastActivityAt);
      if (!probe) {
        this.send({ kind: 'checked', up: true });
        return;
      }
      void probe.then((up) => {
        if (this.current === checking) this.send({ kind: 'checked', up });
      }, () => {
        if (this.current === checking) this.send({ kind: 'checked', up: false });
      });
      return;
    }
    this.d.act(move.out);
  }

  private enter(next: Watch): void {
    if (next === this.current) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.current = next;
    const ms = timerOf(next);
    if (ms !== undefined) this.arm(next, ms);
  }

  // The state's timer. A silence window counts only awake time; the short
  // ones (Stop's, which must stay inside the runner's own wait, the settle,
  // quota and diagnosis graces, the look's) stay plain.
  private arm(state: Watch, ms: number): void {
    if (state.kind !== 'silent') {
      this.timer = setTimeout(() => {
        if (this.current === state) this.send({ kind: 'timer' });
      }, ms);
      this.timer.unref();
      return;
    }
    const clock = this.d.clock ?? sleepClock();
    const at = clock.now();
    const slept = clock.slept();
    this.timer = setTimeout(() => {
      if (this.current !== state) return;
      const asleep = clock.slept() - slept;
      const owed = Math.min(asleep, ms - (clock.now() - at - asleep));
      if (owed > 0) this.arm(state, owed);
      else this.send({ kind: 'timer' });
    }, ms);
    this.timer.unref();
  }
}
