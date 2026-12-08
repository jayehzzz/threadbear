// -*- mode: Bluespec; -*-
/**
 * Threadbear: moving a thread from one runner to another, as implemented on
 * 4 Dec 2026 (commit 78cbf0b3e). Notes, citations and findings:
 * spec/notes/thread-moves.md.
 *
 * WHAT IS MODELLED
 * One thread and two runners, S (has the thread at the start) and T. Up to
 * two moves (slots 1, 2), each from the runner the backend's `threads` row
 * names at its start to the other one (so move 2 can bring it back). The
 * main Mac's runner (the owner key) is S, T, or a third Mac O (picked at
 * init, fixed for the run): it starts and cancels moves, and only its sync
 * writes can take a thread row over (convex/sync.ts upsertThreads).
 * Convex is a set of atomic mutations over `cx`; each runner is a record in
 * `rs`: what it keeps on disk (live, copy, queued, staged) and what it only
 * holds in memory (moving, view, ended, stepped, placed, vouch), which a
 * restart loses. Messages (1..NMSG) come from the phone (a Convex command
 * queued for the thread's runner) or a schedule on the runner holding the
 * thread. A turn is a boolean per runner.
 *
 * FAULTS (each one the real system has; notes say why)
 *  - a runner's call commits at Convex but its answer is lost (CALL "lost"),
 *    or never reaches it ("notSent"; also covers a refused/failed local step)
 *  - a runner crashes and restarts, keeping only its disk
 *  - a runner's subscription view lags Convex arbitrarily (Hear is its own
 *    action, delivering a whole snapshot of the runner's moves)
 *  - timers and crons fire any time after they're due (late)
 *  - a move's row drops out of `moves:moves` after a day without an update
 *    (Unlist), so a runner away that long never hears its end
 *  - the user can send messages and cancel at any moment
 *
 * TIME: 1 tick = 5 minutes. ASK_T 2 (10 min, MOVE_ASK_MS), FROZEN_T 6
 * (30 min, MOVE_FROZEN_MS), OFFLINE_T 2 (10 min, MOVE_READY_OFFLINE_MS),
 * STUCK_T 2 (10 min, REHOME_STUCK_MS). MOVE_READY_MS (12 h = 144 ticks) is
 * scaled down to READY_T (any value above FROZEN_T keeps its ordering).
 * ONLINE_MS (3 min) is "heard this tick". A day (MOVE_LISTED_MS) is not
 * counted: Unlist may fire for a row no longer refreshed.
 *
 * ACTION -> CODE (convex/ = backend, runner/src/ = runner)
 *  StartMove(k)     convex/moves.ts:154-195 startMove; runner/src/main.ts:2298-2341 threads.move
 *                   (preview needs S to describe and T to plan: main.ts:2254-2297); vouch: moves.ts:251-274
 *  CancelMove(k)    convex/moves.ts:198-208; moveMachine.ts:67,77,88; main.ts:2353-2373
 *  TimerFire(k)     moveMachine.ts:63,69 (NO_ANSWER) 74,80 (WAITED_TOO_LONG) 85,90,95,102 (TOO_SLOW);
 *                   timers armed/cancelled per state (@convex-dev/state-machines machine.js nextTimers)
 *  SweepGone(k)     convex/moves.ts:723-734 expireMoves SOURCE_GONE; moveMachine.ts:79
 *  SweepStuck(k)    convex/moves.ts:740-744 expireMoves re-sends a doneAsked claimed move's rows
 *  RehomeRun(k,b)   convex/moves.ts:587-599 rehoming, 612-706 rehomeRows; moveMachine.ts:109-112
 *  Unlist(k)        convex/moves.ts:211-233 (only rows updated in the last day, MOVE_LISTED_MS)
 *  PhoneSend(m)     convex/phone.ts:934-944 send, 1676-1685 queue (command for t.runnerId)
 *  TakeCommand(r,m) convex/sync.ts:3577-3620 takeCommand (THREAD_ELSEWHERE 3603-3617);
 *                   runner/src/sync.ts:5910-5990 takeAndRun/runTaken, 6177-6189 apply 'send';
 *                   runner/src/runner.ts:2641-2667 send, 2851-2864 queue while moving
 *  ScheduleFire(r,m) runner/src/schedules.ts:1814 tick, 1156-1163 frozenForMove
 *  EndTurn(r)       runner/src/runner.ts:6230-6260 kickQueue
 *  OwnerWrite(r,b)  runner/src/sync.ts:4534,4552 (movedAway filter) + main.ts:1265; convex/sync.ts:1160-1300
 *                   upsertThreads (transfer 1215-1227), 448-491 clearThread, runnerAccess.ts:90-93 mayWrite
 *  DrainClear       convex/sync.ts:559-586 dropThreadRows; clearMachine.ts:46-49
 *  Hear(r)          runner/src/sync.ts:3097-3108 watch; runner/src/moves.ts:471-478 update,
 *                   480-487 step prologue (ended.add / placed.delete)
 *  Crash/Restart(r) everything in Moves (moves.ts:401-422) and rt.moving (runner.ts:515) is memory;
 *                   threads/, moves/<id>/placed.json and thread.json's queue are disk
 *  S_Asking         runner/src/moves.ts:579-586; convex/moves.ts:270-282 moveInfo; moveMachine.ts:65,133-136
 *  S_Ready          runner/src/moves.ts:587-595; runner/moves.ts:822-828 moveIdle; convex/moves.ts:305-316
 *  S_Packing        runner/src/moves.ts:596-620; runner/moves.ts:885-925 packForMove; convex/moves.ts:343-373
 *  (in Hear)        S's unpacking/claimed step runner/src/moves.ts:621-624 (setMoving
 *                   runner/moves.ts:811-818) and failed/cancelled step 630-646 run inside
 *                   update(), before any await, oldest move first (convex/moves.ts:231)
 *  S_Done           runner/src/moves.ts:625-629; main.ts:2203-2209; runner/moves.ts:930-943 putAwayMoved
 *  T_Asking         runner/src/moves.ts:653-661, 729-736 mustMatchPreview; convex/moves.ts:287-302
 *  T_Place          runner/src/moves.ts:662-707 (to placed.add); convex/moves.ts:405-421 moveChunks;
 *                   runner/moves.ts:1059-1206 placeMove
 *  T_Claim          runner/src/moves.ts:669-674, 708; convex/moves.ts:429-463 moveClaim/switchThread;
 *                   moveMachine.ts:97-100 stillOnSource
 *  T_Adopt          runner/src/moves.ts:711-714; main.ts:2213-2232; runner/moves.ts:1233-1316 adoptMoved;
 *                   handovers.ts:340-399 adopt (kickQueue 386-388); convex/moves.ts:471-483 moveDone
 *  T_Ended          runner/src/moves.ts:715-718; runner/moves.ts:1318-1331 discardMove
 *  step errors      runner/src/moves.ts:501-531 (retry 518-521, else ended + moveFailed);
 *                   convex/moves.ts:486-498 moveFailed; moveMachine.ts:68,78,89,101 FAIL
 *
 * SIMULATION AIDS: stepFocus (no clock, sweeps, owner writes or unlisting),
 * and the directed stepRestartRace (S restarts once packed, hears late),
 * stepAsleep (S misses its move's end for a day) and stepLongAway (S down
 * a day after packing) take only steps `step` can take, with extra guards,
 * so their traces are the model's. MAX_FAULTS bounds crashes plus bad call
 * outcomes per run. Verify with `step`; use these to reach deep states.
 *
 * Not modelled: the deploy's stepping stone (a refused call asked again,
 * runner/src/moves.ts:550-569: only delays), box runners, previews' content
 * and bundle contents beyond which messages they hold, row-level rehome
 * accounting, other threads.
 *
 * FIX (const): the fixed variant (module threadMovesFixed). (1) A runner
 * refuses a message for a thread packed or past it (built: runner.send,
 * movingPacked, runner/src/moves.ts), as the scheduler already does for
 * schedules (schedules.ts:1165-1169). (1b, proposed for F3) S keeps its
 * rt.moving on disk, so a restarted runner has it from the moment it loads
 * the thread. (2) The backend
 * refuses an owner takeover of a thread whose latest switched move took it
 * away from the writer. (3) A runner whose step fails marks the move ended
 * only when moveFailed was accepted, and S unfreezes then. (4) A runner that
 * still holds a moving thread (S's copy live, or T's staged) hears its move
 * however long ago it was updated (asked for by id, not only from the day's
 * list), and S marks a packed thread on disk so it can ask after a restart.
 */
module threadMoves {
  const MAX_T: int
  const NMSG: int
  const READY_T: int
  const FIX: bool
  // Which faults the run allows: "lossy" (calls lost or not sent, a place or
  // put-away failing), "crash", "cancel", "unlist". All of them for verification;
  // fewer for simulations that must get deep (random walks rarely do otherwise).
  const FAULTS: Set[str]
  // At most this many faults (crashes, lost or unsent calls, failed places or
  // put-aways) in a run: keeps TLC's state space finite-small and lets
  // simulations get deep. User cancels and unlisting don't count.
  const MAX_FAULTS: int

  // ---------------------------------------------------------------- domains
  pure val RUNNERS = Set("S", "T")
  pure val MOVES = Set(1, 2)
  pure val MSGS = 1.to(NMSG)
  pure val ASK_T = 2
  pure val FROZEN_T = 6
  pure val OFFLINE_T = 2
  pure val STUCK_T = 2

  // Convex's states (moveStates.ts:17-35); "none" = slot unused.
  pure val GOING = Set("asking", "ready", "packing", "unpacking", "claimed", "handedOver")
  pure val ENDED = Set("done", "failed", "cancelled")
  pure val FAILABLE = Set("asking", "ready", "packing", "unpacking")
  // Outcome of a runner's call: answered, committed with the answer lost, or never committed.
  val CALL = if (FAULTS.contains("lossy")) Set("ok", "lost", "notSent") else Set("ok")
  // moveFailed's own outcome: the runner ignores its answer (moves.ts:527-529).
  val FAILCALL = if (FAULTS.contains("lossy")) Set("sent", "notSent") else Set("sent")

  type MoveRec = {
    st: str, src: str, dst: str, info: bool, doneAsked: bool,
    deadline: int, updatedAt: int, rehomeJob: bool, listed: bool, reason: str
  }
  type Cmd = { st: str, runner: str }
  type Cx = {
    mv: int -> MoveRec,
    threadRunner: str,    // threads.runnerId: where commands go, who may write
    clearing: str,        // threadClears for the id: none | clearing | awaitingOwner
    cmd: int -> Cmd,      // the phone's command per message
    lastSeen: str -> int, // runners.lastSeenAt
    bundle: int -> Set[int], // the sealed bundle's messages (chunks), per move
    bundleQ: int -> int      // how many of them were still queued
  }
  type Runner = {
    alive: bool,
    // disk
    live: bool,          // in threads/ and loaded (runner.threads.has)
    copy: Set[int],      // messages in this runner's copy of the thread (log + queue)
    queued: int,         // how many of them wait in rec.queue
    staged: Set[int],    // moves whose moves/<id>/placed.json is whole (T)
    // memory
    turn: bool,          // a turn running on this runner's copy
    moving: str,         // rt.moving.state, "none" if unset (memory; on disk too under FIX)
    view: int -> str,    // Moves.rows[moveId].state ("askingI" = asking with info)
    ended: Set[int],     // Moves.ended
    stepped: int -> Set[str], // Moves.done keys (moveId:state)
    placed: Set[int],    // Moves.placed
    vouch: Set[int]      // MovePreviews.taken (owner runner only)
  }
  type Ghost = {
    lost: Set[int], accepted: Set[int], used: Set[int], adopted: Set[int],
    visibleFail: Set[int], stolen: bool, doneRetry: bool, claimRetry: bool,
    everHandedOver: bool, srcRestartMid: bool, tooSlowStaged: bool, staleKept: bool,
    faults: int
  }

  var clock: int
  var ownerKey: str
  var cx: Cx
  var rs: str -> Runner
  var g: Ghost

  // ---------------------------------------------------------------- helpers
  pure def other(r: str): str = if (r == "S") "T" else "S"
  pure def maxi(a: int, b: int): int = if (a > b) a else b
  // What a runner reads for a row (moveStates.ts:40-42 legacyMoveState; row.info).
  pure def rowView(m: MoveRec): str =
    if (m.st == "handedOver") "claimed" else if (m.st == "asking" and m.info) "askingI" else m.st
  // A step's key is `${moveId}:${row.state}` (moves.ts:482): info doesn't change it.
  pure def keyOf(v: str): str = if (v == "askingI") "asking" else v
  pure def isSwitched(st: str): bool = st == "claimed" or st == "handedOver" or st == "done"
  pure def isSwitchedView(v: str): bool = v == "claimed" or v == "done"
  // movingFreezes (moves.ts:340).
  pure def freezes(mv: str): bool = mv != "none" and mv != "failed" and mv != "cancelled"
  // frozenForMove (schedules.ts:1160-1163)
  pure def schedFrozen(mv: str): bool = Set("ready", "packing", "unpacking", "claimed", "done").contains(mv)
  // FIX (1): runner.send refuses from packing on (runner.ts send, movingPacked).
  pure def refusesMsg(R: Runner): bool = FIX and Set("packing", "unpacking", "claimed", "done").contains(R.moving)

  // The latest switched move's record, or noMove (no read at 0: see ownerUp).
  pure def switchedMove(c: Cx, ls: int): MoveRec = if (ls == 1) c.mv.get(1) else if (ls == 2) c.mv.get(2) else noMove
  pure def switchedBundle(c: Cx, ls: int): Set[int] = if (ls == 1) c.bundle.get(1) else if (ls == 2) c.bundle.get(2) else Set()
  pure def latestSwitched(c: Cx): int =
    if (isSwitched(c.mv.get(2).st)) 2 else if (isSwitched(c.mv.get(1).st)) 1 else 0
  // Who should have the thread: the latest switched move's T, else S.
  pure def rightful(c: Cx): str = {
    val ls = latestSwitched(c)
    if (ls == 0) "S" else switchedMove(c, ls).dst
  }
  // Moves.lastSwitched over a runner's view (moves.ts:456-463).
  pure def viewLastSwitched(v: int -> str): int =
    if (isSwitchedView(v.get(2))) 2 else if (isSwitchedView(v.get(1))) 1 else 0
  // Moves.movingOf: the first row not ended (moves.ts:466-469).
  pure def movingOf(v: int -> str): int =
    if (v.get(1) != "none" and not(ENDED.contains(v.get(1)))) 1
    else if (v.get(2) != "none" and not(ENDED.contains(v.get(2)))) 2
    else 0
  // Moves.gone (moves.ts:450-453), what sync's movedAway asks (main.ts:1265).
  def gone(r: str): bool = {
    val k = viewLastSwitched(rs.get(r).view)
    k > 0 and switchedMove(cx, k).src == r
  }
  // The main Mac's runner is up (a third Mac, "O", always is). Every read of
  // `rs` is by a runner of RUNNERS: TLC splits an action's `or` into branches
  // and evaluates each, so `ownerKey == "O" or rs.get(ownerKey)...` would read
  // rs at "O" (not in its domain) in the second branch.
  def ownerUp: bool = ownerKey == "O" or RUNNERS.exists(x => x == ownerKey and rs.get(x).alive)
  // main.ts:2176 vouches: only the owner runner checks its own bindings.
  def vouchOK(r: str, k: int): bool = ownerKey != r or rs.get(r).vouch.contains(k)

  pure def kick(R: Runner): Runner =
    if (R.live and not(R.turn) and not(freezes(R.moving)) and R.queued > 0) { ...R, turn: true, queued: R.queued - 1 } else R
  // runner.send/sendTo (runner.ts:2840-2864): steered into a running turn,
  // queued while moving (or behind others), else a turn starts.
  pure def applyMsg(R: Runner, m: int): Runner = {
    val R1 = { ...R, copy: R.copy.union(Set(m)) }
    if (R.turn) R1
    else if (freezes(R.moving) or R.queued > 0) kick({ ...R1, queued: R.queued + 1 })
    else { ...R1, turn: true }
  }
  // One more fault spent (an outcome other than the good one was picked).
  pure def spend(gg: Ghost, used: bool): Ghost = if (used) { ...gg, faults: gg.faults + 1 } else gg
  pure def markStepped(R: Runner, k: int, v: str): Runner =
    { ...R, stepped: R.stepped.set(k, R.stepped.get(k).union(Set(keyOf(v)))) }

  // ------------------------------------------------- Convex mutations (atomic)
  pure def touch(m: MoveRec, now: int): MoveRec = { ...m, updatedAt: now, listed: true }
  pure def setMove(c: Cx, k: int, m: MoveRec): Cx = { ...c, mv: c.mv.set(k, m) }
  // moveMachine.ts:186-191 end(): chunks dropped; the rehome page finds no claimed move.
  pure def endMove(c: Cx, k: int, now: int, st: str, why: str): Cx =
    setMove(c, k, { ...touch(c.mv.get(k), now), st: st, reason: why, rehomeJob: false })
  // moveFailed (convex/moves.ts:486-498): null on failed/cancelled, FAIL before the switch, else conflict.
  pure def cxFail(c: Cx, k: int, now: int): Cx =
    if (FAILABLE.contains(c.mv.get(k).st)) endMove(c, k, now, "failed", "runnerFailed") else c
  pure def failAccepted(c: Cx, k: int): bool = not(isSwitched(c.mv.get(k).st))
  // moveInfo (moves.ts:270-282; DESCRIBE moveMachine.ts:65, effect 133-136)
  pure def cxDescribe(c: Cx, k: int, now: int): (Cx, bool) = {
    val m = c.mv.get(k)
    if (m.st == "asking" and m.info) (c, true)
    else if (m.st == "asking") (setMove(c, k, { ...touch(m, now), info: true, deadline: now + ASK_T }), true)
    else (c, false)
  }
  // moveReady (moves.ts:287-302; READY guard described moveMachine.ts:66,127)
  pure def cxReady(c: Cx, k: int, now: int): (Cx, bool) = {
    val m = c.mv.get(k)
    if (m.st == "ready") (c, true)
    else if (m.st == "asking" and m.info) (setMove(c, k, { ...touch(m, now), st: "ready", deadline: now + READY_T }), true)
    else (c, false)
  }
  // moveFrozen (moves.ts:305-316; FREEZE moveMachine.ts:76,141-144)
  pure def cxFrozen(c: Cx, k: int, now: int): (Cx, bool) = {
    val m = c.mv.get(k)
    if (m.st == "packing") (c, true)
    else if (m.st == "ready") (setMove(c, k, { ...touch(m, now), st: "packing", deadline: now + FROZEN_T }), true)
    else (c, false)
  }
  // movePacked (moves.ts:343-373; PACK keeps giveUpAt, moveMachine.ts:87,145). A new
  // pack is sealed afresh, so its sha256 never matches an earlier one (line 350).
  pure def cxPacked(c: Cx, k: int, now: int, snap: Set[int], q: int): (Cx, bool) = {
    val m = c.mv.get(k)
    if (m.st == "packing")
      ({ ...setMove(c, k, { ...touch(m, now), st: "unpacking" }), bundle: c.bundle.set(k, snap), bundleQ: c.bundleQ.set(k, q) }, true)
    else (c, false)
  }
  // moveClaim (moves.ts:429-441): claimed (or handedOver, state 'claimed') answers null;
  // CLAIM from unpacking: stillOnSource -> claimed + switchThread (446-463), else failed (sourceLost).
  pure def cxClaim(c: Cx, k: int, now: int): (Cx, bool) = {
    val m = c.mv.get(k)
    if (m.st == "claimed" or m.st == "handedOver") (c, true)
    else if (m.st == "unpacking")
      if (c.threadRunner == m.src)
        ({ ...setMove(c, k, { ...touch(m, now), st: "claimed", doneAsked: false, rehomeJob: true }), threadRunner: m.dst }, true)
      else (endMove(c, k, now, "failed", "sourceLost"), true)
    else (c, false)
  }
  // moveDone (moves.ts:471-483; DONE moveMachine.ts:108,117, doneAsked effect 148-151)
  pure def cxDone(c: Cx, k: int, now: int): (Cx, bool) = {
    val m = c.mv.get(k)
    if (m.st == "done" or (m.st == "claimed" and m.doneAsked)) (c, true)
    else if (m.st == "claimed") (setMove(c, k, { ...touch(m, now), doneAsked: true }), true)
    else if (m.st == "handedOver") (endMove(c, k, now, "done", "done"), true)
    else (c, false)
  }
  // REHOMED (moveMachine.ts:109-112, 152-153)
  pure def cxRehomed(c: Cx, k: int, now: int): Cx = {
    val m = c.mv.get(k)
    if (m.doneAsked) endMove(c, k, now, "done", "done")
    else setMove(c, k, { ...touch(m, now), st: "handedOver", rehomeJob: false })
  }

  // A runner's call: (Convex after it, whether the runner saw success).
  pure def call(c: Cx, res: (Cx, bool), o: str): (Cx, bool) =
    (if (o != "notSent" and res._2) res._1 else c, o == "ok" and res._2)

  // The step's catch for a step that isn't retried (moves.ts:523-531): the move
  // is marked ended here and moveFailed sent; the step's key is done.
  // FIX (3): ended (and S unfrozen) only once moveFailed is known accepted.
  pure def errRunner(R: Runner, c: Cx, k: int, v: str, fo: str, src: bool): Runner = {
    val accepted = fo == "sent" and failAccepted(c, k)
    val endedNow = if (ENDED.contains(v) or (FIX and not(accepted))) R.ended else R.ended.union(Set(k))
    val R1 = markStepped({ ...R, ended: endedNow }, k, v)
    if (FIX and src and accepted and R.live and freezes(R.moving)) kick({ ...R1, moving: "failed" }) else R1
  }
  pure def errCx(c: Cx, k: int, v: str, now: int, fo: str): Cx =
    if (not(ENDED.contains(v)) and fo == "sent") cxFail(c, k, now) else c

  // Common guard of Moves.step for a row (moves.ts:480-499).
  def canStep(r: str, k: int, v: str): bool = {
    val R = rs.get(r)
    R.alive and R.view.get(k) == v and not(R.stepped.get(k).contains(keyOf(v)))
      and (ENDED.contains(v) or not(R.ended.contains(k)))
  }
  def isSource(r: str, k: int): bool = cx.mv.get(k).src == r
  def isTarget(r: str, k: int): bool = cx.mv.get(k).dst == r and cx.mv.get(k).src != r

  // ---------------------------------------------------------------- init
  pure val noMove: MoveRec = {
    st: "none", src: "", dst: "", info: false, doneAsked: false,
    deadline: 0, updatedAt: 0, rehomeJob: false, listed: false, reason: ""
  }
  action init = {
    nondet own = Set("S", "T", "O").oneOf()
    all {
      clock' = 0,
      ownerKey' = own,
      cx' = {
        mv: MOVES.mapBy(k => noMove), threadRunner: "S", clearing: "none",
        cmd: MSGS.mapBy(m => { st: "unsent", runner: "" }),
        lastSeen: RUNNERS.mapBy(r => 0),
        bundle: MOVES.mapBy(k => Set()), bundleQ: MOVES.mapBy(k => 0)
      },
      rs' = RUNNERS.mapBy(r => {
        alive: true, live: r == "S", copy: Set(), queued: 0, staged: Set(),
        turn: false, moving: "none", view: MOVES.mapBy(k => "none"), ended: Set(),
        stepped: MOVES.mapBy(k => Set()), placed: Set(), vouch: Set()
      }),
      g' = {
        lost: Set(), accepted: Set(), used: Set(), adopted: Set(), visibleFail: Set(),
        stolen: false, doneRetry: false, claimRetry: false, everHandedOver: false,
        srcRestartMid: false, tooSlowStaged: false, staleKept: false, faults: 0
      }
    }
  }

  // ------------------------------------------------------- environment / time
  action Tick = all {
    clock < MAX_T,
    clock' = clock + 1, ownerKey' = ownerKey, cx' = cx, rs' = rs, g' = g
  }

  // sync:heartbeat sets runners.lastSeenAt.
  action Heartbeat(r: str): bool = all {
    rs.get(r).alive, cx.lastSeen.get(r) != clock,
    cx' = { ...cx, lastSeen: cx.lastSeen.set(r, clock) },
    clock' = clock, ownerKey' = ownerKey, rs' = rs, g' = g
  }

  action Crash(r: str): bool = all {
    FAULTS.contains("crash"), rs.get(r).alive, g.faults < MAX_FAULTS,
    // The CLI goes with it; disk stays.
    rs' = rs.set(r, { ...rs.get(r), alive: false, turn: false }),
    clock' = clock, ownerKey' = ownerKey, cx' = cx, g' = spend(g, true)
  }

  // A new runner process: Moves, rt.moving and MovePreviews start empty.
  action Restart(r: str): bool = all {
    not(rs.get(r).alive),
    rs' = rs.set(r, {
      ...rs.get(r), alive: true, turn: false, moving: if (FIX) rs.get(r).moving else "none",
      view: MOVES.mapBy(k => "none"), ended: Set(), stepped: MOVES.mapBy(k => Set()),
      placed: Set(), vouch: Set()
    }),
    g' = { ...g, srcRestartMid: g.srcRestartMid or MOVES.exists(k =>
      cx.mv.get(k).src == r and Set("packing", "unpacking", "claimed", "handedOver").contains(cx.mv.get(k).st)) },
    clock' = clock, ownerKey' = ownerKey, cx' = cx
  }

  // In moves:moves (a day since its last update), or, FIX (4), asked for by
  // id by a runner still holding the thread (S live, T staged).
  def hearable(r: str, k: int): bool = {
    val m = cx.mv.get(k)
    val R = rs.get(r)
    m.listed or (FIX and ((m.src == r and R.live) or (m.dst == r and R.staged.contains(k))))
  }
  // The moves subscription delivers a snapshot (moves:moves, update()).
  def heard(r: str, k: int): str = {
    val m = cx.mv.get(k)
    val R = rs.get(r)
    val old = R.view.get(k)
    if (m.st == "none" or not(hearable(r, k)) or (m.src != r and m.dst != r)) old
    else if (not(ENDED.contains(rowView(m))) and R.ended.contains(k)) old
    else rowView(m)
  }
  // The part of a source's step that runs inside update() itself, before any
  // await (moves.ts:476 `void this.step(r)` for each row, oldest first, as
  // moves:moves sorts them, convex/moves.ts:231): unpacking/claimed only set
  // moving (moves.ts:621-624); failed/cancelled set it unless another move of
  // the thread is going (630-646; FAILED_SHOWN_MS's timer then clears it).
  // setMoving kicks the queue when it unfreezes (runner/moves.ts:811-818).
  def syncStep(r: str, R: Runner, k: int): Runner = {
    val v = R.view.get(k)
    val mine = cx.mv.get(k).src == r and not(R.stepped.get(k).contains(keyOf(v)))
    if (mine and (v == "failed" or v == "cancelled")) {
      val now = movingOf(R.view)
      val show = R.live and (now == 0 or now == k)
      markStepped(if (show) (if (freezes(R.moving)) kick({ ...R, moving: v }) else { ...R, moving: v }) else R, k, v)
    } else if (mine and (v == "unpacking" or v == "claimed") and not(R.ended.contains(k)))
      markStepped(if (R.live) { ...R, moving: v } else R, k, v)
    else R
  }
  action Hear(r: str): bool = {
    val R = rs.get(r)
    val nv = MOVES.mapBy(k => heard(r, k))
    val endedRows = MOVES.filter(k => ENDED.contains(nv.get(k)))
    val R0 = { ...R, view: nv, ended: R.ended.union(endedRows), placed: R.placed.exclude(endedRows) }
    val R1 = syncStep(r, syncStep(r, R0, 1), 2)
    all {
      R.alive,
      nv != R.view,
      rs' = rs.set(r, R1),
      clock' = clock, ownerKey' = ownerKey, cx' = cx, g' = g
    }
  }

  // A row not updated for a day leaves moves:moves (moves.ts:218-229). Only rows
  // nothing refreshes: ended, or claimed/handedOver with no done from T (a done
  // one is re-touched by the sweep every 10 minutes, moves.ts:740-744).
  action Unlist(k: int): bool = {
    val m = cx.mv.get(k)
    all {
      FAULTS.contains("unlist"), m.listed,
      ENDED.contains(m.st) or (m.st == "claimed" and not(m.doneAsked)) or m.st == "handedOver",
      cx' = setMove(cx, k, { ...m, listed: false }),
      clock' = clock, ownerKey' = ownerKey, rs' = rs, g' = g
    }
  }

  // ------------------------------------------------------------- owner / user
  action StartMove(k: int): bool = {
    val src = cx.threadRunner
    val dst = other(src)
    all {
      cx.mv.get(k).st == "none",
      k == 1 or cx.mv.get(1).st != "none",                           // slots fill in order (MOVES = {1, 2})
      ownerUp,
      // The preview: S describes (it must have the thread), T plans.
      rs.get(src).alive, rs.get(src).live, rs.get(dst).alive,
      cx.lastSeen.get(dst) == clock,                                   // moves.ts:183
      MOVES.forall(j => not(GOING.contains(cx.mv.get(j).st))),      // moves.ts:184-186
      cx' = setMove(cx, k, { st: "asking", src: src, dst: dst, info: false, doneAsked: false,
                             deadline: clock + ASK_T, updatedAt: clock, rehomeJob: false, listed: true, reason: "" }),
      rs' = RUNNERS.mapBy(x => if (x == ownerKey) { ...rs.get(x), vouch: rs.get(x).vouch.union(Set(k)) } else rs.get(x)),
      clock' = clock, ownerKey' = ownerKey, g' = g
    }
  }

  action CancelMove(k: int): bool = all {
    FAULTS.contains("cancel"),
    ownerUp,
    Set("asking", "ready", "packing").contains(cx.mv.get(k).st),
    cx' = endMove(cx, k, clock, "cancelled", "cancelled"),
    clock' = clock, ownerKey' = ownerKey, rs' = rs, g' = g
  }

  action PhoneSend(m: int): bool = all {
    not(g.used.contains(m)),
    cx' = { ...cx, cmd: cx.cmd.set(m, { st: "pending", runner: cx.threadRunner }) },
    g' = { ...g, used: g.used.union(Set(m)) },
    clock' = clock, ownerKey' = ownerKey, rs' = rs
  }

  // ------------------------------------------------------------- Convex timers
  action TimerFire(k: int): bool = {
    val m = cx.mv.get(k)
    all {
      clock >= m.deadline,
      any {
        all { m.st == "asking", cx' = endMove(cx, k, clock, "failed", "noAnswer") },
        all { m.st == "ready", cx' = endMove(cx, k, clock, "failed", "waitedTooLong") },
        all { m.st == "packing" or m.st == "unpacking", cx' = endMove(cx, k, clock, "failed", "tooSlow") },
      },
      g' = { ...g, tooSlowStaged: g.tooSlowStaged or (m.st == "unpacking" and RUNNERS.exists(x => x == m.dst and rs.get(x).staged.contains(k))) },
      clock' = clock, ownerKey' = ownerKey, rs' = rs
    }
  }

  action SweepGone(k: int): bool = {
    val m = cx.mv.get(k)
    all {
      m.st == "ready",
      RUNNERS.exists(x => x == m.src and maxi(cx.lastSeen.get(x), m.updatedAt) < clock - OFFLINE_T),
      cx' = endMove(cx, k, clock, "failed", "sourceGone"),
      clock' = clock, ownerKey' = ownerKey, rs' = rs, g' = g
    }
  }

  action SweepStuck(k: int): bool = {
    val m = cx.mv.get(k)
    all {
      m.st == "claimed", m.doneAsked, m.updatedAt < clock - STUCK_T,
      cx' = setMove(cx, k, { ...touch(m, clock), rehomeJob: true }),
      clock' = clock, ownerKey' = ownerKey, rs' = rs, g' = g
    }
  }

  // A rehomeRows page. finish: the last page (or the thread isn't T's: 628-631);
  // otherwise it stalls with T full and no room made (694-699): only the sweep runs it again.
  action RehomeRun(k: int, finish: bool): bool = {
    val m = cx.mv.get(k)
    all {
      m.rehomeJob,
      if (m.st != "claimed") all { cx' = setMove(cx, k, { ...m, rehomeJob: false }), g' = g }
      else if (cx.threadRunner != m.dst or finish) all {
        cx' = cxRehomed(cx, k, clock),
        g' = { ...g, everHandedOver: g.everHandedOver or not(m.doneAsked) }
      }
      else all { cx' = setMove(cx, k, { ...m, rehomeJob: false }), g' = g },
      clock' = clock, ownerKey' = ownerKey, rs' = rs
    }
  }

  // ------------------------------------------------------------- messages, turns
  action TakeCommand(r: str, m: int): bool = {
    val c = cx.cmd.get(m)
    val R = rs.get(r)
    val failed = { ...cx, cmd: cx.cmd.set(m, { ...c, st: "failed" }) }
    all {
      R.alive, c.st == "pending", c.runner == r,
      if (cx.threadRunner != r or not(R.live) or refusesMsg(R)) all {
        // THREAD_ELSEWHERE, or the runner's apply throws (no thread / busy): the phone shows it failed.
        cx' = failed, rs' = rs, g' = { ...g, visibleFail: g.visibleFail.union(Set(m)) }
      } else all {
        cx' = { ...cx, cmd: cx.cmd.set(m, { ...c, st: "done" }) },
        rs' = rs.set(r, applyMsg(R, m)),
        g' = { ...g, accepted: g.accepted.union(Set(m)) }
      },
      clock' = clock, ownerKey' = ownerKey
    }
  }

  // A schedule to the thread fires on the runner that has it.
  action ScheduleFire(r: str, m: int): bool = {
    val R = rs.get(r)
    all {
      R.alive, R.live, not(g.used.contains(m)), not(schedFrozen(R.moving)),
      rs' = rs.set(r, applyMsg(R, m)),
      g' = { ...g, used: g.used.union(Set(m)), accepted: g.accepted.union(Set(m)) },
      clock' = clock, ownerKey' = ownerKey, cx' = cx
    }
  }

  action EndTurn(r: str): bool = all {
    rs.get(r).alive, rs.get(r).turn,
    rs' = rs.set(r, kick({ ...rs.get(r), turn: false })),
    clock' = clock, ownerKey' = ownerKey, cx' = cx, g' = g
  }

  // The owner key's sync flush writes the thread's row while its runner still
  // has it and its view doesn't say it moved away. Another runner's row is a
  // takeover (transfer): its rows are cleared, then the row is the owner's.
  // fits: clearRows got through them all in this mutation.
  action OwnerWrite(r: str, fits: bool): bool = {
    val R = rs.get(r)
    all {
      ownerKey == r, R.alive, R.live, not(gone(r)),
      cx.threadRunner != r, cx.clearing != "clearing",
      not(FIX and rightful(cx) != r),
      if (cx.clearing == "awaitingOwner" or fits)
        cx' = { ...cx, threadRunner: r, clearing: "none" }
      else
        cx' = { ...cx, clearing: "clearing" },
      g' = { ...g, stolen: true },
      clock' = clock, ownerKey' = ownerKey, rs' = rs
    }
  }

  action DrainClear = all {
    cx.clearing == "clearing",
    cx' = { ...cx, clearing: "awaitingOwner" },
    clock' = clock, ownerKey' = ownerKey, rs' = rs, g' = g
  }

  // ------------------------------------------------------------- S's steps
  action S_Asking(r: str, k: int, o: str, fo: str): bool = {
    val R = rs.get(r)
    val R1 = if (R.live) { ...R, moving: "asking" } else R
    val res = call(cx, cxDescribe(cx, k, clock), o)
    all {
      canStep(r, k, "asking"), isSource(r, k),
      if (R.live and res._2) all { cx' = res._1, rs' = rs.set(r, markStepped(R1, k, "asking")) }
      else if (R.live) all {
        cx' = errCx(res._1, k, "asking", clock, fo), rs' = rs.set(r, errRunner(R1, res._1, k, "asking", fo, true))
      }
      // describe() finds no thread: throws before any call.
      else all { cx' = errCx(cx, k, "asking", clock, fo), rs' = rs.set(r, errRunner(R, cx, k, "asking", fo, true)) },
      clock' = clock, ownerKey' = ownerKey, g' = spend(g, o != "ok" or fo != "sent")
    }
  }

  action S_Ready(r: str, k: int, o: str, fo: str): bool = {
    val R = rs.get(r)
    val R1 = if (R.live) { ...R, moving: "ready" } else R
    val res = call(cx, cxFrozen(cx, k, clock), o)
    all {
      canStep(r, k, "ready"), isSource(r, k),
      // Not idle (moveIdle false, also with no thread): Waiting, looked at again.
      if (not(R.live) or R.turn) all { R1 != R, cx' = cx, rs' = rs.set(r, R1) }
      else if (res._2) all { cx' = res._1, rs' = rs.set(r, markStepped(R1, k, "ready")) }
      else all { cx' = errCx(res._1, k, "ready", clock, fo), rs' = rs.set(r, errRunner(R1, res._1, k, "ready", fo, true)) },
      clock' = clock, ownerKey' = ownerKey, g' = spend(g, o != "ok" or fo != "sent")
    }
  }

  action S_Packing(r: str, k: int, o: str, fo: str): bool = {
    val R = rs.get(r)
    // setMoving, then pack: the CLI is released (a running turn stops), the folder read.
    val R1 = { ...R, moving: "packing", turn: false }
    val res = call(cx, cxPacked(cx, k, clock, R.copy, R.queued), o)
    all {
      canStep(r, k, "packing"), isSource(r, k),
      if (not(R.live)) all { cx' = errCx(cx, k, "packing", clock, fo), rs' = rs.set(r, errRunner(R, cx, k, "packing", fo, true)) }
      else if (res._2) all { cx' = res._1, rs' = rs.set(r, markStepped(R1, k, "packing")) }
      else all { cx' = errCx(res._1, k, "packing", clock, fo), rs' = rs.set(r, errRunner(R1, res._1, k, "packing", fo, true)) },
      clock' = clock, ownerKey' = ownerKey, g' = spend(g, o != "ok" or fo != "sent")
    }
  }

  // S's unpacking/claimed steps (moves.ts:621-624) run inside Hear (syncStep).

  // putAwayOk false: putAwayMoved threw (fs, letGo): caught, the key is done (moves.ts:523-531).
  action S_Done(r: str, k: int, putAwayOk: bool): bool = {
    val R = rs.get(r)
    val doIt = R.live and viewLastSwitched(R.view) == k and putAwayOk
    all {
      canStep(r, k, "done"), isSource(r, k), FAULTS.contains("lossy") or putAwayOk,
      rs' = rs.set(r, markStepped(if (doIt) { ...R, live: false, turn: false, copy: Set(), queued: 0, moving: "none" } else R, k, "done")),
      g' = if (doIt) { ...g, lost: g.lost.union(R.copy.exclude(cx.bundle.get(k))) } else spend(g, not(putAwayOk)),
      clock' = clock, ownerKey' = ownerKey, cx' = cx
    }
  }

  // S's failed/cancelled steps (moves.ts:630-646) run inside Hear (syncStep).

  // ------------------------------------------------------------- T's steps
  action T_Asking(r: str, k: int, o: str, fo: str): bool = {
    val R = rs.get(r)
    val res = call(cx, cxReady(cx, k, clock), o)
    all {
      canStep(r, k, "askingI"), isTarget(r, k),
      // plan problem or a binding this owner runner didn't hand out: throws, no call (o = notSent).
      if (vouchOK(r, k) and res._2) all { cx' = res._1, rs' = rs.set(r, markStepped(R, k, "askingI")) }
      else {
        val c1 = if (vouchOK(r, k)) res._1 else cx
        all { cx' = errCx(c1, k, "askingI", clock, fo), rs' = rs.set(r, errRunner(R, c1, k, "askingI", fo, false)) }
      },
      clock' = clock, ownerKey' = ownerKey, g' = spend(g, o != "ok" or fo != "sent")
    }
  }

  // movePlaced (runner/moves.ts:1219-1230) and the owner's vouch (moves.ts:669).
  def resumed(r: str, k: int): bool = {
    val R = rs.get(r)
    not(R.placed.contains(k)) and R.staged.contains(k) and not(R.live) and vouchOK(r, k)
  }

  // Plan again, moveChunks, download, place: ok false = any of them threw.
  action T_Place(r: str, k: int, ok: bool, fo: str): bool = {
    val R = rs.get(r)
    val chunks = Set("unpacking", "claimed", "handedOver").contains(cx.mv.get(k).st)
    all {
      canStep(r, k, "unpacking"), isTarget(r, k),
      not(R.placed.contains(k)), not(resumed(r, k)), FAULTS.contains("lossy") or ok,
      if (ok and vouchOK(r, k) and chunks)
        all { cx' = cx, rs' = rs.set(r, { ...R, staged: R.staged.union(Set(k)), placed: R.placed.union(Set(k)) }) }
      // placeMove undoes what it made before it throws (runner/moves.ts:1203-1206).
      else all { cx' = errCx(cx, k, "unpacking", clock, fo), rs' = rs.set(r, errRunner(R, cx, k, "unpacking", fo, false)) },
      clock' = clock, ownerKey' = ownerKey, g' = spend(g, not(ok) or fo != "sent")
    }
  }

  // The claim, right after placing or asked again (retry 518-521): never fails the move.
  action T_Claim(r: str, k: int, o: str): bool = {
    val R = rs.get(r)
    val R1 = { ...R, placed: R.placed.union(Set(k)) }
    val res = call(cx, cxClaim(cx, k, clock), o)
    all {
      canStep(r, k, "unpacking"), isTarget(r, k),
      R.placed.contains(k) or resumed(r, k),
      cx' = res._1,
      rs' = rs.set(r, if (res._2) markStepped(R1, k, "unpacking") else R1),
      g' = { ...spend(g, o != "ok"), claimRetry: g.claimRetry or isSwitched(cx.mv.get(k).st) },
      clock' = clock, ownerKey' = ownerKey
    }
  }

  // adopt (idempotent) then moveDone; anything failing is asked again.
  action T_Adopt(r: str, k: int, o: str): bool = {
    val R = rs.get(r)
    val st = R.staged.contains(k)
    // adoptMoved: the staging folder goes live; with a live copy already here
    // (dest exists), adopt() keeps that one and the staging folder is deleted.
    val R1 = if (st and not(R.live))
               kick({ ...R, live: true, copy: cx.bundle.get(k), queued: cx.bundleQ.get(k), turn: false, moving: "none", staged: R.staged.exclude(Set(k)) })
             else if (st) { ...R, staged: R.staged.exclude(Set(k)) }
             else R
    val res = call(cx, cxDone(cx, k, clock), o)
    all {
      canStep(r, k, "claimed"), isTarget(r, k),
      cx' = res._1,
      rs' = rs.set(r, if (res._2) markStepped(R1, k, "claimed") else R1),
      g' = { ...spend(g, o != "ok"),
        adopted: if (st) g.adopted.union(Set(k)) else g.adopted,
        staleKept: g.staleKept or (st and R.live),
        lost: if (st and R.live) g.lost.union(cx.bundle.get(k).exclude(R.copy)) else g.lost,
        doneRetry: g.doneRetry or cx.mv.get(k).doneAsked or cx.mv.get(k).st == "done" },
      clock' = clock, ownerKey' = ownerKey
    }
  }

  action T_Ended(r: str, k: int): bool = {
    val R = rs.get(r)
    val v = R.view.get(k)
    all {
      v == "failed" or v == "cancelled",
      canStep(r, k, v), isTarget(r, k),
      rs' = rs.set(r, markStepped({ ...R, staged: R.staged.exclude(Set(k)) }, k, v)),
      clock' = clock, ownerKey' = ownerKey, cx' = cx, g' = g
    }
  }

  // ---------------------------------------------------------------- step
  action step = {
    nondet r = RUNNERS.oneOf()
    nondet k = MOVES.oneOf()
    nondet m = MSGS.oneOf()
    val budget = g.faults < MAX_FAULTS
    nondet o = (if (budget) CALL else Set("ok")).oneOf()
    nondet fo = (if (budget) FAILCALL else Set("sent")).oneOf()
    nondet b = Set(true, false).oneOf()
    nondet ok = (if (budget and FAULTS.contains("lossy")) Set(true, false) else Set(true)).oneOf()
    any {
      Tick, Heartbeat(r), Hear(r), Crash(r), Restart(r), Unlist(k),
      StartMove(k), CancelMove(k), PhoneSend(m),
      TimerFire(k), SweepGone(k), SweepStuck(k), RehomeRun(k, b),
      TakeCommand(r, m), ScheduleFire(r, m), EndTurn(r), OwnerWrite(r, b), DrainClear,
      S_Asking(r, k, o, fo), S_Ready(r, k, o, fo), S_Packing(r, k, o, fo), S_Done(r, k, ok),
      T_Asking(r, k, o, fo), T_Place(r, k, ok, fo), T_Claim(r, k, o), T_Adopt(r, k, o), T_Ended(r, k),
    }
  }

  // For simulation only: the same actions without the clock, sweeps, owner
  // writes and unlisting, so random walks reach late phases. Every step it
  // takes is one `step` can take, so what it finds is a trace of the model.
  action stepFocus = {
    nondet r = RUNNERS.oneOf()
    nondet k = MOVES.oneOf()
    nondet m = MSGS.oneOf()
    val budget = g.faults < MAX_FAULTS
    nondet o = (if (budget) CALL else Set("ok")).oneOf()
    nondet fo = (if (budget) FAILCALL else Set("sent")).oneOf()
    nondet b = Set(true, false).oneOf()
    nondet ok = (if (budget and FAULTS.contains("lossy")) Set(true, false) else Set(true)).oneOf()
    any {
      Hear(r), Crash(r), Restart(r), StartMove(k), PhoneSend(m), RehomeRun(k, b),
      TakeCommand(r, m), ScheduleFire(r, m), EndTurn(r),
      S_Asking(r, k, o, fo), S_Ready(r, k, o, fo), S_Packing(r, k, o, fo), S_Done(r, k, ok),
      T_Asking(r, k, o, fo), T_Place(r, k, ok, fo), T_Claim(r, k, o), T_Adopt(r, k, o), T_Ended(r, k),
    }
  }

  // For simulation only, directed: S restarts while its move is packed, and
  // doesn't hear its moves again until T has adopted (the window after a
  // restart before the first moves:moves snapshot). Each disjunct is one of
  // `step`'s actions with an extra guard, so its traces are the model's.
  action stepRestartRace = {
    nondet r = RUNNERS.oneOf()
    nondet m = MSGS.oneOf()
    any {
      StartMove(1),
      all { r == "T" or not(g.srcRestartMid) or rs.get("T").live, Hear(r) },
      S_Asking(r, 1, "ok", "sent"), S_Ready(r, 1, "ok", "sent"), S_Packing(r, 1, "ok", "sent"),
      all { r == "S", cx.mv.get(1).st == "unpacking" or cx.mv.get(1).st == "claimed", Crash(r) },
      Restart(r),
      T_Asking(r, 1, "ok", "sent"), T_Place(r, 1, true, "sent"), T_Claim(r, 1, "ok"), T_Adopt(r, 1, "ok"),
      PhoneSend(m), TakeCommand(r, m), ScheduleFire(r, m), EndTurn(r), RehomeRun(1, true), S_Done(r, 1, true),
    }
  }

  // For simulation only, directed: S waits at ready behind a turn while its
  // Mac sleeps; the move fails (SOURCE_GONE) and drops out of moves:moves
  // before S hears it. Same rule as above: only `step`'s actions, more guards.
  action stepAsleep = {
    nondet r = RUNNERS.oneOf()
    nondet m = MSGS.oneOf()
    any {
      StartMove(1), Tick, SweepGone(1), Unlist(1),
      all { r == "T" or cx.mv.get(1).st != "failed" or not(cx.mv.get(1).listed), Hear(r) },
      S_Asking(r, 1, "ok", "sent"), T_Asking(r, 1, "ok", "sent"), S_Ready(r, 1, "ok", "sent"),
      PhoneSend(m), TakeCommand(r, m),
      all { not(cx.mv.get(1).listed), EndTurn(r) },
    }
  }

  // For simulation only, directed: S goes down once it has packed and stays
  // away for over a day, the move finishes and its row drops out of
  // moves:moves, then S comes back. Only `step`'s actions, more guards.
  action stepLongAway = {
    nondet r = RUNNERS.oneOf()
    any {
      StartMove(1), Hear(r), Unlist(1),
      S_Asking(r, 1, "ok", "sent"), S_Ready(r, 1, "ok", "sent"), S_Packing(r, 1, "ok", "sent"),
      all { r == "S", cx.mv.get(1).st == "unpacking", Crash(r) },
      all { not(cx.mv.get(1).listed), Restart(r) },
      T_Asking(r, 1, "ok", "sent"), T_Place(r, 1, true, "sent"), T_Claim(r, 1, "ok"), T_Adopt(r, 1, "ok"),
      RehomeRun(1, true), OwnerWrite(r, true),
    }
  }

  // ---------------------------------------------------------------- invariants
  // Never two runners running turns on the thread at once.
  val inv_NoSplitBrainTurns = not(rs.get("S").turn and rs.get("T").turn)

  // A turn runs only on the runner that should have the thread, and not on S
  // once it has packed (its work wouldn't reach T).
  def packedAway(r: str): bool = MOVES.exists(k => cx.mv.get(k).src == r and cx.mv.get(k).st == "unpacking")
  val inv_NoTurnOffHolder = RUNNERS.forall(r => rs.get(r).turn implies (r == rightful(cx) and not(packedAway(r))))

  // Never two live copies that could both start a turn.
  val inv_NoTwoActiveCopies = not(RUNNERS.forall(r => rs.get(r).alive and rs.get(r).live and not(freezes(rs.get(r).moving))))

  // A message the phone saw delivered (or a schedule sent) is never put away with S's copy.
  val inv_NoLostMessage = g.lost == Set()

  // Every accepted message is in the copy of the runner that should have the
  // thread (or in the bundle staged there before it adopts).
  def holderHas(m: int): bool = {
    val h = rightful(cx)
    val ls = latestSwitched(cx)
    val sm = switchedMove(cx, ls)
    rs.get(h).copy.contains(m)
      or (ls > 0 and (sm.st == "claimed" or sm.st == "handedOver")
          and rs.get(h).staged.contains(ls) and switchedBundle(cx, ls).contains(m))
  }
  val inv_AcceptedReachHolder = g.accepted.forall(m => holderHas(m))

  // The backend's record of who has the thread is the runner that does.
  val inv_ConvexOwnerIsHolder = cx.threadRunner == rightful(cx)

  // A moved thread's mirrored rows are never cleared by a takeover.
  val inv_MirrorIntact = cx.clearing == "none" and not(g.stolen)

  // T adopts only a switched move, and a move is done only once T adopted it.
  val inv_AdoptOnlySwitched = g.adopted.forall(k => isSwitched(cx.mv.get(k).st))
  val inv_DoneOnlyAfterAdopt = MOVES.forall(k => cx.mv.get(k).st == "done" implies g.adopted.contains(k))

  // The runner that should have the thread has it (live, or staged to adopt).
  val inv_HolderHasThread = {
    val h = rightful(cx)
    val ls = latestSwitched(cx)
    val sm = switchedMove(cx, ls)
    rs.get(h).live or (ls > 0 and (sm.st == "claimed" or sm.st == "handedOver") and rs.get(h).staged.contains(ls))
  }

  // Not frozen for good: frozen with no move going, nothing left to hear and no step left to take.
  def stuckFrozen(r: str): bool = {
    val R = rs.get(r)
    R.alive and R.live and freezes(R.moving)
      and MOVES.forall(k => not(GOING.contains(cx.mv.get(k).st)))
      and MOVES.forall(k => {
        val m = cx.mv.get(k)
        (m.st != "none" and hearable(r, k) and (m.src == r or m.dst == r)) implies R.view.get(k) == rowView(m)
      })
      and MOVES.forall(k => {
        val v = R.view.get(k)
        v == "none" or R.stepped.get(k).contains(keyOf(v)) or (R.ended.contains(k) and not(ENDED.contains(v)))
      })
  }
  val inv_NotFrozenForGood = RUNNERS.forall(r => not(stuckFrozen(r)))

  // A move's adopt never keeps a stale live copy over the moved one.
  val inv_NoStaleAdopt = not(g.staleKept)

  val inv_All = and {
    inv_NoSplitBrainTurns, inv_NoTurnOffHolder, inv_NoTwoActiveCopies, inv_NoLostMessage,
    inv_AcceptedReachHolder, inv_ConvexOwnerIsHolder, inv_MirrorIntact, inv_AdoptOnlySwitched,
    inv_DoneOnlyAfterAdopt, inv_HolderHasThread, inv_NotFrozenForGood, inv_NoStaleAdopt
  }

  // ---------------------------------------------------------------- witnesses
  // Each should be violated by a short simulation: the model reaches it.
  def reached(s: str): bool = MOVES.exists(k => cx.mv.get(k).st == s)
  val witness_Ready = not(reached("ready"))
  val witness_Packing = not(reached("packing"))
  val witness_Unpacking = not(reached("unpacking"))
  val witness_Claimed = not(reached("claimed"))
  val witness_Done = not(MOVES.exists(k => cx.mv.get(k).st == "done"))
  val witness_MovedBack = not(MOVES.exists(k => cx.mv.get(k).st == "done" and cx.mv.get(k).src == "T"))
  val witness_Expired = not(MOVES.exists(k => Set("noAnswer", "waitedTooLong", "tooSlow", "sourceGone").contains(cx.mv.get(k).reason)))
  val witness_SourceGone = not(MOVES.exists(k => cx.mv.get(k).reason == "sourceGone"))
  val witness_TooSlowAfterPlace = not(g.tooSlowStaged)
  val witness_Cancelled = not(MOVES.exists(k => cx.mv.get(k).st == "cancelled"))
  val witness_DoneRetried = not(g.doneRetry)
  val witness_ClaimRetried = not(g.claimRetry)
  val witness_HandedOver = not(g.everHandedOver)
  val witness_MessageMoved = not(MOVES.exists(k => g.adopted.contains(k) and cx.bundle.get(k) != Set()))
  val witness_SourceRestartMidMove = not(g.srcRestartMid)
  val witness_SecondMove = not(cx.mv.get(2).st != "none")
}

// The code as it is, every fault: what to verify.
module threadMovesMain {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = false,
                     FAULTS = Set("lossy", "crash", "cancel", "unlist"), MAX_FAULTS = 3).*
}

// Smaller, for TLC: one message, a shorter clock.
module threadMovesSmall {
  import threadMoves(MAX_T = 7, NMSG = 1, READY_T = 7, FIX = false,
                     FAULTS = Set("lossy", "crash", "cancel", "unlist"), MAX_FAULTS = 2).*
}

// With the three fixes (header, FIX), every fault.
module threadMovesFixed {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = true,
                     FAULTS = Set("lossy", "crash", "cancel", "unlist"), MAX_FAULTS = 3).*
}

// For simulation only: the same code with some faults off, so random walks
// get deep enough (with all on, they rarely get past ready).
module threadMovesHappy {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = false, FAULTS = Set(), MAX_FAULTS = 0).*
}
module threadMovesCrash {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = false, FAULTS = Set("crash"), MAX_FAULTS = 8).*
}
module threadMovesLossy {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = false, FAULTS = Set("lossy"), MAX_FAULTS = 2).*
}
module threadMovesAway {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = false, FAULTS = Set("unlist", "cancel"), MAX_FAULTS = 0).*
}
module threadMovesFixedCrash {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = true, FAULTS = Set("crash"), MAX_FAULTS = 8).*
}
module threadMovesFixedLossy {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = true, FAULTS = Set("lossy", "unlist"), MAX_FAULTS = 2).*
}
module threadMovesFixedHappy {
  import threadMoves(MAX_T = 10, NMSG = 2, READY_T = 8, FIX = true, FAULTS = Set(), MAX_FAULTS = 0).*
}
