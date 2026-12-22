/*
 * This oracle owns the promise of moving a thread between runners
 * (`src/moves.ts`: `Moves`, as both runners run it against the backend's own
 * move functions, and `MovePreviews` on the main Mac): every move ends,
 * refused or cancelled ones leave the thread where it was, the thread ends up
 * on exactly one runner, and a preview vouches for one move. It holds through
 * busy turns, lost replies, a backend being updated, either runner crashing,
 * and a backend listing an ended move again.
 *
 * ```ts
 * startMove(thread, to: T, { expect: preview binding })
 * // → done: T runs it, S put its copy away, the backend says T has it
 * // → failed with a note, when T can't take it or the binding doesn't match (thrown, never ignored)
 * // → cancelled, when Mike cancels before T claims it; a cancel after that changes nothing
 * // → the thread placed on T at most once, and claimed only after it was placed
 * previews.take(previewId, picks) // → its binding once, within ten minutes, for those picks; else throws
 * previews.vouches(binding, moveId) // → true for the first move that carries it, for a day
 * ```
 *
 * Why does a claim whose reply was lost not fail the move? The claim is the
 * switch: once T has placed the thread, a move can no longer fail, so T asks
 * again rather than give up. Failing there would leave the thread on neither
 * runner. The same goes for adopt and done after the switch, and S putting
 * its copy away: each is tried again until it lands.
 *
 * Three parts decide it: the switch (T's claim, after which only done is
 * possible), the freeze (S's thread is frozen from asking until the move
 * ends, and unfrozen at once when it fails or is cancelled), and the vouch
 * (T on the main Mac takes a move only with a binding it handed out itself,
 * kept in memory).
 *
 * Laws (proposed from docs/protocol/moves.md "Moving a thread to another
 * runner" and the comments in src/moves.ts and convex/moveMachine.ts, with
 * Mike Cann's (GitHub mikecann) standing rule that a state machine fails a
 * refused step loudly rather than ignoring it):
 * 1. Every move ends, as the faults decide: for every fault plan, the move
 *    ends done unless, in the order the steps happen, Mike cancels before the
 *    claim (cancelled), or T refuses it (no or another binding, a plan with a
 *    problem, a vouch lost to a restart), or a call stays refused as "being
 *    updated" for its seven tries before the switch (failed, with a note).
 *    A call at `asking` refused six times or more loses to the backend's
 *    ten-minute deadline (its retries wait 20 s doubling to 5 minutes).
 *    So does a failure whose own report (moveFailed) can't land in time:
 *    refused for all seven tries, or six at `asking`. No runner that has
 *    heard the move end reports it failed.
 * 2. One home: for every fault plan, once the move has ended, and whatever
 *    the backend lists again after, the thread is on exactly one runner, the
 *    one the backend says: done leaves it adopted on T and put away on S;
 *    anything else leaves it on S with nothing adopted on T and anything T
 *    placed thrown away; and S shows no move once a note's minute is up.
 * 3. Placed once: for every fault plan, T places the thread at most once,
 *    never claims before placing it, and places it exactly when the move gets
 *    to the switch.
 * 4. S shows the move: every moving state S shows names T and a state the
 *    move's row was in, in order, with a note only once it failed or was
 *    cancelled: a cancel landing during one of S's own calls never shows
 *    as `failed`. S shows no move (unfreezes) only once the move has ended,
 *    and one that failed or was cancelled shows that end, with its note,
 *    for its minute.
 * 5. A preview binds one move: a previewId is given only for a preview that
 *    nothing stops, taken once within ten minutes for the picks it showed
 *    (any other take throws), and its binding vouches for a day for the
 *    first move that carries it and no other.
 *
 * How the oracle knows: `moves-world.ts` runs both runners' `Moves` over the
 * backend's functions in memory, with hosts that keep their disk across a
 * crash and timers the driver fires. A fault plan is primitive: which step a
 * cancel or a crash lands just before, how many replies are lost or refused.
 * The model reads only the plan, in step order (moveInfo, T's answer,
 * moveFrozen, the upload, moveChunks, the claim). The driver pumps until
 * nothing is in flight, firing the runners' timers, then the backend's own
 * deadlines once, and observes each side's end state. Law 5's model is a
 * step function over previews, takes and a clock.
 *
 * Limits:
 * - One move of one thread; two moves of a thread, or a move back, are the
 *   unit tests'. A move whose row aged out of the listing (`move` lookups,
 *   reconcileMissingMoving) is not generated.
 * - A crash lands only just before a backend call (the call never lands);
 *   a crash inside `place` or `putAway` is the host's (runner/moves.ts).
 * - What the bundle holds (move-pack, move-git) is not looked at, and the
 *   bundle takes the compatibility download path, not `receiveMove`.
 * - Time is the world's one clock, moved only to the next runner timer or
 *   backend deadline (a runner's timer due at the same moment goes first);
 *   the work between them takes no time.
 */

import fc from 'fast-check';
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import type { Observation, Verdict } from '@tanstack/oracles';
import { MovePreviews, moveBinding } from '../../src/moves.ts';
import type { MoveInfo } from '../../src/moves.ts';
import { runMove, S_ID, T_ID } from './moves-world.ts';
import type { Faults, MoveCall, Point, Shown } from './moves-world.ts';

const AUTHORITY = "docs/protocol/moves.md, the comments in runner/src/moves.ts and convex/moveMachine.ts, and Mike Cann's (GitHub mikecann) rule that refused steps fail loudly; proposed 2026-12-20";

// The calls before the switch, in the order a move makes them.
const PRE_SWITCH_CALLS: readonly MoveCall[] = ['moveInfo', 'moveReady', 'moveFrozen', 'moveChunkUrl', 'movePacked', 'moveChunks'];
const ALL_CALLS: readonly MoveCall[] = [...PRE_SWITCH_CALLS, 'moveClaim', 'moveDone', 'moveFailed'];
const POINTS: readonly Point[] = ['moveInfo', 'moveReady', 'moveFrozen', 'movePacked', 'moveClaim', 'moveDone'];
// A call refused as "being updated" is asked again up to seven times in all
// before it fails as any other error would (src/moves.ts, UPDATING_TRIES),
// 20 s after the first refusal, doubling, at most 5 minutes apart: the sixth
// try is 300 s in, the seventh 600 s, the backend's ten minutes at `asking`
// (convex/moveMachine.ts NO_ANSWER), where the runner's own timer goes first.
const UPDATING_TRIES = 7;
const LOSES_TO_ASKING_DEADLINE = 6;

const faultsArb: fc.Arbitrary<Faults> = fc.record({
  binding: fc.constantFrom('ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'none', 'mismatch'),
  planProblem: fc.constantFrom(false, false, false, false, false, true),
  busyChecks: fc.integer({ min: 0, max: 3 }),
  claimLost: fc.array(fc.constantFrom('committed', 'dropped'), { maxLength: 2 }),
  adoptFails: fc.integer({ min: 0, max: 2 }),
  putAwayFails: fc.integer({ min: 0, max: 2 }),
  // Absent when that fault isn't in the plan.
  updating: fc.record({ fn: fc.constantFrom(...ALL_CALLS), times: fc.integer({ min: 1, max: 9 }) }),
  cancelAt: fc.constantFrom(...POINTS),
  crashSAt: fc.constantFrom('moveInfo', 'moveFrozen', 'movePacked'),
  crashTAt: fc.constantFrom('moveReady', 'moveClaim', 'moveDone'),
  vouch: fc.boolean(),
  replayStale: fc.constantFrom('S', 'T'),
  lookup: fc.constantFrom('fails', 'pruned'),
}, { requiredKeys: ['binding', 'planProblem', 'busyChecks', 'claimLost', 'adoptFails', 'putAwayFails', 'vouch'] });

// ---------------------------------------------------------------------------
// The model: how the move ends, read off the plan in the order steps happen.
// ---------------------------------------------------------------------------

type Outcome = { state: 'done' | 'failed' | 'cancelled'; by: 'switch' | 'cancel' | 'refusal' | 'updating' | 'deadline'; placed: boolean };

function modelOutcome(f: Faults): Outcome {
  const exhausted = (fn: MoveCall) => f.updating?.fn === fn && f.updating.times >= UPDATING_TRIES;
  // At `asking` the call's retries outlast the backend's ten minutes first.
  const late = (fn: MoveCall) => f.updating?.fn === fn && f.updating.times >= LOSES_TO_ASKING_DEADLINE;
  const cancel = (at: Point): Outcome | undefined => (f.cancelAt === at ? { state: 'cancelled', by: 'cancel', placed: false } : undefined);
  const failed = (by: Outcome['by'], placed = false): Outcome => ({ state: 'failed', by, placed });
  // S describes the thread (moveInfo).
  const atInfo = cancel('moveInfo') ?? (late('moveInfo') ? failed('deadline') : undefined);
  if (atInfo) return atInfo;
  // T plans and checks the binding before it says ready: a refusal fails it.
  if (f.binding !== 'ok' || f.planProblem) return failed('refusal');
  // T says ready (a cancel lands first; a crash of T here loses its vouch).
  const atReady = cancel('moveReady') ?? (f.vouch && f.crashTAt === 'moveReady' ? failed('refusal') : undefined) ?? (late('moveReady') ? failed('deadline') : undefined);
  if (atReady) return atReady;
  const atFrozen = cancel('moveFrozen') ?? (exhausted('moveFrozen') ? failed('updating') : undefined);
  if (atFrozen) return atFrozen;
  if (exhausted('moveChunkUrl')) return failed('updating');
  const atPacked = cancel('movePacked') ?? (exhausted('movePacked') ? failed('updating') : undefined);
  if (atPacked) return atPacked;
  if (exhausted('moveChunks')) return failed('updating');
  // T placed it; a restarted main Mac no longer vouches for it, so it fails
  // there and throws what it placed away. Past the claim, only done.
  if (f.vouch && f.crashTAt === 'moveClaim') return failed('refusal', true);
  return { state: 'done', by: 'switch', placed: true };
}

// The backend's deadline ends a move when a call at `asking` outlasts it, or
// when the runner that failed it couldn't report that (moveFailed refused for
// all its tries, or at `asking` for long enough that the deadline comes first).
type Expected = { outcome: Outcome; swept: boolean };

const model = (f: Faults): Expected => {
  const outcome = modelOutcome(f);
  const reportLost = outcome.by === 'refusal' && f.updating?.fn === 'moveFailed' && f.updating.times >= (outcome.placed ? UPDATING_TRIES : LOSES_TO_ASKING_DEADLINE);
  return { outcome, swept: outcome.by === 'deadline' || reportLost };
};

// ---------------------------------------------------------------------------
// Histories: one constructed history per edge a law depends on.
// ---------------------------------------------------------------------------

const CLEAN: Faults = { binding: 'ok', planProblem: false, busyChecks: 0, claimLost: [], adoptFails: 0, putAwayFails: 0, vouch: false };
const only = (f: Partial<Faults>) => (): Faults => ({ ...CLEAN, ...f });

const constructed = [
  { name: 'done-clean', enters: ['done'], build: only({}) },
  { name: 'refused-plan', enters: ['refused'], build: only({ planProblem: true }) },
  { name: 'refused-no-binding', enters: ['refused'], build: only({ binding: 'none' }) },
  { name: 'refused-other-binding', enters: ['refused'], build: only({ binding: 'mismatch', vouch: true }) },
  { name: 'cancelled-while-packing', enters: ['cancelled', 'cancelled-in-S-call'], build: only({ cancelAt: 'movePacked', busyChecks: 2 }) },
  { name: 'cancelled-while-freezing', enters: ['cancelled', 'cancelled-in-S-call'], build: only({ cancelAt: 'moveFrozen' }) },
  { name: 'cancelled-lookup-fails', enters: ['cancelled-in-S-call', 'lookup-fault'], build: only({ cancelAt: 'moveFrozen', lookup: 'fails' }) },
  { name: 'cancelled-lookup-pruned', enters: ['cancelled-in-S-call', 'lookup-fault'], build: only({ cancelAt: 'movePacked', lookup: 'pruned' }) },
  { name: 'cancel-after-switch', enters: ['cancel-too-late', 'done'], build: only({ cancelAt: 'moveClaim' }) },
  { name: 'claim-reply-lost', enters: ['claim-retried', 'done'], build: only({ claimLost: ['committed', 'dropped'] }) },
  { name: 'crash-T-after-place', enters: ['crash-after-place', 'done'], build: only({ crashTAt: 'moveClaim' }) },
  { name: 'vouch-lost-on-restart', enters: ['crash-after-place', 'placed-then-failed'], build: only({ crashTAt: 'moveClaim', vouch: true }) },
  { name: 'crash-S-mid-pack', enters: ['crash-source', 'done'], build: only({ crashSAt: 'movePacked' }) },
  { name: 'updating-gives-up', enters: ['updating-gave-up'], build: only({ updating: { fn: 'movePacked', times: 8 } }) },
  { name: 'failure-report-refused', enters: ['refused', 'report-asked-again'], build: only({ planProblem: true, updating: { fn: 'moveFailed', times: 3 } }) },
  { name: 'failure-report-lost', enters: ['refused', 'swept'], build: only({ planProblem: true, updating: { fn: 'moveFailed', times: 8 } }) },
  { name: 'placed-report-lost', enters: ['placed-then-failed', 'swept'], build: only({ crashTAt: 'moveClaim', vouch: true, updating: { fn: 'moveFailed', times: 8 } }) },
  { name: 'asking-outlasts-deadline', enters: ['swept'], build: only({ updating: { fn: 'moveReady', times: 6 } }) },
  { name: 'asking-just-in-time', enters: ['done'], build: only({ updating: { fn: 'moveInfo', times: 5 } }) },
  // S still waiting to describe it when the deadline fails it: it shows that.
  { name: 'describe-outlasts-deadline', enters: ['swept'], build: only({ updating: { fn: 'moveInfo', times: 6 } }) },
  { name: 'stale-row-to-T', enters: ['stale-replayed', 'cancelled'], build: only({ cancelAt: 'movePacked', replayStale: 'T' }) },
  { name: 'stale-row-to-S', enters: ['stale-replayed', 'done'], build: only({ replayStale: 'S' }) },
  { name: 'retries-after-switch', enters: ['retried-after-switch', 'done'], build: only({ adoptFails: 2, putAwayFails: 2, updating: { fn: 'moveDone', times: 3 } }) },
] as const;

const STATES = ['stale-replayed', 'done', 'refused', 'cancelled', 'cancel-too-late', 'claim-retried', 'crash-after-place', 'placed-then-failed', 'crash-source', 'updating-gave-up', 'report-asked-again', 'retried-after-switch', 'cancelled-in-S-call', 'swept', 'lookup-fault'];

function reached(f: Faults, _trace: ReadonlyArray<Observation>, e: Expected): Set<string> {
  const r = new Set<string>();
  const o = e.outcome;
  if (o.state === 'done') r.add('done');
  if (o.by === 'refusal') r.add('refused');
  if (o.state === 'cancelled') r.add('cancelled');
  // Cancelled just before one of S's own calls, which the backend then refuses.
  if (o.state === 'cancelled' && (f.cancelAt === 'moveInfo' || f.cancelAt === 'moveFrozen' || f.cancelAt === 'movePacked')) r.add('cancelled-in-S-call');
  if (o.state === 'done' && (f.cancelAt === 'moveClaim' || f.cancelAt === 'moveDone')) r.add('cancel-too-late');
  if (o.state === 'done' && f.claimLost.length) r.add('claim-retried');
  if (o.placed && f.crashTAt === 'moveClaim') r.add('crash-after-place');
  if (o.placed && o.state !== 'done') r.add('placed-then-failed');
  if (f.crashSAt && o.state === 'done') r.add('crash-source');
  if (o.by === 'updating') r.add('updating-gave-up');
  // Its report refused a few times, then taken: it lands before the deadline.
  if (o.state === 'failed' && f.updating?.fn === 'moveFailed' && !e.swept) r.add('report-asked-again');
  if (e.swept) r.add('swept');
  // S looks its move up only after a step of its own failed.
  if (f.lookup && o.state !== 'done' && (r.has('cancelled-in-S-call') || (o.by === 'updating' && ['moveFrozen', 'moveChunkUrl', 'movePacked'].includes(f.updating!.fn)))) r.add('lookup-fault');
  if (f.replayStale) r.add('stale-replayed');
  if (o.state === 'done' && (f.adoptFails || f.putAwayFails || f.updating?.fn === 'moveDone')) r.add('retried-after-switch');
  return r;
}

const histories = {
  arbitrary: faultsArb,
  runs: 40,
  bases: 1,
  fixedSeeds: [20261220],
  states: STATES,
  constructed: constructed.map((c) => ({ name: c.name, enters: [...c.enters], build: (): Faults => c.build() })),
};

// ---------------------------------------------------------------------------
// The driver: both runners, to the end.
// ---------------------------------------------------------------------------

async function driver(f: Faults, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  try {
    const { calls: _calls, ...r } = await runMove(f);
    for (const [k, v] of Object.entries(r)) observe(k, v);
  } catch (e) {
    observe('error', e instanceof Error ? e.message : String(e));
  }
}

const value = (observations: ReadonlyArray<Observation>, checkpoint: string): unknown => observations.find((o) => o.checkpoint === checkpoint)?.value;

// ---------------------------------------------------------------------------
// Law 1: every move ends, as the faults decide.
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'moves-every-move-ends',
  owns: ['src/moves.ts#Moves.update', 'src/moves.ts#Moves.start', 'src/moves.ts#MovePreviews.vouches'],
  law: {
    statement:
      'For every fault plan, the move ends done unless, in step order, Mike cancels before the claim (cancelled), T refuses it (no or another binding, a plan with a problem, a vouch lost to a restart: failed with a note), a call at asking is refused six times or more (failed at the ten-minute deadline), or a call before the switch stays refused as being updated for its seven tries (failed with a note); a failure whose report cannot land in time waits for the backend deadline, and no runner that heard the move end reports it failed.',
    authority: AUTHORITY,
    limits: 'One move of one thread; crashes land just before a backend call. Time moves only to the next runner timer or backend deadline; a runner timer due with a deadline goes first.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_f, obs, e): Verdict => {
    const LAW = 'every move ends';
    return (
      differs('error', LAW, value(obs, 'error'), undefined) ??
      differs('settled', LAW, value(obs, 'settled'), true) ??
      differs('moveState', LAW, value(obs, 'moveState'), e.outcome.state) ??
      differs('moveNote', LAW, value(obs, 'moveNote'), e.outcome.state !== 'done') ??
      differs('swept', LAW, value(obs, 'swept'), e.swept) ??
      differs('failsAfterHeardEnd', LAW, value(obs, 'failsAfterHeardEnd'), 0) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects a refused move left hanging',
      law: 'every move ends',
      history: { constructed: 'refused-plan' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'moveState' ? { ...o, value: 'asking' } : o)),
    },
    {
      name: 'rejects a refused move left to the backend deadline',
      law: 'every move ends',
      history: { constructed: 'failure-report-refused' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'swept' ? { ...o, value: true } : o)),
    },
    {
      name: 'rejects a cancel after the switch that took',
      law: 'every move ends',
      history: { constructed: 'cancel-after-switch' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'moveState' ? { ...o, value: 'cancelled' } : o)),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: one home.
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'moves-one-home',
  owns: ['src/moves.ts#Moves.update', 'src/moves.ts#Moves.start'],
  law: {
    statement:
      'For every fault plan, once the move has ended (and whatever the backend lists again afterwards) the thread is on exactly one runner, the one the backend says: done leaves it adopted on T and put away once on S; failed or cancelled leaves it on S, with nothing adopted on T and anything T placed thrown away; and once a failed move\'s note has had its minute S shows no move at all.',
    authority: AUTHORITY,
    limits: 'The hosts stand in for runner/moves.ts: put away, adopt and discard are flags, not folders.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_f, obs, e): Verdict => {
    const LAW = 'one home';
    const done = e.outcome.state === 'done';
    const placed = value(obs, 'tPlaces') !== 0;
    return (
      differs('error', LAW, value(obs, 'error'), undefined) ??
      differs('threadRunner', LAW, value(obs, 'threadRunner'), done ? T_ID : S_ID) ??
      differs('tAdopted', LAW, value(obs, 'tAdopted'), done) ??
      differs('sHas', LAW, value(obs, 'sHas'), !done) ??
      differs('sPutAway', LAW, value(obs, 'sPutAway'), done ? 1 : 0) ??
      differs('sFrozen', LAW, value(obs, 'sFrozen'), false) ??
      differs('tDiscardedAfterPlace', LAW, value(obs, 'tDiscardedAfterPlace'), !done && placed) ??
      differs('sShowsAtEnd', LAW, value(obs, 'sShowsAtEnd'), null) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects a failed move that leaves S frozen',
      law: 'one home',
      history: { constructed: 'cancelled-while-packing' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'sFrozen' ? { ...o, value: true } : o)),
    },
    {
      name: 'rejects a move that leaves the thread on both runners',
      law: 'one home',
      history: { constructed: 'claim-reply-lost' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'sHas' ? { ...o, value: true } : o)),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: placed once.
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'moves-placed-once',
  owns: ['src/moves.ts#Moves.update', 'src/moves.ts#Moves.start'],
  law: {
    statement: 'For every fault plan, T places the thread at most once, across its restarts, never asks for the claim before placing it, and places it exactly when the move gets past the upload to T.',
    authority: AUTHORITY,
    limits: "Whether placing is done is the host's `placed`, kept on disk; a crash inside place is the host's.",
  },
  histories,
  model,
  reached,
  driver,
  check: (_f, obs, e): Verdict => {
    const LAW = 'placed once';
    return (
      differs('error', LAW, value(obs, 'error'), undefined) ??
      differs('tPlaces', LAW, value(obs, 'tPlaces'), e.outcome.placed ? 1 : 0) ??
      differs('claimsBeforePlace', LAW, value(obs, 'claimsBeforePlace'), 0) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'rejects placing twice after a restart',
      law: 'placed once',
      history: { constructed: 'crash-T-after-place' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'tPlaces' ? { ...o, value: 2 } : o)),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 4: S shows the move as it goes.
// ---------------------------------------------------------------------------
//
// The edge: a cancel that lands while S has a call of its own in flight
// (describing, freezing or uploading the thread) gets that call refused as a
// conflict ("The move is cancelled, so it can't start packing."), and S's
// step fails the move. moveFailed answers null whether it failed the move or
// found it ended already, so S can't show `failed` on that answer: it shows
// the row's own end when the row comes. Smallest case:
// { cancelAt: 'moveFrozen' } must show asking, ready, cancelled*, never
// failed*.

oracleProperty({
  id: 'moves-source-shows-the-move',
  owns: ['src/moves.ts#Moves.update', 'src/moves.ts#Moves.start'],
  law: {
    statement:
      'For every fault plan, every moving state S shows on the thread names T by its name and a state the backend\'s row was in, in the order the row went through them, and carries a note only once the move has failed or been cancelled.',
    authority: AUTHORITY,
    limits: 'Which of the states S shows is left free: it shows each on its own step, and a busy turn or a restart can skip or repeat one.',
  },
  histories,
  model,
  reached,
  driver,
  check: (_f, obs, e): Verdict => {
    const LAW = 'S shows the move';
    const states = (value(obs, 'moveStates') as string[] | undefined) ?? [];
    const shown = (value(obs, 'sShown') as Shown[] | undefined) ?? [];
    let at = 0;
    for (const [i, m] of shown.entries()) {
      if (m.state === null) continue;
      const next = states.indexOf(m.state, at);
      const ok = m.toName === 'Laptop' && next >= 0 && m.note === (m.state === 'failed' || m.state === 'cancelled');
      if (!ok) return differs(`sShown[${i}]`, LAW, m, { state: `one of ${states.slice(at).join(', ')}`, toName: 'Laptop', note: m.state === 'failed' || m.state === 'cancelled' }) ?? pass;
      at = next;
    }
    // Unfrozen only once the move has ended.
    const early = shown.findIndex((m) => m.state === null && !m.rowEnded);
    if (early >= 0) return differs(`sShown[${early}]`, LAW, shown[early], 'no clear while the move is still going') ?? pass;
    // A move that failed or was cancelled shows that end, and keeps showing
    // it for its minute (the one clear after it, the last, a minute on).
    const end = e.outcome.state;
    if (end !== 'done') {
      const first = shown.findIndex((m) => m.state === end);
      const after = first < 0 ? [] : shown.slice(first);
      const kept = after.every((m, i) => m.state === end || (m.state === null && i === after.length - 1 && m.at - after[0]!.at >= 60_000));
      if (first < 0 || !kept) return differs('sShown', LAW, shown, `${end} shown with its note, then nothing but its minute's clear a minute on`) ?? pass;
    }
    return differs('error', LAW, value(obs, 'error'), undefined) ?? pass;
  },
  calibrations: [
    {
      name: 'rejects S showing a cancelled move as failed',
      law: 'S shows the move',
      history: { constructed: 'cancelled-while-freezing' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'sShown' ? { ...o, value: [...(o.value as Shown[]).filter((m) => m.state !== 'cancelled'), { state: 'failed', toName: 'Laptop', note: true }] } : o)),
    },
    {
      // Its minute's clear brought forward to when it was shown.
      name: 'rejects a failed move whose note S cleared at once',
      law: 'S shows the move',
      history: { constructed: 'refused-plan' },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== 'sShown') return o;
          const shown = o.value as Shown[];
          const at = shown.find((m) => m.state === 'failed')!.at;
          return { ...o, value: shown.map((m) => (m.state === null ? { ...m, at } : m)) };
        }),
    },
    {
      name: 'rejects S unfrozen mid-move',
      law: 'S shows the move',
      history: { constructed: 'cancelled-while-freezing' },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== 'sShown') return o;
          const shown = o.value as Shown[];
          return { ...o, value: [...shown.slice(0, 2), { state: null, at: shown[1]!.at, rowEnded: false }, ...shown.slice(2)] };
        }),
    },
    {
      name: 'rejects S showing a state the move was never in',
      law: 'S shows the move',
      history: { constructed: 'done-clean' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'sShown' ? { ...o, value: [...(o.value as unknown[]), { state: 'asking', toName: 'Laptop', note: false, at: 0, rowEnded: false }] } : o)),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 5: a preview binds one move, once, for a while.
// ---------------------------------------------------------------------------
//
// MovePreviews, on the main Mac's runner: what the Move sheet showed, as a
// one-use previewId threads.move takes (ten minutes), and the bindings taken
// for moves, each vouching for the one move that first carries it (a day).
// The model is a pure step function over the plan; the driver runs the real
// class on a clock it moves.

const PREVIEW_INFO: MoveInfo = { title: 'T', cwd: '/home/alex/x', home: '/home/alex', provider: 'claude', accountId: 'claude-1', permissionMode: 'full', worktree: false, schedules: 0 };
const PREVIEW_MS = 10 * 60_000;
const VOUCHED_MS = 24 * 60 * 60_000;
const PICKS = [
  { threadId: 'T1', to: 'r1' },
  { threadId: 'T1', to: 'r2' },
  { threadId: 'T2', to: 'r1', cwd: '/x' },
] as const;
const ANSWERS = ['ok', 'problem', 'no-check', 'no-info'] as const;

type PreviewAction =
  | { kind: 'remember'; pick: number; answer: (typeof ANSWERS)[number] }
  | { kind: 'take'; preview: number; pick: number }
  | { kind: 'started'; taken: number; move: number }
  | { kind: 'vouches'; taken: number; move: number }
  | { kind: 'wait'; minutes: number };

// Mostly the first pick and answers that give a previewId, so takes line up.
const pickArb = fc.constantFrom(0, 0, 0, 1, 2);
const previewActionArb: fc.Arbitrary<PreviewAction> = fc.oneof(
  fc.record({ kind: fc.constant('remember' as const), pick: pickArb, answer: fc.constantFrom('ok', 'ok', 'ok', ...ANSWERS) }),
  fc.record({ kind: fc.constant('take' as const), preview: fc.integer({ min: 0, max: 3 }), pick: pickArb }),
  fc.record({ kind: fc.constant('started' as const), taken: fc.integer({ min: 0, max: 3 }), move: fc.integer({ min: 0, max: 2 }) }),
  fc.record({ kind: fc.constant('vouches' as const), taken: fc.integer({ min: 0, max: 3 }), move: fc.integer({ min: 0, max: 2 }) }),
  // Up to a day and a bit, with the edges of both lifetimes likely.
  fc.record({ kind: fc.constant('wait' as const), minutes: fc.constantFrom(1, 5, 10, 11, 60, 23 * 60, 24 * 60, 24 * 60 + 1) }),
);
const previewHistoryArb = fc.array(previewActionArb, { minLength: 1, maxLength: 24 });

// What each action shows: a remember's previewId or none; a take's binding
// (by the pick it was made for) or that it was refused, and why; a vouch.
type PreviewSeen = { previewId: boolean } | { binding: number } | { refused: 'used-or-expired' | 'differs' } | { vouches: boolean | 'open' } | null;

// Rules, each from the comments on MovePreviews in src/moves.ts:
// - a preview's answer gets a previewId only when nothing stops the move, the
//   target checks previews, and it names the folder and login; it lasts ten
//   minutes (older than that is gone) and is taken once, whatever the take asks
// - a take of a preview that is gone or used throws; one asking for other
//   picks throws too (and uses it up); otherwise it gives the binding of the
//   picks it was asked with
// - a binding taken vouches for a day, for the one move that first carries it
//   (startedAs, or the first vouches); any other move id is no binding
// - taking the same binding again starts it afresh for the next move: what it
//   says of the move it carried before is left open (a limit)
function modelPreviews(plan: PreviewAction[]): PreviewSeen[] {
  let now = 0;
  const kept: { pick: number; at: number; used: boolean }[] = [];
  const taken = new Map<number, { at: number; move?: number; retaken: boolean; before?: number }>();
  const takenOrder: number[] = [];
  return plan.map((a): PreviewSeen => {
    switch (a.kind) {
      case 'wait':
        now += a.minutes * 60_000;
        return null;
      case 'remember': {
        if (a.answer !== 'ok') return { previewId: false };
        kept.push({ pick: a.pick, at: now, used: false });
        return { previewId: true };
      }
      case 'take': {
        const p = kept[a.preview];
        if (!p || p.used || now - p.at > PREVIEW_MS) {
          if (p) p.used = true;
          return { refused: 'used-or-expired' };
        }
        p.used = true;
        if (p.pick !== a.pick) return { refused: 'differs' };
        const prior = taken.get(p.pick);
        const live = prior && now - prior.at <= VOUCHED_MS ? prior : undefined;
        taken.set(p.pick, { at: now, retaken: !!live, ...(live?.move !== undefined ? { before: live.move } : {}) });
        takenOrder.push(p.pick);
        return { binding: p.pick };
      }
      case 'started': {
        const pick = takenOrder[a.taken];
        const t = pick === undefined ? undefined : taken.get(pick);
        if (t && t.move === undefined) t.move = a.move;
        return null;
      }
      case 'vouches': {
        const pick = takenOrder[a.taken];
        const t = pick === undefined ? undefined : taken.get(pick);
        if (!t || now - t.at > VOUCHED_MS) return { vouches: false };
        if (t.retaken && t.move === undefined && a.move === t.before) return { vouches: 'open' };
        t.move ??= a.move;
        return { vouches: t.move === a.move };
      }
    }
  });
}

oracleProperty({
  id: 'moves-preview-binds-one-move',
  owns: ['src/moves.ts#MovePreviews.remember', 'src/moves.ts#MovePreviews.take', 'src/moves.ts#MovePreviews.startedAs', 'src/moves.ts#MovePreviews.vouches'],
  law: {
    statement:
      'For every sequence of previews, takes, starts, checks and waits, a preview answer gets a previewId only when nothing stops the move and it names the folder and login; a previewId is taken once, within ten minutes, for the picks it was shown for, and any other take throws; a taken binding vouches for a day for the one move that first carries it and for no other.',
    authority: AUTHORITY,
    limits:
      'Taking the same binding again (the same thread, runner, picks and description) starts it afresh: whether it still vouches for the move it carried before is open. The 200-preview and 500-binding caps are not reached. Bindings are compared with moveBinding of the same picks, not recomputed.',
  },
  histories: {
    arbitrary: previewHistoryArb,
    runs: 200,
    fixedSeeds: [20261220],
    states: ['taken', 'expired', 'used-twice', 'differs', 'vouched-first', 'other-move-refused', 'vouch-expired'],
    constructed: [
      {
        // The first start binds it; a second start, or another move's check, changes nothing.
        name: 'take-then-vouch',
        enters: ['taken', 'vouched-first', 'other-move-refused'],
        build: (): PreviewAction[] => [
          { kind: 'remember', pick: 0, answer: 'ok' },
          { kind: 'take', preview: 0, pick: 0 },
          { kind: 'started', taken: 0, move: 1 },
          { kind: 'started', taken: 0, move: 2 },
          { kind: 'vouches', taken: 0, move: 2 },
          { kind: 'vouches', taken: 0, move: 1 },
        ],
      },
      {
        name: 'expired-and-used',
        enters: ['expired', 'used-twice', 'differs'],
        build: (): PreviewAction[] => [
          { kind: 'remember', pick: 0, answer: 'ok' },
          { kind: 'remember', pick: 1, answer: 'ok' },
          { kind: 'remember', pick: 2, answer: 'problem' },
          { kind: 'remember', pick: 2, answer: 'ok' },
          { kind: 'take', preview: 1, pick: 0 },
          { kind: 'take', preview: 1, pick: 1 },
          { kind: 'wait', minutes: 10 },
          { kind: 'take', preview: 2, pick: 2 },
          { kind: 'wait', minutes: 1 },
          { kind: 'take', preview: 0, pick: 0 },
        ],
      },
      {
        name: 'vouch-runs-out',
        enters: ['taken', 'vouch-expired'],
        build: (): PreviewAction[] => [
          { kind: 'remember', pick: 1, answer: 'ok' },
          { kind: 'take', preview: 0, pick: 1 },
          { kind: 'wait', minutes: 24 * 60 },
          { kind: 'vouches', taken: 0, move: 0 },
          { kind: 'wait', minutes: 1 },
          { kind: 'vouches', taken: 0, move: 0 },
        ],
      },
    ],
  },
  model: (plan) => ({ seen: modelPreviews(plan) }),
  reached: (plan, _trace, expected) => {
    const r = new Set<string>();
    const vouchedAt = new Map<number, number>();
    let t = 0;
    plan.forEach((a, i) => {
      const s = expected.seen[i];
      if (a.kind === 'wait') t += a.minutes;
      if (s && 'binding' in s) {
        r.add('taken');
        vouchedAt.set(expected.seen.slice(0, i).filter((x) => x && 'binding' in x).length, t);
      }
      if (s && 'refused' in s && s.refused === 'differs') r.add('differs');
      if (s && 'refused' in s && s.refused === 'used-or-expired' && a.kind === 'take') {
        const shownAt = plan.slice(0, i).filter((x) => x.kind === 'remember' && x.answer === 'ok').length > a.preview;
        if (shownAt && plan.slice(0, i).some((x) => x.kind === 'take' && x.preview === a.preview)) r.add('used-twice');
        else if (shownAt) r.add('expired');
      }
      if (s && 'vouches' in s && s.vouches === true) r.add('vouched-first');
      if (s && 'vouches' in s && s.vouches === false && a.kind === 'vouches' && vouchedAt.has(a.taken)) {
        r.add(t - vouchedAt.get(a.taken)! > 24 * 60 ? 'vouch-expired' : 'other-move-refused');
      }
    });
    return r;
  },
  driver: (plan, observe) => {
    let now = Date.parse('2026-12-20T00:00:00Z');
    const previews = new MovePreviews(() => now);
    const ids: string[] = [];
    const bindings: string[] = [];
    // What each pick's binding is, for the description and plan the answers name.
    const bindingOf = PICKS.map((p) => moveBinding({ ...p, info: PREVIEW_INFO, plan: { cwd: '/w', accountId: 'acct', worktree: false } }));
    const seen = plan.map((a): PreviewSeen => {
      switch (a.kind) {
        case 'wait':
          now += a.minutes * 60_000;
          return null;
        case 'remember': {
          const answer = {
            problems: a.answer === 'problem' ? ['There is no such folder there.'] : [],
            checksPreview: a.answer !== 'no-check',
            cwd: '/w',
            accountId: 'acct',
            previewId: 'theirs',
          };
          const out = previews.remember(PICKS[a.pick]!, a.answer === 'no-info' ? undefined : PREVIEW_INFO, answer);
          if (typeof out.previewId === 'string') ids.push(out.previewId);
          return { previewId: typeof out.previewId === 'string' };
        }
        case 'take':
          try {
            const b = previews.take(ids[a.preview] ?? 'none', PICKS[a.pick]!);
            bindings.push(b);
            const pick = bindingOf.indexOf(b);
            return { binding: pick };
          } catch (e) {
            return { refused: /differs/.test(String(e)) ? 'differs' : 'used-or-expired' };
          }
        case 'started':
          if (bindings[a.taken] !== undefined) previews.startedAs(bindings[a.taken]!, `m${a.move}`);
          return null;
        case 'vouches':
          return { vouches: bindings[a.taken] === undefined ? false : previews.vouches(bindings[a.taken]!, `m${a.move}`) };
      }
    });
    observe('seen', seen);
  },
  check: (_plan, observations, expected): Verdict => {
    const LAW = 'a preview binds one move';
    const seen = value(observations, 'seen') as PreviewSeen[];
    // An open answer allows either.
    const want = expected.seen.map((w, i) => (w && 'vouches' in w && w.vouches === 'open' ? seen[i] : w));
    return differs('seen', LAW, seen, want) ?? pass;
  },
  calibrations: [
    {
      name: 'rejects a preview taken twice',
      law: 'a preview binds one move',
      history: { constructed: 'expired-and-used' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'seen' ? { ...o, value: (o.value as PreviewSeen[]).map((s) => (s && 'refused' in s ? { binding: 1 } : s)) } : o)),
    },
    {
      name: 'rejects a binding vouching for a second move',
      law: 'a preview binds one move',
      history: { constructed: 'take-then-vouch' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'seen' ? { ...o, value: (o.value as PreviewSeen[]).map((s) => (s && 'vouches' in s ? { vouches: true } : s)) } : o)),
    },
  ],
});
