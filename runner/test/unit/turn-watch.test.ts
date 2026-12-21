import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACP_LOCAL_TOOL_STALL_MS, ACP_LOOK_MS, ACP_NET_CHECK_MS, ACP_OPEN_WORK_SILENCE_MS, ACP_SLEEP_GRACE_MS, ACP_SLEEP_JUMP_MS, ACP_STOP_GRACE_MS, ACP_TURN_SILENCE_MS, EXECUTOR_DIAGNOSTIC_GRACE_MS, UNSOLICITED_TOOL_STALL_MS,
  moveWatch, stallText, timerOf, TurnWatch, type Wait, type Watch, type WatchEvent, type WatchFacts, type WatchMove, type WatchOut, type WatchTimings,
} from '../../src/adapters/acp/turn-watch.ts';
import { SleepClock, SLEEP_TICK_MS } from '../../src/awake-timer.ts';

const T: WatchTimings = {
  localTool: ACP_LOCAL_TOOL_STALL_MS,
  silence: ACP_TURN_SILENCE_MS,
  openWork: ACP_OPEN_WORK_SILENCE_MS,
  unsolicitedLocal: UNSOLICITED_TOOL_STALL_MS,
  quotaIdle: 30_000,
  quotaTools: 30 * 60_000,
  diagnosis: EXECUTOR_DIAGNOSTIC_GRACE_MS,
  stop: ACP_STOP_GRACE_MS,
  look: ACP_LOOK_MS,
  wakeGrace: ACP_SLEEP_GRACE_MS,
  netCheck: ACP_NET_CHECK_MS,
};

const W = {
  you: { on: 'you' },
  threadbear: { on: 'threadbear' },
  nothing: { on: 'nothing' },
  local: { on: 'local', label: 'read' },
  shell: { on: 'shell', label: 'tb land', since: 1000 },
  work: { on: 'work', label: 'mcp__archive__read', since: 1000 },
} satisfies Record<string, Wait>;

const facts = (wait: Wait, more: Partial<WatchFacts> = {}): WatchFacts => ({ wait, settleMs: 60_000, ...more });

// One of each state, with what the session reads while it's in it.
const STATES: Record<string, { state: Watch; facts: WatchFacts }> = {
  idle: { state: { kind: 'idle' }, facts: facts(W.nothing) },
  preparing: { state: { kind: 'preparing', turn: 'prompted' }, facts: facts(W.nothing) },
  pausedYou: { state: { kind: 'paused', turn: 'prompted', on: 'you' }, facts: facts(W.you) },
  pausedThreadbear: { state: { kind: 'paused', turn: 'unsolicited', on: 'threadbear' }, facts: facts(W.threadbear) },
  silentNothing: { state: { kind: 'silent', turn: 'prompted', wait: W.nothing, ms: T.silence, quiet: 0 }, facts: facts(W.nothing) },
  silentLocal: { state: { kind: 'silent', turn: 'prompted', wait: W.local, ms: T.localTool, quiet: 0 }, facts: facts(W.local) },
  silentShell: { state: { kind: 'silent', turn: 'prompted', wait: W.shell, ms: T.silence, quiet: 0 }, facts: facts(W.shell) },
  silentWork: { state: { kind: 'silent', turn: 'prompted', wait: W.work, ms: T.openWork, quiet: 0 }, facts: facts(W.work) },
  wakeShell: { state: { kind: 'silent', turn: 'unsolicited', wait: W.shell, ms: T.silence, quiet: 0 }, facts: facts(W.shell) },
  lookingShell: { state: { kind: 'looking', turn: 'prompted', wait: W.shell, ms: T.silence, quiet: T.silence, lookMs: T.look }, facts: facts(W.shell) },
  checkingNothing: { state: { kind: 'checking', turn: 'prompted', why: { kind: 'nothing', ms: T.silence }, ms: T.netCheck }, facts: facts(W.nothing) },
  settling: { state: { kind: 'settling', turn: 'unsolicited', ms: 60_000, quiet: 0 }, facts: facts(W.nothing) },
  settlingBusy: { state: { kind: 'settling', turn: 'unsolicited', ms: 60_000, quiet: 0 }, facts: facts(W.nothing, { busy: true }) },
  settlingBusyLong: { state: { kind: 'settling', turn: 'unsolicited', ms: 60_000, quiet: ACP_TURN_SILENCE_MS - 60_000 }, facts: facts(W.nothing, { busy: true }) },
  quota: { state: { kind: 'quota', turn: 'prompted', deadline: 'idle', ms: T.quotaIdle }, facts: facts(W.nothing, { quota: { deadline: 'idle' } }) },
  quotaAsking: { state: { kind: 'quota', turn: 'prompted' }, facts: facts(W.you, { quota: {} }) },
  diagnosing: { state: { kind: 'diagnosing', turn: 'prompted', ms: T.diagnosis }, facts: facts(W.nothing) },
  stopping: { state: { kind: 'stopping', turn: 'prompted', ms: T.stop }, facts: facts(W.nothing) },
};

const EVENTS: Record<string, WatchEvent> = {
  prepare: { kind: 'prepare' },
  wake: { kind: 'wake' },
  dispatch: { kind: 'dispatch' },
  progress: { kind: 'progress' },
  aside: { kind: 'progress', aside: true },
  changed: { kind: 'changed' },
  clockJump: { kind: 'clockJump', gapMs: ACP_SLEEP_JUMP_MS },
  timer: { kind: 'timer' },
  running: { kind: 'looked', running: true },
  none: { kind: 'looked', running: false },
  unsure: { kind: 'looked', running: undefined },
  netUp: { kind: 'checked', up: true },
  netDown: { kind: 'checked', up: false },
  diagnose: { kind: 'diagnose' },
  stop: { kind: 'stop' },
  end: { kind: 'end' },
};

// What each event does in each state: `=` stays (the same state, its timer
// kept), `!` refused (stays, logged), else the kind moved to (a fresh one,
// with a fresh timer) and `+what` it asks for.
const TABLE: Record<string, Record<string, string>> = {
  idle: { prepare: 'preparing', wake: 'settling', dispatch: '!', progress: '=', aside: '=', changed: '=', clockJump: '=', timer: '!', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: '=', stop: '=', end: 'idle' },
  preparing: { prepare: '!', wake: '!', dispatch: 'silent', progress: '=', aside: '=', changed: '=', clockJump: '=', timer: '!', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  pausedYou: { prepare: '!', wake: '!', dispatch: 'paused', progress: 'paused', aside: 'paused', changed: '=', clockJump: '=', timer: '!', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  pausedThreadbear: { prepare: '!', wake: '!', dispatch: '!', progress: 'paused', aside: '=', changed: 'paused', clockJump: '=', timer: '!', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle', end: 'idle' },
  silentNothing: { prepare: '!', wake: '!', dispatch: 'silent', progress: 'silent', aside: 'silent', changed: '=', clockJump: 'silent', timer: 'checking+checkNet', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  silentLocal: { prepare: '!', wake: '!', dispatch: 'silent', progress: 'silent', aside: 'silent', changed: '=', clockJump: 'silent', timer: 'idle+fail:local', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  silentShell: { prepare: '!', wake: '!', dispatch: 'silent', progress: 'silent', aside: 'silent', changed: '=', clockJump: 'silent', timer: 'looking+look', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  silentWork: { prepare: '!', wake: '!', dispatch: 'silent', progress: 'silent', aside: 'silent', changed: '=', clockJump: 'silent', timer: 'looking+look', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  wakeShell: { prepare: '!', wake: '!', dispatch: '!', progress: 'silent', aside: '=', changed: 'silent', clockJump: 'silent', timer: 'looking+look', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle', end: 'idle' },
  lookingShell: { prepare: '!', wake: '!', dispatch: 'silent', progress: 'silent', aside: 'silent', changed: '=', clockJump: '=', timer: 'silent', running: 'silent', none: 'idle+fail:shell', unsure: 'silent', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  checkingNothing: { prepare: '!', wake: '!', dispatch: 'silent', progress: 'silent', aside: 'silent', changed: '=', clockJump: '=', timer: 'idle+fail:nothing', running: '!', none: '!', unsure: '!', netUp: 'idle+fail:nothing', netDown: 'idle+fail:nothing', diagnose: 'diagnosing', stop: 'stopping', end: 'idle' },
  settling: { prepare: '!', wake: '!', dispatch: '!', progress: 'settling', aside: '=', changed: 'settling', clockJump: 'settling', timer: 'idle+settle', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle', end: 'idle' },
  settlingBusy: { prepare: '!', wake: '!', dispatch: '!', progress: 'settling', aside: '=', changed: 'settling', clockJump: 'settling', timer: 'settling', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle', end: 'idle' },
  settlingBusyLong: { prepare: '!', wake: '!', dispatch: '!', progress: 'settling', aside: '=', changed: 'settling', clockJump: '=', timer: 'checking+checkNet', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle', end: 'idle' },
  quota: { prepare: '!', wake: '!', dispatch: 'quota', progress: '=', aside: '=', changed: '=', clockJump: '=', timer: 'idle+fail:quota', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle+kill', end: 'idle' },
  quotaAsking: { prepare: '!', wake: '!', dispatch: 'quota', progress: '=', aside: '=', changed: '=', clockJump: '=', timer: '!', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: 'diagnosing', stop: 'idle+kill', end: 'idle' },
  diagnosing: { prepare: '!', wake: '!', dispatch: '!', progress: '=', aside: '=', changed: '=', clockJump: '=', timer: 'idle+fail:diagnosis', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: '=', stop: '=', end: 'idle' },
  stopping: { prepare: '!', wake: '!', dispatch: '!', progress: '=', aside: '=', changed: '=', clockJump: '=', timer: 'idle+fail:stop', running: '!', none: '!', unsure: '!', netUp: '!', netDown: '!', diagnose: '=', stop: '=', end: 'idle' },
};

function said(before: Watch, move: WatchMove): string {
  if (move.refused) {
    assert.equal(move.state, before, 'a refused move changes nothing');
    return '!';
  }
  if (move.state === before) return '=';
  const out = move.out;
  const what = !out ? '' : out.do === 'fail' ? `+fail:${out.why.kind}` : `+${out.do}`;
  return `${move.state.kind}${what}`;
}

test('every event in every state moves as the table says', () => {
  assert.deepEqual(Object.keys(TABLE).sort(), Object.keys(STATES).sort(), 'a row for every state');
  for (const [name, { state, facts: f }] of Object.entries(STATES)) {
    assert.deepEqual(Object.keys(TABLE[name]!).sort(), Object.keys(EVENTS).sort(), `${name}: a cell for every event`);
    for (const [ev, event] of Object.entries(EVENTS)) {
      const move = moveWatch(state, event, f, T);
      assert.equal(said(state, move), TABLE[name]![ev], `${name} x ${ev}`);
    }
  }
});

test('a move away from a state on a timer is a fresh state, so its timer goes', () => {
  for (const { state, facts: f } of Object.values(STATES)) {
    for (const event of Object.values(EVENTS)) {
      const move = moveWatch(state, event, f, T);
      const asyncProbe = move.out?.do === 'look' || move.out?.do === 'checkNet';
      if (move.state !== state && !asyncProbe) assert.notEqual(move.state, state);
      if (move.out && !asyncProbe) assert.equal(move.state.kind, 'idle', 'a fail, settle or kill ends the watch');
    }
  }
});

// Every state has a way out: a timer, or it waits on Mike (a card, one of
// Threadbear's tools: Stop or an answer ends it). preparing's requests each
// have their own timeout.
test('no state waits forever: each has a timer or waits on Mike', () => {
  const ok = (s: Watch, f: WatchFacts) => timerOf(s) !== undefined || s.kind === 'idle' || s.kind === 'preparing' || s.kind === 'paused' ||
    (s.kind === 'quota' && f.wait.on === 'you');
  for (const [name, { state, facts: f }] of Object.entries(STATES)) assert.ok(ok(state, f), name);
  // A random walk over every event and every wait reaches only such states.
  const waits = [...Object.values(W)];
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const events = Object.values(EVENTS);
  for (let walk = 0; walk < 200; walk++) {
    let s: Watch = { kind: 'idle' };
    // What the state was entered on: what's open changes only with an
    // event that reads it again (a card answered is progress).
    let entered = facts(W.nothing);
    for (let step = 0; step < 60; step++) {
      const wait = waits[rnd(waits.length)]!;
      const f = facts(wait, rnd(8) === 0 ? { quota: wait.on === 'you' ? {} : { deadline: rnd(2) ? 'idle' : 'tools' } } : {});
      const next: Watch = moveWatch(s, events[rnd(events.length)]!, f, T).state;
      if (next !== s) entered = f;
      s = next;
      assert.ok(ok(s, entered), `walk ${walk} step ${step}: ${JSON.stringify(s)}`);
    }
  }
});

// ---- The incidents, as walks.

function walk(steps: [WatchEvent, WatchFacts][]): { state: Watch; outs: (WatchOut | undefined)[] } {
  let state: Watch = { kind: 'idle' };
  const outs: (WatchOut | undefined)[] = [];
  for (const [e, f] of steps) {
    const m = moveWatch(state, e, f, T);
    assert.ok(!m.refused, `${state.kind} x ${e.kind} refused`);
    state = m.state;
    outs.push(m.out);
  }
  return { state, outs };
}

test('7effa613 (2 Dec, 95d5c05da): a read left open after its permission reply failed stops after 5 minutes', () => {
  const r = walk([
    [EVENTS.prepare!, facts(W.nothing)],
    [EVENTS.dispatch!, facts(W.nothing)],
    [EVENTS.progress!, facts(W.local)],
  ]);
  assert.equal(timerOf(r.state), ACP_LOCAL_TOOL_STALL_MS);
  const m = moveWatch(r.state, EVENTS.timer!, facts(W.local), T);
  assert.deepEqual(m.out, { do: 'fail', why: { kind: 'local', label: 'read', ms: ACP_LOCAL_TOOL_STALL_MS } });
  assert.equal(stallText('OpenCode', m.out.why as never), 'OpenCode stopped responding while running read (5 minutes with no update), so the session was stopped. Send a message to continue.');
});

test('e4828320 (3 Dec, a9a5cfb12): a wake running a 600 s foreground shell is never settled as completed under it', () => {
  const r = walk([[EVENTS.wake!, facts(W.shell)]]);
  assert.equal(r.state.kind, 'silent');
  assert.ok(timerOf(r.state)! > 600_000, 'the window outlasts OpenCode\'s 600 s foreground timeout');
  // The shell moves to the background: nothing open, the wake settles.
  const moved = moveWatch(r.state, EVENTS.progress!, facts(W.nothing), T);
  assert.equal(moved.state.kind, 'settling');
  assert.deepEqual(moveWatch(moved.state, EVENTS.timer!, facts(W.nothing), T).out, { do: 'settle' });
  // And a settle timer that finds a shell open starts again on it.
  assert.equal(moveWatch(moved.state, EVENTS.timer!, facts(W.shell), T).state.kind, 'silent');
});

test('21cbe433 (11 Dec): a wake OpenCode still says is busy after its tool result is not settled under a model still thinking', () => {
  // The background clippy ends; OpenCode wakes, runs one quick read, then
  // its model thinks for over a minute with nothing to stream.
  const r = walk([[EVENTS.wake!, facts(W.shell)], [EVENTS.progress!, facts(W.nothing)]]);
  assert.equal(r.state.kind, 'settling');
  // The settle window passes with opencode.db saying the loop runs: wait on.
  const again = moveWatch(r.state, EVENTS.timer!, facts(W.nothing, { busy: true }), T);
  assert.equal(again.out, undefined, 'not settled while OpenCode is busy');
  assert.equal(again.state.kind, 'settling');
  assert.notEqual(again.state, r.state, 'a fresh window');
  // Its words come: the window starts again, and once OpenCode says idle it settles.
  const spoke = moveWatch(again.state, EVENTS.progress!, facts(W.nothing), T);
  assert.deepEqual(moveWatch(spoke.state, EVENTS.timer!, facts(W.nothing, { busy: false }), T).out, { do: 'settle' });
  // Can't tell (no row): settles as before.
  assert.deepEqual(moveWatch(r.state, EVENTS.timer!, facts(W.nothing), T).out, { do: 'settle' });
  // Busy with nothing at all for a prompted turn's 20 minutes: checked, then failed as a stall.
  let s: Watch = r.state;
  let out: WatchOut | undefined;
  for (let i = 0; i < 100 && !out; i++) ({ state: s, out } = moveWatch(s, EVENTS.timer!, facts(W.nothing, { busy: true }), T));
  assert.deepEqual(out, { do: 'checkNet' });
  assert.deepEqual(s, { kind: 'checking', turn: 'unsolicited', why: { kind: 'nothing', ms: ACP_TURN_SILENCE_MS }, ms: T.netCheck });
  assert.deepEqual(moveWatch(s, EVENTS.netUp!, facts(W.nothing, { busy: true }), T).out, { do: 'fail', why: { kind: 'nothing', ms: ACP_TURN_SILENCE_MS } });
  // OpenCode went idle during the check with no frame: settled, not failed.
  assert.deepEqual(moveWatch(s, EVENTS.netUp!, facts(W.nothing, { busy: false }), T).out, { do: 'settle' });
  // A sleep keeps the quiet so far, and a long one leaves only the post-sleep grace.
  const mid: Watch = { kind: 'settling', turn: 'unsolicited', ms: 60_000, quiet: 5 * 60_000 };
  assert.equal(moveWatch(mid, { kind: 'clockJump', gapMs: 1000 }, facts(W.nothing), T).state, mid, 'a short jump keeps the window running');
  const slept = moveWatch(mid, EVENTS.clockJump!, facts(W.nothing), T).state;
  assert.deepEqual(slept, { ...mid, quiet: ACP_TURN_SILENCE_MS - ACP_SLEEP_GRACE_MS });
  assert.equal(moveWatch(slept, EVENTS.clockJump!, facts(W.nothing), T).state, slept, 'another sleep restarts nothing');
  // A check whose answer never comes also re-reads the row before failing.
  assert.deepEqual(moveWatch(s, EVENTS.timer!, facts(W.nothing, { busy: false }), T).out, { do: 'settle' });
});

test('TurnWatch asks whether the agent is busy only when a settle timer fires', async () => {
  let asked = 0;
  let busy: boolean | undefined = true;
  const acts: WatchOut[] = [];
  const w = new TurnWatch({
    read: () => facts(W.nothing, { settleMs: 5 }),
    act: (o) => acts.push(o),
    look: async () => undefined,
    timings: () => T,
    busy: () => (asked++, busy),
  });
  w.send({ kind: 'wake' });
  w.send({ kind: 'progress' });
  assert.equal(asked, 0);
  const until = async (cond: () => boolean) => {
    for (const end = Date.now() + 4000; !cond(); await new Promise((r) => setImmediate(r))) assert.ok(Date.now() < end, 'timed out');
  };
  // Two settle windows pass with it busy: still settling, nothing done.
  await until(() => asked >= 2);
  assert.equal(w.state.kind, 'settling');
  assert.deepEqual(acts, []);
  busy = false;
  await until(() => acts.length > 0);
  assert.deepEqual(acts, [{ do: 'settle' }]);
  assert.equal(w.state.kind, 'idle');
});

test('06566c70 (4 Dec, 4732f3a27): a shell with nothing running behind it stops after 20 minutes and a look', () => {
  let s = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(W.shell)]]).state;
  const look = moveWatch(s, EVENTS.timer!, facts(W.shell), T);
  assert.deepEqual(look.out, { do: 'look', since: 1000 });
  s = look.state;
  const m = moveWatch(s, EVENTS.none!, facts(W.shell), T);
  assert.deepEqual(m.out, { do: 'fail', why: { kind: 'shell', label: 'tb land', ms: ACP_TURN_SILENCE_MS } });
  assert.match(stallText('OpenCode', m.out.why as never), /running tb land \(20 minutes with no update and no command running\)/);
  // Output during the look wins.
  assert.equal(moveWatch(s, EVENTS.none!, facts(W.nothing), T).state.kind, 'silent');
});

test('hole (a): a wake with a dead shell, or other work open, no longer waits forever', () => {
  const shell = walk([[EVENTS.wake!, facts(W.shell)], [EVENTS.timer!, facts(W.shell)], [EVENTS.none!, facts(W.shell)]]);
  assert.equal(shell.outs.at(-1)?.do, 'fail');
  const work = walk([[EVENTS.wake!, facts(W.work)]]);
  assert.equal(timerOf(work.state), ACP_OPEN_WORK_SILENCE_MS);
  const done = walk([[EVENTS.wake!, facts(W.work)], [EVENTS.timer!, facts(W.work)], [EVENTS.none!, facts(W.work)], [EVENTS.netUp!, facts(W.work)]]);
  assert.deepEqual(done.outs.at(-1), { do: 'fail', why: { kind: 'work', label: 'mcp__archive__read', ms: ACP_OPEN_WORK_SILENCE_MS } });
  const netDown = walk([[EVENTS.wake!, facts(W.work)], [EVENTS.timer!, facts(W.work)], [EVENTS.none!, facts(W.work)], [EVENTS.netDown!, facts(W.work)]]);
  assert.deepEqual(netDown.outs.at(-1), { do: 'fail', why: { kind: 'work', label: 'mcp__archive__read', ms: ACP_OPEN_WORK_SILENCE_MS, network: true } });
});

test('hole (b): a turn whose sub-agent runs a shell or other work looks, then stops when nothing runs', () => {
  // waitOf reads a sub-agent's shell as a shell and its MCP tool as open work.
  for (const wait of [W.shell, W.work]) {
    const r = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(wait)], [EVENTS.aside!, facts(wait)]]);
    assert.equal(r.state.kind, 'silent', 'sub-agent progress starts the window again');
    const looked = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(wait)], [EVENTS.timer!, facts(wait)], [EVENTS.running!, facts(wait)]]);
    assert.equal(looked.state.kind, 'silent', 'a command running keeps it going');
    const steps: [WatchEvent, WatchFacts][] = [[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(wait)], [EVENTS.timer!, facts(wait)], [EVENTS.none!, facts(wait)]];
    if (wait.on === 'work') steps.push([EVENTS.netUp!, facts(wait)]);
    const dead = walk(steps);
    assert.equal(dead.outs.at(-1)?.do, 'fail');
  }
});

test('travel sleep and offline stalls: clockJump gives a 2-min grace then fails as network; offline check marks network; progress cancels check', async (t) => {
  // Mac sleep (>= 1 min) while waiting on the model: short grace window, then network fail.
  const slept = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(W.nothing)], [EVENTS.clockJump!, facts(W.nothing)]]);
  assert.equal(slept.state.kind, 'silent');
  assert.equal(timerOf(slept.state), ACP_SLEEP_GRACE_MS);
  const failed = moveWatch(slept.state, EVENTS.timer!, facts(W.nothing), T);
  assert.deepEqual(failed.out, { do: 'fail', why: { kind: 'nothing', ms: ACP_SLEEP_GRACE_MS, network: true } });
  assert.equal(stallText('OpenCode', (failed.out as Extract<WatchOut, { do: 'fail' }>).why as never), 'OpenCode stopped responding (2 minutes with no update), so the session was stopped.');
  // A local tool doesn't get marked as network on sleep; it gets a fresh window.
  const localSlept = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(W.local)], [EVENTS.clockJump!, facts(W.local)]]);
  assert.equal(timerOf(localSlept.state), ACP_LOCAL_TOOL_STALL_MS);

  // TurnWatch holder: checkNet runs on silence timeout, and progress cancels it cleanly.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const acts: WatchOut[] = [];
  let answer!: (up: boolean) => void;
  const seenSince: number[] = [];
  let now = 1000;
  const w = new TurnWatch({
    read: () => facts(W.nothing),
    act: (o) => acts.push(o),
    look: async () => undefined,
    checkNet: (since) => {
      seenSince.push(since);
      return new Promise((r) => (answer = r));
    },
    now: () => now,
    timings: () => T,
  });
  w.send({ kind: 'prepare' });
  w.send({ kind: 'dispatch' });
  now = 5000;
  w.send({ kind: 'progress' });
  t.mock.timers.tick(ACP_TURN_SILENCE_MS);
  assert.equal(w.state.kind, 'checking');
  assert.deepEqual(seenSince, [5000]);
  // Progress arrives while checking: cancels the fail and drops the late answer.
  w.send({ kind: 'progress' });
  answer(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(acts, []);
  // Next silence timeout with offline answer fails with network: true.
  t.mock.timers.tick(ACP_TURN_SILENCE_MS);
  assert.equal(w.state.kind, 'checking');
  answer(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(acts, [{ do: 'fail', why: { kind: 'nothing', ms: ACP_TURN_SILENCE_MS, network: true } }]);
});

test('a look that can\'t tell waits window after window, up to the 2 hour ceiling', () => {
  let s = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(W.shell)]]).state;
  let looks = 0;
  for (;;) {
    const t = moveWatch(s, EVENTS.timer!, facts(W.shell), T);
    assert.equal(t.out?.do, 'look');
    looks++;
    const m = moveWatch(t.state, EVENTS.unsure!, facts(W.shell), T);
    if (m.out) {
      assert.deepEqual(m.out, { do: 'fail', why: { kind: 'shell', label: 'tb land', ms: ACP_OPEN_WORK_SILENCE_MS, unseen: true } });
      assert.match(stallText('OpenCode', m.out.why as never), /\(2 hours with no update\)/);
      break;
    }
    s = m.state;
  }
  assert.equal(looks, ACP_OPEN_WORK_SILENCE_MS / ACP_TURN_SILENCE_MS);
});

test('a Stop the agent never answers stops the session after 8 seconds, inside the runner\'s 10', () => {
  const runner = fs.readFileSync(path.resolve(import.meta.dirname, '../../src/runner.ts'), 'utf8');
  const grace = Number(/const INTERRUPT_GRACE_MS = ([\d_]+);/.exec(runner)![1]!.replace(/_/g, ''));
  assert.ok(ACP_STOP_GRACE_MS < grace, 'the agent goes while the stopped turn is still the runner\'s');
  const r = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(W.shell)], [EVENTS.stop!, facts(W.shell)]]);
  assert.equal(r.state.kind, 'stopping');
  assert.equal(timerOf(r.state), ACP_STOP_GRACE_MS);
  const m = moveWatch(r.state, EVENTS.timer!, facts(W.shell), T);
  assert.equal(m.out?.do, 'fail');
  assert.match(stallText('OpenCode', (m.out as Extract<WatchOut, { do: 'fail' }>).why as never), /didn't stop when asked \(8 seconds with no answer\)/);
});

// ---- The holder: one timer, the current state's.

test('a look that never answers counts as one that can\'t tell', () => {
  const look = walk([[EVENTS.prepare!, facts(W.nothing)], [EVENTS.dispatch!, facts(W.shell)], [EVENTS.timer!, facts(W.shell)]]).state;
  assert.equal(timerOf(look), ACP_LOOK_MS);
  const m = moveWatch(look, EVENTS.timer!, facts(W.shell), T);
  assert.deepEqual(m.state, moveWatch(look, EVENTS.unsure!, facts(W.shell), T).state);
});

test('TurnWatch keeps one timer, the state\'s, and drops a late look', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let f = facts(W.nothing);
  const acts: WatchOut[] = [];
  let answer!: (r: boolean | undefined) => void;
  const w = new TurnWatch({ read: () => f, act: (o) => acts.push(o), look: () => new Promise((r) => (answer = r)), timings: () => T });
  w.send({ kind: 'prepare' });
  w.send({ kind: 'dispatch' });
  f = facts(W.you);
  w.send({ kind: 'changed' });
  t.mock.timers.tick(ACP_TURN_SILENCE_MS * 10);
  assert.deepEqual(acts, [], 'leaving silent cleared its timer');
  f = facts(W.shell);
  w.send({ kind: 'progress' });
  t.mock.timers.tick(ACP_TURN_SILENCE_MS);
  assert.equal(w.state.kind, 'looking');
  w.send({ kind: 'progress' });
  answer(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(acts, [], 'a look answering after the state moved on does nothing');
  t.mock.timers.tick(ACP_TURN_SILENCE_MS);
  answer(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(acts.length, 1);
  assert.equal((acts[0] as WatchOut).do, 'fail');
  assert.equal(w.state.kind, 'idle');
});

// THREADBEAR-3S (6 Dec 2026): Node's timers count the time a Mac spends
// asleep, so a turn quiet before the lid shut was failed for "20 minutes with
// no update" on a DarkWake half an hour later, with under a minute awake.
test('TurnWatch counts only the time the Mac was awake', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  let up = 0;
  const clock = new SleepClock({ now: () => now, up: () => up });
  // Awake, the clock ticks each second; asleep, nothing runs and the CPUs stop.
  const pass = (ms: number, asleep = false) => {
    if (asleep) {
      now += ms;
      t.mock.timers.tick(ms);
      return;
    }
    for (let left = ms; left > 0; left -= SLEEP_TICK_MS) {
      const step = Math.min(left, SLEEP_TICK_MS);
      now += step;
      up += step;
      clock.tick();
      t.mock.timers.tick(step);
    }
  };
  const acts: WatchOut[] = [];
  const w = new TurnWatch({ read: () => facts(W.nothing), act: (o) => acts.push(o), look: async () => undefined, timings: () => T, clock });
  w.send({ kind: 'prepare' });
  w.send({ kind: 'dispatch' });
  pass(60_000);
  pass(30 * 60_000, true);
  assert.deepEqual(acts, [], 'half an hour asleep is no time with no update');
  assert.equal(w.state.kind, 'silent');
  pass(ACP_TURN_SILENCE_MS - 60_000 - SLEEP_TICK_MS);
  assert.deepEqual(acts, []);
  pass(SLEEP_TICK_MS);
  assert.equal(acts.length, 1, 'the twentieth awake minute ends it');
});

test('a stalled process, not asleep, still fails a quiet turn on time', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  // The CPUs run on through the stall.
  const clock = new SleepClock({ now: () => now, up: () => now });
  const acts: WatchOut[] = [];
  const w = new TurnWatch({ read: () => facts(W.nothing), act: (o) => acts.push(o), look: async () => undefined, timings: () => T, clock });
  w.send({ kind: 'prepare' });
  w.send({ kind: 'dispatch' });
  now += 30 * 60_000;
  t.mock.timers.tick(30 * 60_000);
  assert.deepEqual(acts, [{ do: 'fail', why: { kind: 'nothing', ms: ACP_TURN_SILENCE_MS } }]);
});

test('a Stop\'s grace stays a plain timer through sleep, inside the runner\'s own wait', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const acts: WatchOut[] = [];
  const w = new TurnWatch({ read: () => facts(W.nothing), act: (o) => acts.push(o), look: async () => undefined, timings: () => T, clock: new SleepClock({ now: () => now, up: () => 0 }) });
  w.send({ kind: 'prepare' });
  w.send({ kind: 'dispatch' });
  w.send({ kind: 'stop' });
  now += 60 * 60_000;
  t.mock.timers.tick(ACP_STOP_GRACE_MS);
  assert.equal(acts[0]?.do, 'fail');
});

// ---- The guard: the adapter moves the watch only through TurnWatch.send.
test('only turn-watch.ts moves an ACP turn\'s watch, and only its moves end a quiet turn', () => {
  const dir = path.resolve(import.meta.dirname, '../../src/adapters/acp');
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const found: string[] = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts') && n !== 'turn-watch.ts')) {
    const lines = strip(fs.readFileSync(path.join(dir, name), 'utf8')).split('\n');
    let method = '';
    lines.forEach((line, i) => {
      const m = /^ {2}(?:private |async |static |get )*(\w+)\s*[(<]/.exec(line);
      if (m) method = m[1]!;
      const at = `${name}:${i + 1} (${method})`;
      if (/\bmoveWatch\b/.test(line)) found.push(`${at}: calls moveWatch`);
      // The old hand-kept fields and syncs.
      if (/\.(stall|settleTimer|executorDiagnosticTimer)\b|quota\??\.deadline|sync(TurnStallWatchdog|UnsolicitedSettle|QuotaDeadline)|stallWatchdogMode/.test(line)) found.push(`${at}: ${line.trim()}`);
      // A stall or quota stop, or a wake settled as completed, only as a watch move asks.
      if (/failFatal\([^;]*'(stall|quota)'/.test(line) && method !== 'watched') found.push(`${at}: ${line.trim()}`);
      if (/finishUnsolicitedTurn\([^;]*'completed'/.test(line) && !['watched', 'send'].includes(method)) found.push(`${at}: ${line.trim()}`);
      // No timer of a turn's own outside the watch (not even an alias).
      if (/\bset(Timeout|Interval|Immediate)\b/.test(line) && name === 'adapter.ts' && !['shortLived', 'ensureBackgroundPoll'].includes(method)) found.push(`${at}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, [], 'An ACP turn\'s watch (what ends a quiet turn) moves only through TurnWatch.send in src/adapters/acp/turn-watch.ts. ' +
    'Send it an event (add one to WatchEvent and moveWatch if none fits), rather than keeping a timer or a flag beside it.');
});
