// -*- mode: Bluespec; -*-
/*
 * Threadbear: cross-runner commands, as implemented (worktree slot-59,
 * 4 Dec 2026). Notes: spec/notes/commands-requests.md. Requests:
 * spec/runner-requests.qnt.
 *
 * Module `commands` (--main=commands): a `commands` row from the
 * phone/website/main Mac, taken, applied and finished by its runner's
 * process(es). Untimed: the 3-hour lease and 14-day expiry are Convex events
 * that may fire at any point (a Mac can sleep for hours at any await), which
 * over-approximates them soundly. Steps: `step` (verification), `stepSim`
 * (faults on 1 step in 5, for `quint run --step=stepSim`; same reachable
 * states). No action-name variable: use `quint run --mbt` to see actions.
 *
 * Bounds: 2 commands for one thread, 2 runner processes of the owning runner
 * (old/new across a restart), attempt ids 1..4, finish retried once
 * (FINISH_TRIES = 60 abstracted).
 *
 * Action -> code (more in the notes):
 *   PhoneQueue    convex/phone.ts:1676-1686 queue, machines.ts:54-60, relay.ts:415-451
 *   PhoneCancel   convex/phone.ts:972-985, commandMachine.ts:59
 *   Expire        commandMachine.ts:56,61-62, sync.ts:4208-4212
 *   Lapse         commandMachine.ts:67,71-72, sync.ts:3702-3722, crons.ts:12
 *   MoveThread    convex/moves.ts:429-441,457 (threads.runnerId := T)
 *   Push          runner sync.ts:5866-5907 (pendingCommands subscription -> takeCommands), command-intake.ts:76-86
 *   Heartbeat     runner sync.ts:5394-5404, 6026-6035; command-intake.ts:265-282
 *   TakeAndRun    runner sync.ts:5910-5952 (inOrder 5991-6002); convex sync.ts:3587-3621
 *   Apply         runner sync.ts:5954-5986
 *   FinishCall    runner sync.ts:6006-6022, command-intake.ts:174-238; convex sync.ts:3634-3688
 *   ProcStop      runner main.ts:2716 (drain) -> sync.ts:2311-2317
 *   ProcCrash/Start  process exit / new release (all of CommandIntake is in memory)
 */

module commands {

  pure val CMDS = Set(1, 2)          // two commands for the same thread, 1 queued before 2
  pure val PROCS = Set("P1", "P2")   // the owning runner's old and new process
  pure val MAX_ATT = 4               // attempt ids 1..MAX_ATT, 0 = none
  pure val MAX_TRIES = 1             // FINISH_TRIES (60) abstracted: dropped on the 2nd failure

  // Convex row: st in none|pending|taken|done|failed|lapsed ("lapsed" reads as "failed")
  type Row = { st: str, att: int, how: str }
  // status in notStarted|live|stopped|dead; chain = the thread's inOrder queue; cur = the
  // command whose takeAndRun (take, apply, first finish) is in progress
  type Proc = { status: str, heard: bool, chain: List[int], cur: int }
  // phase in absent|taking|retryTake|running|finishing|retryFinish (command-intake.ts:24-30)
  type Entry = { phase: str, att: int, retried: bool, tries: int, ok: bool }
  type Seen = { takeLost: bool, retriedTakeWon: bool, finishLost: bool, finishDropped: bool, stalePush: bool }

  // ---- Convex
  var cmd: int -> Row
  var owner: str                     // threads.runnerId of the commands' thread
  // ---- the owning runner's processes (all in memory)
  var procs: str -> Proc
  var intake: (str, int) -> Entry
  var nextAtt: int
  // ---- ghosts
  var applied: int -> int            // successful applications (ok = true)
  var appliedElsewhere: int -> bool  // applied while the thread was another runner's
  var applySeq: List[int]
  var wasLapsed: int -> bool
  var seen: Seen

  pure val ABSENT: Entry = { phase: "absent", att: 0, retried: false, tries: 0, ok: true }
  pure val TAKING: Entry = { phase: "taking", att: 0, retried: false, tries: 0, ok: true }

  def entry(p: str, c: int): Entry = if (CMDS.contains(c)) intake.get((p, c)) else ABSENT

  action init = all {
    cmd' = CMDS.mapBy(c => { st: "none", att: 0, how: "" }),
    owner' = "R1",
    procs' = Map("P1" -> { status: "live", heard: false, chain: List(), cur: 0 },
                 "P2" -> { status: "notStarted", heard: false, chain: List(), cur: 0 }),
    intake' = tuples(PROCS, CMDS).mapBy(k => ABSENT),
    nextAtt' = 0,
    applied' = CMDS.mapBy(c => 0),
    appliedElsewhere' = CMDS.mapBy(c => false),
    applySeq' = List(),
    wasLapsed' = CMDS.mapBy(c => false),
    seen' = { takeLost: false, retriedTakeWon: false, finishLost: false, finishDropped: false, stalePush: false },
  }

  action keepConvex = all { cmd' = cmd, owner' = owner }
  action keepRunner = all { procs' = procs, intake' = intake, nextAtt' = nextAtt }
  action keepApplied = all { applied' = applied, appliedElsewhere' = appliedElsewhere, applySeq' = applySeq }

  // ------------------------------------------------ senders and Convex timers

  // The phone (phone.ts:942 queue(ctx, t.runnerId, ...)) or the main Mac
  // (relay.ts:428-433, the thread's runner) queues for the thread's runner now.
  action PhoneQueue(c: int): bool = all {
    cmd.get(c).st == "none",
    c == 1 or cmd.get(1).st != "none",
    owner == "R1",
    cmd' = cmd.set(c, { st: "pending", att: 0, how: "" }),
    owner' = owner,
    keepRunner, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // phone.ts:972-985: only a pending one (CANCEL, commandMachine.ts:59).
  action PhoneCancel(c: int): bool = all {
    cmd.get(c).st == "pending",
    cmd' = cmd.set(c, { st: "failed", att: 0, how: "cancelled" }),
    owner' = owner,
    keepRunner, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // 14 days pending (EXPIRED timer commandMachine.ts:56,61; sweep sync.ts:4208-4212).
  action Expire(c: int): bool = all {
    cmd.get(c).st == "pending",
    cmd' = cmd.set(c, { st: "failed", att: 0, how: "expired" }),
    owner' = owner,
    keepRunner, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // 3 hours taken (LEASE_LAPSED commandMachine.ts:67,71; cron sync.ts:3702-3722).
  // Never handed out again; a late FINISH still settles it (commandMachine.ts:77).
  action Lapse(c: int): bool = all {
    cmd.get(c).st == "taken",
    cmd' = cmd.set(c, cmd.get(c).with("st", "lapsed")),
    owner' = owner,
    keepRunner, keepApplied, wasLapsed' = wasLapsed.set(c, true), seen' = seen,
  }

  // moves.ts:457 switchThread (in moveClaim): the thread is R2's from now on.
  action MoveThread: bool = all {
    owner == "R1",
    owner' = "R2", cmd' = cmd,
    keepRunner, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // ------------------------------------------------ runner processes

  action ProcStart(p: str): bool = all {
    procs.get(p).status == "notStarted",
    procs' = procs.set(p, { status: "live", heard: false, chain: List(), cur: 0 }),
    intake' = intake, nextAtt' = nextAtt,
    keepConvex, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // Draining (main.ts:2716 void sync.stop(); sync.ts:2313 running = false):
  // no more pushes, heartbeats or takes; work already past its take goes on.
  action ProcStop(p: str): bool = all {
    procs.get(p).status == "live",
    procs' = procs.set(p, procs.get(p).with("status", "stopped")),
    intake' = intake, nextAtt' = nextAtt,
    keepConvex, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // The process exits or crashes: CommandIntake is in memory only (sync.ts:2083).
  action ProcCrash(p: str): bool = all {
    Set("live", "stopped").contains(procs.get(p).status),
    procs' = procs.set(p, { status: "dead", heard: false, chain: List(), cur: 0 }),
    intake' = CMDS.fold(intake, (m, c) => m.set((p, c), ABSENT)),
    nextAtt' = nextAtt,
    keepConvex, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
  }

  // enter(): absent | retryTake -> taking, appended to the thread's inOrder chain
  // (command-intake.ts:76-86, sync.ts:5897-5904).
  pure def enterOne(m: (str, int) -> Entry, ch: List[int], p: str, c: int): ((str, int) -> Entry, List[int]) = {
    val e = m.get((p, c))
    if (e.phase == "absent") (m.set((p, c), TAKING), ch.append(c))
    else if (e.phase == "retryTake") (m.set((p, c), e.with("phase", "taking").with("retried", true)), ch.append(c))
    else (m, ch)
  }

  // sync:pendingCommands delivers a list (sync.ts:5868-5875). Over-approximated:
  // any commands that have ever been pending (a push can trail the runner's own
  // HTTP mutations, which go by another connection), oldest first.
  action Push(p: str): bool = {
    nondet which = Set(Set(1), Set(2), Set(1, 2)).oneOf()
    val pr = procs.get(p)
    val r1 = if (which.contains(1)) enterOne(intake, pr.chain, p, 1) else (intake, pr.chain)
    val r2 = if (which.contains(2)) enterOne(r1._1, r1._2, p, 2) else r1
    all {
      pr.status == "live",
      which.forall(c => cmd.get(c).st != "none"),
      r2._2 != pr.chain,
      procs' = procs.set(p, pr.with("chain", r2._2)),
      intake' = r2._1, nextAtt' = nextAtt,
      keepConvex, keepApplied, wasLapsed' = wasLapsed,
      seen' = seen.with("stalePush", seen.stalePush or which.exists(c => cmd.get(c).st != "pending")),
    }
  }

  // A heartbeat that got through (sync.ts:5394-5404): backendHeard, then
  // retryCommands (6026-6035): retryFinish -> finishing, retryTake -> taking.
  action Heartbeat(p: str): bool = {
    val pr = procs.get(p)
    val m1 = CMDS.fold(intake, (m, c) => if (m.get((p, c)).phase == "retryFinish") m.set((p, c), m.get((p, c)).with("phase", "finishing")) else m)
    val r1 = if (m1.get((p, 1)).phase == "retryTake") enterOne(m1, pr.chain, p, 1) else (m1, pr.chain)
    val r2 = if (r1._1.get((p, 2)).phase == "retryTake") enterOne(r1._1, r1._2, p, 2) else r1
    all {
      pr.status == "live",
      not(pr.heard) or r2._1 != intake,
      procs' = procs.set(p, pr.with("heard", true).with("chain", r2._2)),
      intake' = r2._1, nextAtt' = nextAtt,
      keepConvex, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
    }
  }

  def hasEarlierRetryTake(p: str, c: int): bool =
    CMDS.exists(d => d < c and (entry(p, d).phase == "retryTake" or (entry(p, d).phase == "taking" and entry(p, d).retried)))

  // The chain's head runs takeAndRun (sync.ts:5910-5952). The take is one
  // mutation (convex sync.ts:3587-3621); `out`: the runner hears the answer
  // ("ok"), it committed but the answer was lost ("lost": POST timeout,
  // dropped connection, sync.ts:1008-1040), or it never reached Convex.
  action TakeAndRun(p: str): bool = {
    val pr = procs.get(p)
    val c = if (pr.chain.length() > 0) pr.chain.head() else 0
    val rest = if (pr.chain.length() > 0) pr.chain.tail() else List()
    val e = entry(p, c)
    val fresh = e.att == 0
    val att = if (fresh) nextAtt + 1 else e.att
    val row = if (c == 0) { st: "none", att: 0, how: "" } else cmd.get(c)
    // convex sync.ts:3597-3600 (taken + attempt: sameAttempt, commandMachine.ts:69,87),
    // 3601 (not pending: false), 3606-3616 (THREAD_ELSEWHERE), 3619 (TAKE).
    val res = if (row.st == "taken") row.att == att else if (row.st != "pending") false else owner == "R1"
    val newRow = if (row.st == "pending" and owner != "R1") { st: "failed", att: 0, how: "elsewhere" }
                 else if (row.st == "pending") { st: "taken", att: att, how: "" }
                 else row
    nondet out = Set("ok", "lost", "notSent").oneOf()
    all {
      pr.cur == 0,
      c != 0,
      pr.status != "dead",
      if (pr.status != "live") all {
        // !this.running: abandonInProgress (sync.ts:5911-5914)
        intake' = intake.set((p, c), ABSENT),
        procs' = procs.set(p, pr.with("chain", rest)),
        nextAtt' = nextAtt, keepConvex, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
      } else if (hasEarlierRetryTake(p, c) or not(pr.heard)) all {
        // deferTake (sync.ts:5917-5928, command-intake.ts:106-114)
        intake' = intake.set((p, c), e.with("phase", "retryTake").with("retried", false)),
        procs' = procs.set(p, pr.with("chain", rest)),
        nextAtt' = nextAtt, keepConvex, keepApplied, wasLapsed' = wasLapsed, seen' = seen,
      } else all {
        not(fresh) or nextAtt < MAX_ATT,
        cmd' = if (out == "notSent") cmd else cmd.set(c, newRow),
        owner' = owner,
        nextAtt' = if (fresh) nextAtt + 1 else nextAtt,
        // takeFailed (transient) keeps the attempt; takeResolved (command-intake.ts:135-158)
        intake' = if (out != "ok") intake.set((p, c), { phase: "retryTake", att: att, retried: false, tries: 0, ok: true })
                  else if (res) intake.set((p, c), { phase: "running", att: 0, retried: false, tries: 0, ok: true })
                  else intake.set((p, c), ABSENT),
        procs' = procs.set(p, pr.with("chain", rest).with("cur", if (out == "ok" and res) c else 0)),
        keepApplied, wasLapsed' = wasLapsed,
        seen' = seen.with("takeLost", seen.takeLost or (out == "lost" and res))
                    .with("retriedTakeWon", seen.retriedTakeWon or (out == "ok" and res and row.st == "taken")),
      },
    }
  }

  // runTaken (sync.ts:5954-5986): apply, then the first finish. ok = false is
  // an apply that threw (counted as not applied).
  action Apply(p: str): bool = {
    val pr = procs.get(p)
    val c = pr.cur
    nondet ok = Set(true, false).oneOf()
    all {
      pr.status != "dead", c != 0,
      entry(p, c).phase == "running",
      intake' = intake.set((p, c), { phase: "finishing", att: 0, retried: false, tries: 0, ok: ok }),
      procs' = procs, nextAtt' = nextAtt, keepConvex,
      applied' = if (ok) applied.setBy(c, n => n + 1) else applied,
      appliedElsewhere' = if (ok and owner != "R1") appliedElsewhere.set(c, true) else appliedElsewhere,
      applySeq' = if (ok) applySeq.append(c) else applySeq,
      wasLapsed' = wasLapsed, seen' = seen,
    }
  }

  // sync:finishCommand (convex sync.ts:3634-3688: only taken or lapsed, FINISH
  // commandMachine.ts:70,77), sent through runFinish (command-intake.ts:174-238).
  action FinishCall(p: str, c: int): bool = {
    val pr = procs.get(p)
    val e = entry(p, c)
    val row = cmd.get(c)
    val accepted = row.st == "taken" or row.st == "lapsed"
    val newRow = if (accepted) { st: if (e.ok) "done" else "failed", att: row.att, how: if (e.ok) "" else "runner" } else row
    val tries = e.tries + 1
    nondet out = Set("ok", "lost", "notSent").oneOf()
    all {
      pr.status != "dead",
      e.phase == "finishing",
      cmd' = if (out == "notSent") cmd else cmd.set(c, newRow),
      owner' = owner,
      intake' = if (out == "ok" or tries > MAX_TRIES) intake.set((p, c), ABSENT)
                else intake.set((p, c), e.with("phase", "retryFinish").with("tries", tries)),
      procs' = if (pr.cur == c) procs.set(p, pr.with("cur", 0)) else procs,
      nextAtt' = nextAtt, keepApplied, wasLapsed' = wasLapsed,
      seen' = seen.with("finishLost", seen.finishLost or (out == "lost" and accepted))
                  .with("finishDropped", seen.finishDropped or (out != "ok" and tries > MAX_TRIES)),
    }
  }

  // Environment faults (cancel, expiry, lapse, move, stop, crash) are
  // offered on 1 step in `damp`: step (damp 1) for verification; stepSim
  // (damp 5) only so random runs get further (same reachable states).
  action stepWith(damp: int): bool = {
    nondet c = CMDS.oneOf()
    nondet p = PROCS.oneOf()
    nondet roll = 0.to(damp - 1).oneOf()
    any {
      PhoneQueue(c), ProcStart(p), Push(p), Heartbeat(p), TakeAndRun(p), Apply(p), FinishCall(p, c),
      all { roll == 0, any { PhoneCancel(c), Expire(c), Lapse(c), MoveThread, ProcStop(p), ProcCrash(p) } },
    }
  }

  action step = stepWith(1)
  action stepSim = stepWith(5)

  // ------------------------------------------------ properties

  // A process that will still get the command applied (or finished).
  def worked(p: str, c: int): bool = {
    val status = procs.get(p).status
    val ph = entry(p, c).phase
    or {
      status == "live" and Set("taking", "retryTake", "running", "finishing", "retryFinish").contains(ph),
      status == "stopped" and Set("running", "finishing").contains(ph),
    }
  }

  // Never applied twice (a lost take answer, a retry, a stale push, two processes).
  val inv_AtMostOnceApplied = CMDS.forall(c => applied.get(c) <= 1)
  // "Done" on the phone means it happened.
  val inv_DoneMeansApplied = CMDS.forall(c => cmd.get(c).st == "done" implies applied.get(c) == 1)
  // "Failed" (cancelled, expired, elsewhere, or its runner said so) means it didn't happen.
  val inv_FailedMeansNotApplied = CMDS.forall(c => cmd.get(c).st == "failed" implies applied.get(c) == 0)
  // Lapsed reads as failed to every client (commandStates.ts:26-28).
  val inv_LapsedMeansNotApplied = CMDS.forall(c => cmd.get(c).st == "lapsed" implies applied.get(c) == 0)
  // Once shown failed (lapsed), it doesn't turn into done later.
  val inv_NoFailedThenDone = CMDS.forall(c => wasLapsed.get(c) implies cmd.get(c).st != "done")
  // Taken ("on its way" in phone:waiting) means some process will apply or settle it.
  val inv_TakenIsWorked = CMDS.forall(c => cmd.get(c).st == "taken" implies (applied.get(c) >= 1 or PROCS.exists(p => worked(p, c))))
  // Applied only while the thread is still this runner's.
  val inv_AppliedByOwner = CMDS.forall(c => not(appliedElsewhere.get(c)))
  // A thread's commands are applied in the order they were sent.
  val inv_InOrder = not(applySeq.length() == 2 and applySeq[0] == 2 and applySeq[1] == 1)

  // Reachability checks: each should be violated by a short simulation.
  val witness_Done = not(CMDS.exists(c => cmd.get(c).st == "done"))
  val witness_BothDone = not(CMDS.forall(c => cmd.get(c).st == "done"))
  val witness_TakeLost = not(seen.takeLost)
  val witness_RetriedTakeWon = not(seen.retriedTakeWon)
  val witness_FinishDropped = not(seen.finishDropped)
  val witness_Elsewhere = not(CMDS.exists(c => cmd.get(c).how == "elsewhere"))
  val witness_LapsedThenSettled = not(CMDS.exists(c => wasLapsed.get(c) and cmd.get(c).st != "lapsed"))
  val witness_TwoProcs = not(PROCS.forall(p => procs.get(p).status == "live"))
}
