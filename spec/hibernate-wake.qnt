// -*- mode: Bluespec; -*-
/**
 * Threadbear: hibernation (snooze) and wake-ups, and their races with turns,
 * messages, archive and restarts, as implemented on 4 Dec 2026 (commit
 * 78cbf0b3e). Notes, citations and findings: spec/notes/hibernate-wake.md.
 *
 * WHAT IS MODELLED
 * N threads, each owned by one of R runner processes (the M5, bruce...).
 * Each runner keeps its threads' records in memory (`th[t].rec`) and saves
 * them to thread.json (`disk[t]`) at its flush; turns, in-flight model calls
 * (hibernateWhen), the inbox watch (armed set, emptySince, settle timer) and
 * the dirty set are memory only. A crash reverts memory to disk; a planned
 * restart saves first. A thread is parked (place.ts) in the inbox, snoozed
 * (with a sleep) or archived (a sleep can go on inside it). Sleeps:
 *   time          Mike's snooze until a time            (place.ts SleepFor time)
 *   timeOrEmpty   ... or until the Inbox empties        (time + orInboxEmpty)
 *   agentTime     its agent's snooze (end_turn)         (time + by agent)
 *   restart       until the runner restarts              (restart)
 *   wordsPending  words while the model reads them       (words, pending)
 *   words         words answered: a topic and/or a time  (words)
 *   threads       end_turn waitFor (one wait), latest time (threads)
 *   app           wait_for_app_restart                   (app)
 * Wake triggers: its time (armSnoozeTimer -> wakeAtTime), the Inbox
 * emptying (checkInboxEmpty + inboxStep), the waited-on thread finishing or
 * being archived (reconcileWaits -> deliverWaits), the librarian hearing a
 * topic (wakeForTopic, a check turn for an agent's wait), a restart
 * (start()'s wakesOnStart), any message (sendTo), the app restarting
 * (app-restarts.ts tell -> a runner message), Mike's unsnooze.
 *
 * TIME: 1 tick = 5 s for the inbox settle (SETTLE = 2 ticks = SETTLE_MS
 * 10 s); snooze times are abstract later ticks (a day is compressed to a
 * few ticks). A due timer may fire up to LATE ticks late (event loop, a
 * busy Mac); Tick is disabled while a timer is more overdue, while a
 * runner has an unsaved record (setImmediate flush), so bounded-liveness
 * invariants can be stated as safety.
 *
 * ACTION -> CODE (runner/src unless said)
 *  Tick                time passes
 *  Flush(r)            runner.ts:6536-6609 markDirty/flush (failed save stays dirty), then
 *                      checkInboxEmpty (6608)
 *  checkIE (helper)    runner/hibernation.ts:938-974 checkInboxEmpty; inbox-empty.ts:51-74
 *                      inboxStep/oldest; hibernation.ts:986-998 inboxCount; wait-state.ts:138-163
 *  InboxTimerFires(r)  hibernation.ts:972 (settle recheck), 969 (retry)
 *  Mirror(r)           main.ts:1249-1253 remoteThreads.updated -> checkInboxEmpty; 1277-1284 inboxElsewhere
 *  SchedulesLoad(r)    main.ts:842 schedulesFor (inboxCount undefined before: hibernation.ts:987)
 *  Listen(r)           main.ts:2538-2542 holdWaits=false, reconcileWaits, armSnoozeTimer
 *  Restart(r)          crash or planned; runner.ts:1206-1277 start(): recover 1740-1798,
 *                      wakesOnStart 1254-1260 (place.ts:250-261), flush 1264; main.ts:692 holdWaits;
 *                      runner.ts:1038 inboxWatch = NEW_WATCH (memory)
 *  TimerFires(t)       hibernation.ts:899-933 armSnoozeTimer loop body, 1013-1082
 *                      checksAtLatest/wakeAtTime, 1090-1139 wake, 226-268 wakeToCheck
 *  MikeSnooze(t)       runner.ts:5491-5515 update snoozedUntil (time / or-inbox-empty / restart),
 *                      5578-5582 snoozing stops the turn; place.ts:270-278
 *  MikeUnsnooze(t)     runner.ts:5494, 5577; place.ts:279-280
 *  MikeArchive(t)      runner.ts:5520-5527, 5548-5553 (reconcileWaits), 5578-5582; place.ts:334-338
 *  MikeUnarchive(t)    runner.ts:5528-5546 (reconcile in a microtask), 5577; place.ts:339-346
 *  MikeWords(t)        hibernation.ts:52-101 hibernateWhen from Mike: local parse (64-79) or
 *                      wordsAsked then the model call (90-101)
 *  MikeMessage(t)      runner.ts:2669-2880 sendTo (2735, 2766 park message, 2843-2849 steer,
 *                      2852-2864 queue, 2878 start); place.ts:321-331
 *  OtherMessage(t)     the same for a schedule's / another thread's message (automatic input)
 *  TurnEnds(t)         runner.ts:4369-4416 completeTurn (away, archive/snooze/waitFor/forApp, done),
 *                      4728-4771 endTurn, 4868-4891 afterTurn/kickQueue, 4470-4477 markFinished,
 *                      4528-4540 the put-aways, 4568-4588 a check's unread mark;
 *                      4682-4713 snoozeAfterTurn; hibernation.ts:279-324 waitOn,
 *                      52-101 hibernateWhen (agent), 479-494 markFinished
 *  WordsAnswer(t)      hibernation.ts:101-142 (the model's answer; 105 the staleness check,
 *                      108-116 wordsFailed), runner.ts:4696-4700 + 4721-4726 its failure note
 *  LibrarianHears(t)   hibernation.ts:164-206 wakeForTopic (Mike's: wake; agent's: wakeToCheck)
 *  AppTells(t)         app-restarts.ts:239-337 appHello -> tell -> runner.send (sendTo)
 *  SaveFault(t)        a thread.json write that fails (disk full; THREADBEAR-9), on/off
 *  reconcile (helper)  hibernation.ts:520-555 reconcileWaits/reconcileWaitsOf, 697-747 deliverWaits
 *
 * ABSTRACTIONS (see the notes): one wait per waiter, on a thread of the same
 * runner; a queue is two flags (a message of Mike's / an automatic one) and
 * a kick starts one turn taking everything queued; lab reviews, pools,
 * limits, ceilings/withholding, quiet wakes for schedules, late-check
 * counting (LATE_CHECKS_MAX), the librarian's wakeChecked dedupe and its
 * async `shown` check, moves/handovers and `release` sleeps are left out.
 * The Inbox count goes by the place, as the code's cached waitState does
 * (hibernation.ts:994: a sleeper counts as hibernating until its wake's
 * flush makes a new summary, even once its time has passed).
 *
 * STEPS: `step` is everything. The focused steps (stepWords, stepApp,
 * stepCrash, stepIE, stepIERestart, stepIEDisk, stepIEQueue, stepIETwo,
 * stepTwoMacs, stepWaits, stepTopic, stepLate, stepEarly) are the same
 * actions with fewer choices, for `quint run --step=...`: the full step is
 * slow to simulate (about 3 s a trace here) and rarely lines up a race.
 *
 * VARIANTS (--main): main1 (3 threads, 1 runner, crashes, app waits),
 * main1_planned (no crashes, no app waits), main1_disk (failing saves),
 * main1_starred (thread 0 starred), main2 (4 threads on 2 runners), tlc1
 * (2 threads, MAX_T 5, for TLC).
 *
 * INVARIANTS: inv_Core holds in every variant; the rest record findings
 * (spec/notes/hibernate-wake.md): inv_NoStaleWordsAnswer and
 * inv_NoMisleadingNote (B4), inv_WakeMatchesSleep (B3), inv_NoDoubleWake
 * (B5, crash), inv_NoTurnStartBeforeWake (B1), inv_IEWakesWhenEmpty (B2 in
 * main1_disk), inv_IEWakesWhenEmptyAcrossRestarts, inv_OneIEWakeGlobal
 * (accepted), inv_OneIEWakePerRunner (B6, starred or queued).
 */
module hibernate_wake {
  // ----------------------------------------------------------- parameters
  const N: int                 // threads 0..N-1
  const R: int                 // runners 0..R-1
  const OWNER: int -> int      // the runner each thread lives on
  const STARRED: Set[int]      // starred threads (their own section, not the Inbox)
  const MAX_T: int             // clock bound (ticks)
  const SETTLE: int            // SETTLE_MS in ticks
  const LATE: int              // how late a due timer may fire
  const K_IE: int              // bounded-liveness window for inbox-empty wakes
  const MAX_FRESH: int         // bound on new sleeps and model calls
  const SAVE_FAULTS: bool      // thread.json saves can fail
  const CRASHES: bool          // a runner can die before its flush
  const FLUSH_FIRST: bool      // a runner's setImmediate flush runs before its next event
  const APP_WAITS: bool        // wait_for_app_restart
  const MAX_RESTARTS: int      // bound on runner restarts

  pure val THREADS = 0.to(N - 1)
  pure val RUNNERS = 0.to(R - 1)
  pure val NONE = -1
  pure val FAR = 1000          // FAR_OFF / UNTIL_RESTART / NO_WAKE_TIME (place.ts:65)

  // ----------------------------------------------------------- state types
  // A thread's record (thread.json): the place fields, as a Place, plus what
  // the wake paths read. `epoch`, `askId`, `endCause`, `sleptBy` are ghosts
  // that ride with the record (they are lost or kept exactly as it is).
  type ThreadRec = {
    place: str,        // "inbox" | "snoozed" | "archived"
    sleep: str,        // "none" | see the header
    until: int,        // snoozedUntil (tick); FAR for restart / words without a time; NONE
    snoozedAt: int,
    topic: bool,       // wakeWhen.topic (the librarian listens)
    byAgent: bool,     // wakeWhen.by === 'agent' / snoozedByAgent
    waitOn: int,       // waitingOn[0].threadId, NONE
    waitDone: bool,    // waitingOn[0].done
    status: str,       // "idle" | "running" | "stopped" (cut by a restart)
    qMike: bool,       // rec.queue has a message from Mike
    qRunner: bool,     // rec.queue has an automatic one (runner / schedule)
    finished: bool,    // rec.finished
    unread: bool,      // forceUnread
    checkOwed: bool,   // rec.wakeNews.check
    epoch: int,        // ghost: which sleep this is (fresh per snooze)
    askId: int,        // ghost: the model call whose ask is pending
    endCause: str,     // ghost: what ended the last sleep
    sleptBy: str,      // ghost: "mike" | "agent", who started this sleep
  }
  // A hibernateWhen call awaiting the model (memory: the promise).
  type Call = { id: int, byAgent: bool, afterCheck: bool }
  // A thread: its record in memory and the runtime (rt) it has.
  type Th = { rec: ThreadRec, turn: bool, interrupting: bool, turnCheck: bool, turnByMike: bool, inflight: Set[Call] }
  // A runner process's memory (and the bit of startup it's in).
  type Run = {
    phase: str,          // "starting" (holdWaits) | "listening"
    schedulesIn: bool,   // schedulesFor set
    armed: Set[int],     // inboxWatch.armed
    emptySince: int,     // inboxWatch.emptySince
    inboxTimerAt: int,   // inboxTimer
    dirty: Set[int],     // this.dirty
    seenElsewhere: int,  // inboxElsewhere(): other runners' Inbox rows as last heard; NONE = not ready
    listenedAt: int,     // ghost: when it last started listening (a held check is due from then)
  }
  // What a step did (ghost), for the invariants.
  type Ev = { kind: str, t: int, cause: str, sleep: str, by: str, prePlace: str, postPlace: str, epoch: int,
              dup: bool, postTurn: bool, unreadSet: bool, stale: bool }

  // ------------------------------------------------------------ variables
  var clock: int
  var th: int -> Th
  var disk: int -> ThreadRec
  var procs: int -> Run
  var appWatch: Set[int]        // app-restart.json's watching (a file: outlives restarts)
  var saveFails: Set[int]
  var fresh: int                // next sleep epoch / call id
  var restarts: int             // runner restarts so far (bounded)
  // ghosts
  var evs: Set[Ev]
  var wokeEpochs: int -> Set[int]   // every sleep ever ended, per thread (survives crashes)
  var fullSeenEpoch: int -> int     // the Inbox truly had something while this sleep (epoch) waited on it
  var restartedIn: int -> int       // the sleep (epoch) its runner restarted during
  var emptySinceT: int              // since when the whole Inbox is truly empty, every runner up and caught up
  var ieWoken: int -> bool          // woken by the Inbox emptying, and Mike hasn't touched it since
  var misleadingNote: bool          // "Not hibernated" said on a thread that is hibernating
  var mikeTouched: int -> bool      // Mike acted on it since its last wake
  var lastAction: str

  // ------------------------------------------------------------ helpers
  pure val REC0: ThreadRec = {
    place: "inbox", sleep: "none", until: NONE, snoozedAt: NONE, topic: false, byAgent: false,
    waitOn: NONE, waitDone: false, status: "idle", qMike: false, qRunner: false, finished: false,
    unread: false, checkOwed: false, epoch: NONE, askId: NONE, endCause: "", sleptBy: "",
  }
  pure val TH0: Th = { rec: REC0, turn: false, interrupting: false, turnCheck: false, turnByMike: false, inflight: Set() }
  pure val NO_CALL: Call = { id: NONE, byAgent: false, afterCheck: false }

  // place.ts:239-243 placeBucket (Runner.bucket, runner.ts:2282-2284)
  pure def bucket(r: ThreadRec, now: int): str =
    if (r.place == "archived") "archived"
    else if (r.place == "snoozed" and r.until > now) "snoozed"
    else "inbox"

  pure def isTimeSleep(s: str): bool = s == "time" or s == "timeOrEmpty" or s == "agentTime"

  // place.ts:387-393 withSleep(place, undefined): the sleep ends; an archived
  // thread stays archived (place.ts:317 wake, 280 unsnooze, 295 wordsFailed).
  pure def endSleep(r: ThreadRec, cause: str): ThreadRec =
    { ...r,
      place: if (r.place == "archived") "archived" else "inbox",
      sleep: "none", until: NONE, topic: false, byAgent: false, waitOn: NONE, waitDone: false, askId: NONE,
      endCause: if (r.sleep != "none") cause else r.endCause }

  // place.ts:270-278 snooze (a sleep until a time, or until a restart);
  // archived stays archived with the sleep inside it.
  pure def parkSnooze(r: ThreadRec, kind: str, until: int, byAgent: bool, now: int, ep: int, who: str): ThreadRec =
    { ...r,
      place: if (r.place == "archived") "archived" else "snoozed",
      sleep: kind, until: until, byAgent: byAgent, topic: false, waitOn: NONE, waitDone: false,
      snoozedAt: if (bucket(r, now) == "snoozed") r.snoozedAt else now,
      epoch: ep, askId: NONE, sleptBy: who }

  // place.ts:281-285 wordsAsked: needs a sleep until a time.
  pure def parkWordsAsked(r: ThreadRec, byAgent: bool, id: int): ThreadRec =
    if (isTimeSleep(r.sleep)) { ...r, sleep: "wordsPending", topic: false, byAgent: byAgent, askId: id } else r

  // place.ts:286-292 wordsAnswered: needs that pending wait (said is equal:
  // the model gives every ask of a thread the same words).
  pure def parkWordsAnswered(r: ThreadRec, until: int, topic: bool, byAgent: bool): ThreadRec =
    if (r.sleep == "wordsPending") { ...r, sleep: "words", until: until, topic: topic, byAgent: byAgent } else r

  // place.ts:293-295 wordsFailed
  pure def parkWordsFailed(r: ThreadRec): ThreadRec = if (r.sleep == "wordsPending") endSleep(r, "wordsFailed") else r

  // place.ts:296-303 waitOn / forApp: need a sleep until a time.
  pure def parkWaitOn(r: ThreadRec, x: int): ThreadRec = if (isTimeSleep(r.sleep)) { ...r, sleep: "threads", waitOn: x, waitDone: false } else r
  pure def parkForApp(r: ThreadRec): ThreadRec = if (isTimeSleep(r.sleep)) { ...r, sleep: "app" } else r

  // place.ts:321-331 message -> bringBack (379-385): out of a sleep or the archive.
  pure def parkMessage(r: ThreadRec, cause: str): ThreadRec = { ...endSleep(r, cause), place: "inbox" }

  // place.ts:334-338 archive (a sleep goes on inside it), 339-346 unarchive.
  pure def parkArchive(r: ThreadRec): ThreadRec = { ...r, place: "archived" }
  pure def parkUnarchive(r: ThreadRec): ThreadRec =
    if (r.place == "archived") { ...r, place: if (r.sleep != "none") "snoozed" else "inbox" } else r

  pure def startTurn(x: Th, byMike: bool, check: bool): Th =
    { ...x, turn: true, interrupting: false, turnByMike: byMike, turnCheck: check, rec: { ...x.rec, status: "running" } }

  // runner.ts:6230-6300 kickQueue (callers check the bucket): what's queued
  // starts, as one turn here.
  pure def kickQueue(x: Th): Th =
    if (not(x.turn) and (x.rec.qMike or x.rec.qRunner))
      startTurn({ ...x, rec: { ...x.rec, qMike: false, qRunner: false } }, x.rec.qMike, x.rec.checkOwed and x.rec.qRunner)
    else x

  // hibernation.ts:1090-1139 wake. Archived: the sleep ends quietly (1099-1104).
  // Else "Woke up", unread unless it's a check (1135), and what it had queued
  // starts unless it's a check (1138).
  pure def wakeTh(x: Th, cause: str, check: bool): Th =
    if (x.rec.place == "archived") { ...x, rec: endSleep(x.rec, cause) }
    else {
      val x1 = { ...x, rec: { ...endSleep(x.rec, cause), place: "inbox", unread: if (check) x.rec.unread else true } }
      if (check) x1 else kickQueue(x1)
    }

  // runner.ts:2669-2880 sendTo: rec.finished goes (2735), a sleep or the
  // archive ends (2766), then into the running turn (steer, 2843-2849), the
  // queue (2852-2864) or a new turn (2878).
  pure def sendToTh(x: Th, fromMike: bool, cause: str, check: bool): Th = {
    val rec0 = { ...x.rec, finished: false }
    val rec1 = if (rec0.place != "inbox") parkMessage(rec0, cause) else rec0
    val queued = { ...rec1, qMike: rec1.qMike or fromMike, qRunner: rec1.qRunner or not(fromMike) }
    if (x.turn)
      // canSteer (2951-2959): not behind Mike's own queued message, not after Stop; runner messages queue (opts.queue).
      if (fromMike and not(x.interrupting) and not(rec1.qMike)) { ...x, rec: rec1, turnByMike: true }
      else { ...x, rec: queued }
    else if (rec1.qMike or rec1.qRunner) kickQueue({ ...x, rec: queued })
    else startTurn({ ...x, rec: rec1 }, fromMike, check)
  }

  // hibernation.ts:226-268 wakeToCheck: wakeNews with the check (231), its
  // old unread mark cleared (235), woken as a check (237), the check sent
  // (247); not started at once (queued behind something) -> unread (257-264).
  pure def wakeToCheckTh(x: Th, cause: str): Th = {
    val x0 = { ...x, rec: { ...x.rec, checkOwed: true, unread: false } }
    val x1 = wakeTh(x0, cause, true)
    val startsNow = not(x1.turn) and not(x1.rec.qMike) and not(x1.rec.qRunner)
    val x2 = sendToTh(x1, false, cause, true)
    if (startsNow) x2 else kickQueue({ ...x2, rec: { ...x2.rec, unread: true } })
  }

  // hibernation.ts:697-747 deliverWaits (its agent may hear them): woken
  // (739), then the replies sent (745).
  pure def deliverWaitsTh(x: Th): Th = sendToTh(wakeTh(x, "waits", false), false, "waits", false)

  // hibernation.ts:533-555 reconcileWaitsOf: a sleeping (not archived,
  // bucket snoozed) waiter whose waited-on thread here finished (548) or was
  // archived (549).
  pure def waitMet(ths: int -> Th, w: int, now: int): bool = {
    val rec = ths.get(w).rec
    if (rec.sleep == "threads" and rec.waitOn.in(THREADS))
      and {
        rec.place != "archived", bucket(rec, now) == "snoozed", not(rec.waitDone),
        OWNER.get(rec.waitOn) == OWNER.get(w),
        ths.get(rec.waitOn).rec.finished or ths.get(rec.waitOn).rec.place == "archived",
      }
    else false
  }

  // hibernation.ts:520-531 reconcileWaits (521: nothing while holdWaits).
  pure def reconcile(ths: int -> Th, r: int, now: int, hold: bool): int -> Th =
    if (hold) ths
    else THREADS.mapBy(w =>
      if (OWNER.get(w) == r and waitMet(ths, w, now))
        deliverWaitsTh({ ...ths.get(w), rec: { ...ths.get(w).rec, waitDone: true } })
      else ths.get(w))

  // wait-state.ts:138-163 + 184-187: a thread is in the Inbox when it isn't
  // archived, starred, hibernating, running, or starting from a queued
  // message of Mike's ('working'). Hibernating by its place: inboxCount
  // (hibernation.ts:994) reads the last summary's cached waitState, made
  // while it slept, until the wake's own flush makes a new one.
  pure def inInbox(ths: int -> Th, t: int, now: int): bool = {
    val x = ths.get(t)
    and { not(STARRED.contains(t)), x.rec.place == "inbox", not(x.turn), x.rec.status != "running", not(x.rec.qMike) }
  }
  pure def countOn(ths: int -> Th, rs: Set[int], now: int): int =
    THREADS.filter(t => OWNER.get(t).in(rs) and inInbox(ths, t, now)).size()

  // hibernation.ts:943 the sleepers checkInboxEmpty counts.
  pure def ieSleeper(r: ThreadRec, now: int): bool = r.sleep == "timeOrEmpty" and r.place != "archived" and r.until > now

  // inbox-empty.ts:68-74 oldest: earliest snoozedAt, then the lowest id.
  pure def oldest(ready: Set[int], ths: int -> Th): int =
    ready.fold(NONE, (best, t) =>
      if (best == NONE) t
      else if (ths.get(t).rec.snoozedAt < ths.get(best).rec.snoozedAt
               or (ths.get(t).rec.snoozedAt == ths.get(best).rec.snoozedAt and t < best)) t
      else best)

  // hibernation.ts:938-974 checkInboxEmpty with inbox-empty.ts:51-66 inboxStep.
  pure def checkIE(r: int, rn: Run, ths: int -> Th, now: int): (Run, int -> Th) = {
    val sleepers = THREADS.filter(t => OWNER.get(t) == r and ieSleeper(ths.get(t).rec, now))
    // 946-947: the settle timer is cancelled first, whatever happens next.
    val rn1 = { ...rn, inboxTimerAt: NONE }
    if (sleepers.size() == 0) ({ ...rn1, armed: Set(), emptySince: NONE }, ths)              // 949-952
    else if (rn.dirty.size() > 0) (rn1, ths)                                                 // 955
    else {
      // 986-998 inboxCount: undefined before the schedules or the other runners' rows are in.
      val count = if (not(rn.schedulesIn) or rn.seenElsewhere == NONE) NONE else rn.seenElsewhere + countOn(ths, Set(r), now)
      val armed0 = rn.armed.intersect(sleepers)                                              // inbox-empty.ts:54
      if (count == NONE) ({ ...rn1, armed: armed0, emptySince: NONE }, ths)                  // :55
      else if (count > 0) ({ ...rn1, armed: armed0.union(sleepers), emptySince: NONE }, ths)  // :56
      else {
        val es = if (rn.emptySince == NONE) now else rn.emptySince                           // :57
        val ready = sleepers.intersect(armed0)                                                // :58
        if (ready.size() == 0) ({ ...rn1, armed: armed0, emptySince: es }, ths)              // :59
        else if (now < es + SETTLE) ({ ...rn1, armed: armed0, emptySince: es, inboxTimerAt: es + SETTLE }, ths) // :61, 972
        else {
          val w = oldest(ready, ths)                                                          // :62
          // :63-65 and hibernation.ts:959-965: woken; the rest wait for it to empty again.
          ({ ...rn1, armed: armed0.exclude(Set(w)), emptySince: NONE }, ths.set(w, wakeTh(ths.get(w), "inboxEmpty", false)))
        }
      }
    }
  }

  // wake-when.ts:424-432 lateWait: words with a topic and a time.
  pure def lateWait(r: ThreadRec): bool = r.sleep == "words" and r.topic and r.until != FAR
  // hibernation.ts:1013-1017 checksAtLatest (checks left assumed).
  pure def checksAtLatest(x: Th): bool = and { x.rec.place != "archived", not(x.turn), lateWait(x.rec), x.rec.byAgent }

  // runner.ts:1740-1798 recover: a turn the runner stopped during is cut
  // ('stopped'); a queue is kept only by a thread put away and not mid-turn
  // (1772), else it's dropped with a note (1783-1795).
  pure def recoverTh(x: Th): Th = {
    val rec = x.rec
    val midTurn = rec.status == "running"
    val keepQ = not(midTurn) and (rec.sleep != "none" or rec.place == "archived")
    { rec: { ...rec, status: if (midTurn) "stopped" else rec.status, qMike: rec.qMike and keepQ, qRunner: rec.qRunner and keepQ },
      turn: false, interrupting: false, turnCheck: false, turnByMike: false, inflight: Set() }
  }

  // place.ts:250-261 wakesOnStart: a restart sleep, or words still pending.
  pure def wakesOnStart(r: ThreadRec): bool = r.sleep == "restart" or r.sleep == "wordsPending"

  // The whole Inbox is empty, every runner listening with its schedules in
  // and caught up with the others' rows: what "the Inbox emptied" means.
  pure def quietOf(ths: int -> Th, runs: int -> Run, now: int): bool = and {
    countOn(ths, RUNNERS, now) == 0,
    RUNNERS.forall(r => and {
      runs.get(r).phase == "listening", runs.get(r).schedulesIn,
      runs.get(r).seenElsewhere == countOn(ths, RUNNERS.exclude(Set(r)), now),
    }),
  }

  // A sleep its own agent asked for (end_turn).
  pure def agentSleep(r: ThreadRec): bool = r.sleep != "none" and r.sleptBy == "agent"

  // Which triggers may end which sleeps (the protocol, hibernation.md).
  pure def wakeFits(e: Ev): bool =
    if (e.cause == "time") e.sleep != "restart" and e.sleep != "wordsPending"
    else if (e.cause == "lateMike" or e.cause == "lateCheck" or e.cause == "topic" or e.cause == "topicCheck") e.sleep == "words"
    else if (e.cause == "inboxEmpty") e.sleep == "timeOrEmpty"
    else if (e.cause == "waits") e.sleep == "threads"
    else if (e.cause == "restart") e.sleep == "restart" or e.sleep == "wordsPending"
    else if (e.cause == "wordsFailed") e.sleep == "wordsPending"
    // A runner message telling it the app restarted is for a wait on that.
    else if (e.cause == "appRestart") e.sleep == "app"
    // Mike's own message or unsnooze, and anything else sent to it, bring it back by design.
    else true

  // ------------------------------------------------------------ derived
  def flushed(r: int): bool = not(FLUSH_FIRST) or procs.get(r).dirty.exclude(saveFails).size() == 0
  def ownerOk(t: int): bool = procs.get(OWNER.get(t)).phase == "listening" and flushed(OWNER.get(t))

  // armSnoozeTimer would act on it now (hibernation.ts:910-929): a sleep
  // whose time has come, except a check at its latest time or its agent's
  // plain snooze while main.ts is still starting (914, 918).
  def timerDue(t: int): bool = {
    val x = th.get(t)
    val starting = procs.get(OWNER.get(t)).phase == "starting"
    and {
      x.rec.sleep != "none", x.rec.until != NONE, x.rec.until <= clock,
      not(starting and checksAtLatest(x)),
      not(starting and x.rec.sleep == "agentTime"),
    }
  }

  // When a due timer must have fired by: its time, or when its runner started
  // listening if a start held it (hibernation.ts:914, 918), plus LATE.
  def dueBy(t: int): int = {
    val l = procs.get(OWNER.get(t)).listenedAt
    (if (l > th.get(t).rec.until) l else th.get(t).rec.until) + LATE
  }

  // Every step ends here: the next state, plus the ghosts worked out from
  // what changed. A record that changed is dirty (markDirty, runner.ts:6536).
  action commit(nClock: int, nTh: int -> Th, nDisk: int -> ThreadRec, nRun: int -> Run, nApp: Set[int], nFails: Set[int],
                nFresh: int, base: int -> Th, autoDirty: bool, touched: Set[int], restarted: Set[int],
                extra: Set[Ev], note: bool, act: str): bool = {
    val changed = THREADS.filter(t => nTh.get(t).rec != base.get(t).rec)
    val nRun2 = if (autoDirty) RUNNERS.mapBy(r => { ...nRun.get(r), dirty: nRun.get(r).dirty.union(changed.filter(t => OWNER.get(t) == r)) }) else nRun
    val woken = THREADS.filter(t => base.get(t).rec.sleep != "none" and nTh.get(t).rec.sleep == "none")
    val wakeEvs = woken.map(t => {
      kind: "wake", t: t, cause: nTh.get(t).rec.endCause, sleep: base.get(t).rec.sleep, by: base.get(t).rec.sleptBy,
      prePlace: base.get(t).rec.place, postPlace: nTh.get(t).rec.place, epoch: base.get(t).rec.epoch,
      // postTurn: a turn started with it (one already running doesn't count).
      dup: wokeEpochs.get(t).contains(base.get(t).rec.epoch), postTurn: nTh.get(t).turn and not(base.get(t).turn),
      unreadSet: nTh.get(t).rec.unread and not(base.get(t).rec.unread), stale: false })
    val started = THREADS.filter(t => not(base.get(t).turn) and nTh.get(t).turn)
    val turnEvs = started.map(t => {
      kind: "turnStart", t: t, cause: bucket(nTh.get(t).rec, nClock), sleep: nTh.get(t).rec.sleep, by: "",
      prePlace: base.get(t).rec.place, postPlace: nTh.get(t).rec.place, epoch: nTh.get(t).rec.epoch,
      dup: false, postTurn: true, unreadSet: false, stale: false })
    val ieNow = woken.filter(t => nTh.get(t).rec.endCause == "inboxEmpty")
    val cnt = countOn(nTh, RUNNERS, nClock)
    val q = quietOf(nTh, nRun2, nClock)
    all {
      clock' = nClock, th' = nTh, disk' = nDisk, procs' = nRun2, appWatch' = nApp, saveFails' = nFails, fresh' = nFresh,
      restarts' = if (restarted.size() > 0) restarts + 1 else restarts,
      evs' = wakeEvs.union(turnEvs).union(extra),
      wokeEpochs' = THREADS.mapBy(t => if (woken.contains(t)) wokeEpochs.get(t).union(Set(base.get(t).rec.epoch)) else wokeEpochs.get(t)),
      fullSeenEpoch' = THREADS.mapBy(t =>
        if (ieSleeper(nTh.get(t).rec, nClock) and cnt > 0) nTh.get(t).rec.epoch else fullSeenEpoch.get(t)),
      restartedIn' = THREADS.mapBy(t => if (restarted.contains(t)) nTh.get(t).rec.epoch else restartedIn.get(t)),
      // One woken by the Inbox emptying starts the wait again (one at a time, by design).
      emptySinceT' = if (q and ieNow.size() == 0) (if (emptySinceT == NONE) nClock else emptySinceT) else NONE,
      ieWoken' = THREADS.mapBy(t => ieNow.contains(t)
        or (ieWoken.get(t) and nTh.get(t).rec.place == "inbox" and nTh.get(t).rec.sleep == "none" and not(touched.contains(t)))),
      misleadingNote' = if (note) true else misleadingNote,
      mikeTouched' = THREADS.mapBy(t => if (touched.contains(t)) true else if (woken.contains(t)) false else mikeTouched.get(t)),
      lastAction' = act,
    }
  }

  // ---------------------------------------------------------------- init
  action init = all {
    clock' = 0,
    th' = THREADS.mapBy(t => TH0),
    disk' = THREADS.mapBy(t => REC0),
    procs' = RUNNERS.mapBy(r => { phase: "listening", schedulesIn: true, armed: Set(), emptySince: NONE, inboxTimerAt: NONE,
                                dirty: Set(), seenElsewhere: THREADS.filter(t => OWNER.get(t) != r and not(STARRED.contains(t))).size(), listenedAt: 0 }),
    appWatch' = Set(),
    saveFails' = Set(),
    fresh' = 0,
    restarts' = 0,
    evs' = Set(),
    wokeEpochs' = THREADS.mapBy(t => Set()),
    fullSeenEpoch' = THREADS.mapBy(t => NONE),
    restartedIn' = THREADS.mapBy(t => NONE),
    emptySinceT' = NONE,
    ieWoken' = THREADS.mapBy(t => false),
    misleadingNote' = false,
    mikeTouched' = THREADS.mapBy(t => false),
    lastAction' = "init",
  }

  // ------------------------------------------------------------- actions
  // (Each action checks its guard first and only then works out the next
  // state, in a ...Do action: the simulator evaluates every branch.)
  action Tick = all {
    clock < MAX_T,
    RUNNERS.forall(r => flushed(r)),
    RUNNERS.forall(r => procs.get(r).inboxTimerAt == NONE or clock < procs.get(r).inboxTimerAt + LATE),
    THREADS.forall(t => not(timerDue(t)) or clock < dueBy(t)),
    commit(clock + 1, th, disk, procs, appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "Tick"),
  }

  // runner.ts:6560-6609 flush: every dirty record is saved; one whose save
  // fails stays dirty (6584-6593); then the Inbox is looked at (6608).
  action Flush(r: int): bool = all { procs.get(r).dirty.size() > 0, FlushDo(r) }
  action FlushDo(r: int): bool = {
    val d = procs.get(r).dirty
    val saved = d.exclude(saveFails)
    val nDisk = THREADS.mapBy(t => if (saved.contains(t)) th.get(t).rec else disk.get(t))
    val res = checkIE(r, { ...procs.get(r), dirty: d.intersect(saveFails) }, th, clock)
    commit(clock, res._2, nDisk, procs.set(r, res._1), appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "Flush")
  }

  // hibernation.ts:972 (settle recheck), 969 (retry after a failed wake).
  action InboxTimerFires(r: int): bool = all {
    procs.get(r).inboxTimerAt != NONE, clock >= procs.get(r).inboxTimerAt, flushed(r),
    InboxTimerDo(r),
  }
  action InboxTimerDo(r: int): bool = {
    val res = checkIE(r, procs.get(r), th, clock)
    commit(clock, res._2, disk, procs.set(r, res._1), appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "InboxTimerFires")
  }

  // main.ts:1249-1253: the other runners' rows change, and the Inbox is
  // looked at (only when what it hears differs: the same rows again change nothing here).
  action Mirror(r: int): bool = all {
    R > 1 or procs.get(r).seenElsewhere == NONE,
    procs.get(r).seenElsewhere != countOn(th, RUNNERS.exclude(Set(r)), clock), flushed(r),
    MirrorDo(r),
  }
  action MirrorDo(r: int): bool = {
    val res = checkIE(r, { ...procs.get(r), seenElsewhere: countOn(th, RUNNERS.exclude(Set(r)), clock) }, th, clock)
    commit(clock, res._2, disk, procs.set(r, res._1), appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "Mirror")
  }

  // main.ts:842 schedulesFor, during startup.
  action SchedulesLoad(r: int): bool = all {
    procs.get(r).phase == "starting", not(procs.get(r).schedulesIn),
    commit(clock, th, disk, procs.set(r, { ...procs.get(r), schedulesIn: true }), appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "SchedulesLoad"),
  }

  // main.ts:2538-2542: listening; waits a finish passed while down are reconciled.
  action Listen(r: int): bool = all {
    procs.get(r).phase == "starting", procs.get(r).schedulesIn, flushed(r),
    commit(clock, reconcile(th, r, clock, false), disk, procs.set(r, { ...procs.get(r), phase: "listening", listenedAt: clock }), appWatch, saveFails, fresh,
           th, true, Set(), Set(), Set(), false, "Listen"),
  }

  // A runner process ends (a crash loses what it hadn't saved; a planned
  // restart saves first) and the next one starts: start() recovers each
  // thread, wakes restart sleeps and pending words, and saves.
  action Restart(r: int, crash: bool): bool = all { restarts < MAX_RESTARTS, CRASHES or not(crash), RestartDo(r, crash) }
  action RestartDo(r: int, crash: bool): bool = {
    val reverted = THREADS.mapBy(t =>
      if (OWNER.get(t) != r) th.get(t)
      else { rec: if (crash) disk.get(t) else th.get(t).rec, turn: false, interrupting: false, turnCheck: false, turnByMike: false, inflight: Set() })
    val recovered = THREADS.mapBy(t => if (OWNER.get(t) != r) reverted.get(t) else recoverTh(reverted.get(t)))
    val startedTh = THREADS.mapBy(t =>
      if (OWNER.get(t) == r and wakesOnStart(recovered.get(t).rec)) wakeTh(recovered.get(t), "restart", false) else recovered.get(t))
    val nDisk = THREADS.mapBy(t => if (OWNER.get(t) == r) startedTh.get(t).rec else disk.get(t))
    val nRun = procs.set(r, { phase: "starting", schedulesIn: false, armed: Set(), emptySince: NONE, inboxTimerAt: NONE, dirty: Set(), seenElsewhere: NONE, listenedAt: NONE })
    commit(clock, startedTh, nDisk, nRun, appWatch, saveFails.exclude(THREADS.filter(t => OWNER.get(t) == r)), fresh,
           reverted, false, Set(), THREADS.filter(t => OWNER.get(t) == r), Set(), false, if (crash) "Crash" else "PlannedRestart")
  }

  // hibernation.ts:910-929 then 1024-1082 wakeAtTime: a plain sleep (or an
  // archived one, or one in a turn) wakes; Mike's words at their latest time
  // wake with the note; its agent's get a check turn.
  action TimerFires(t: int): bool = all { timerDue(t), flushed(OWNER.get(t)), TimerDo(t) }
  action TimerDo(t: int): bool = {
    val x = th.get(t)
    val nx = if (not(lateWait(x.rec)) or x.rec.place == "archived" or x.turn) wakeTh(x, "time", false)
             else if (not(checksAtLatest(x))) wakeTh(x, "lateMike", false)
             else wakeToCheckTh(x, "lateCheck")
    commit(clock, th.set(t, nx), disk, procs, appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "TimerFires")
  }

  // runner.ts:5491-5515, 5578-5582: Mike hibernates it (until a time, or
  // that or the Inbox emptying, or a restart); a running turn is stopped.
  action MikeSnooze(t: int, kind: str, u: int): bool = all { ownerOk(t), fresh < MAX_FRESH, u > clock, MikeSnoozeDo(t, kind, u) }
  action MikeSnoozeDo(t: int, kind: str, u: int): bool = {
    val x = th.get(t)
    val until = if (kind == "restart") FAR else u
    val nx = { ...x, rec: parkSnooze(x.rec, kind, until, false, clock, fresh, "mike"), interrupting: x.turn }
    commit(clock, th.set(t, nx), disk, procs, appWatch, saveFails, fresh + 1, th, true, Set(t), Set(), Set(), false, "MikeSnooze")
  }

  // runner.ts:5494 (unsnooze), 5577 (kickQueue when in the inbox).
  action MikeUnsnooze(t: int): bool = all { ownerOk(t), th.get(t).rec.sleep != "none", MikeUnsnoozeDo(t) }
  action MikeUnsnoozeDo(t: int): bool = {
    val x = th.get(t)
    val x1 = { ...x, rec: endSleep(x.rec, "unsnooze") }
    val nx = if (bucket(x1.rec, clock) == "inbox") kickQueue(x1) else x1
    commit(clock, th.set(t, nx), disk, procs, appWatch, saveFails, fresh, th, true, Set(t), Set(), Set(), false, "MikeUnsnooze")
  }

  // runner.ts:5520-5527 archive, 5548-5553 reconcileWaits, 5578-5582 stop the turn.
  action MikeArchive(t: int): bool = all { ownerOk(t), th.get(t).rec.place != "archived", MikeArchiveDo(t) }
  action MikeArchiveDo(t: int): bool = {
    val x = th.get(t)
    val nx = { ...x, rec: parkArchive(x.rec), interrupting: x.turn }
    commit(clock, reconcile(th.set(t, nx), OWNER.get(t), clock, false), disk, procs, appWatch, saveFails, fresh,
           th, true, Set(t), Set(), Set(), false, "MikeArchive")
  }

  // runner.ts:5528-5546 unarchive (the sleep goes on; waits reconciled in a
  // microtask), 5577 kickQueue when in the inbox.
  action MikeUnarchive(t: int): bool = all { ownerOk(t), th.get(t).rec.place == "archived", MikeUnarchiveDo(t) }
  action MikeUnarchiveDo(t: int): bool = {
    val x = th.get(t)
    val x1 = { ...x, rec: parkUnarchive(x.rec) }
    val nx = if (bucket(x1.rec, clock) == "inbox") kickQueue(x1) else x1
    commit(clock, reconcile(th.set(t, nx), OWNER.get(t), clock, false), disk, procs, appWatch, saveFails, fresh,
           th, true, Set(t), Set(), Set(), false, "MikeUnarchive")
  }

  // hibernation.ts:52-101: Mike's Hibernate in words. Plain time words are
  // read locally (64-79); others hibernate at once (90) and ask the model.
  action MikeWords(t: int, local: bool, u: int): bool = all { ownerOk(t), fresh < MAX_FRESH, u > clock, MikeWordsDo(t, local, u) }
  action MikeWordsDo(t: int, local: bool, u: int): bool = {
    val x = th.get(t)
    val asleep = parkSnooze(x.rec, "time", if (local) u else FAR, false, clock, fresh, "mike")
    val asked = parkWordsAsked(asleep, false, fresh)
    val nrec = if (local) parkWordsAnswered(asked, u, false, false) else asked
    val nx = { ...x, rec: nrec, interrupting: x.turn,
               inflight: if (local) x.inflight else x.inflight.union(Set({ id: fresh, byAgent: false, afterCheck: false })) }
    commit(clock, th.set(t, nx), disk, procs, appWatch, saveFails, fresh + 1, th, true, Set(t), Set(), Set(), false, "MikeWords")
  }

  // runner.ts:2669-2880 sendTo, from Mike.
  action MikeMessage(t: int): bool = all {
    ownerOk(t),
    commit(clock, th.set(t, sendToTh(th.get(t), true, "mikeMessage", false)), disk, procs, appWatch, saveFails, fresh,
           th, true, Set(t), Set(), Set(), false, "MikeMessage"),
  }

  // The same from a schedule or the runner (automatic input).
  action OtherMessage(t: int): bool = all {
    ownerOk(t),
    commit(clock, th.set(t, sendToTh(th.get(t), false, "otherMessage", false)), disk, procs, appWatch, saveFails, fresh,
           th, true, Set(), Set(), Set(), false, "OtherMessage"),
  }

  // runner.ts:4369-4540 completeTurn with endTurn/afterTurn (4728-4771,
  // 4868-4891). `end` is what its last end_turn (or failure) says.
  action TurnEnds(t: int, end: str, target: int, u: int): bool = all {
    th.get(t).turn, APP_WAITS or end != "app", u > clock,
    TurnEndsDo(t, end, target, u),
  }
  action TurnEndsDo(t: int, end: str, target: int, u: int): bool = {
    val r = OWNER.get(t)
    val hold = procs.get(r).phase == "starting"
    val x = th.get(t)
    val outcome = if (x.interrupting) "interrupted" else if (end == "fail") "failed" else "completed"
    val needsNothing = end != "you" and end != "fail"
    val queueEmpty = not(x.rec.qMike) and not(x.rec.qRunner)
    // 4369: away only when nothing but superseded automatic inputs is queued.
    val away = outcome == "completed" and needsNothing and queueEmpty
    // wait_for_app_restart was called in this turn (threadbear-mcp.ts:2559-2571).
    val app1 = if (APP_WAITS and end == "app") appWatch.union(Set(t)) else appWatch
    val isArchive = away and end == "archive"                                                 // 4373
    val isWait = away and end == "waitFor"                                                    // 4378
    val isSnooze = away and (end == "snooze" or end == "snoozeRestart" or end == "wordsLocal" or end == "words") // 4375
    val forApp = away and (end == "nothing" or end == "app") and app1.contains(t)             // 4387
    val done = outcome == "completed" and end == "nothing" and not(forApp) and queueEmpty     // 4404-4406
    // endTurn (4728-4771): the turn is over; a check's news goes with it.
    val rec0 = { ...x.rec, status: "idle", checkOwed: if (x.turnCheck and outcome == "completed") false else x.rec.checkOwed }
    val x0 = { ...x, turn: false, interrupting: false, turnCheck: false, turnByMike: false, rec: rec0 }
    // afterTurn (4888-4889): a snoozed or archived thread keeps its queue.
    val x1 = if (bucket(rec0, clock) == "inbox") kickQueue(x0) else x0
    val nextQueued = x1.turn
    // markFinished (4477; hibernation.ts:479-494) -> reconcileWaits.
    val fin = done and not(nextQueued)
    val thA = th.set(t, if (fin) { ...x1, rec: { ...x1.rec, finished: true } } else x1)
    val thB = if (fin) reconcile(thA, r, clock, hold) else thA
    val y = thB.get(t)
    val free = not(y.turn) and y.rec.place != "archived"
    // waitOn's target (hibernation.ts:284-294 waitTarget): here, not itself, not archived.
    val okTarget = target != t and OWNER.get(target) == r and th.get(target).rec.place != "archived"
    val newSleep = free and (isWait and okTarget or isSnooze or (forApp and not(isArchive)))
    val callId = fresh
    val yrec =
      if (not(free)) y.rec
      else if (isArchive) parkArchive(y.rec)                                                                         // 4528-4531
      else if (isWait and okTarget) parkWaitOn(parkSnooze(y.rec, "time", u, false, clock, fresh, "agent"), target)  // 4533; hb:310
      else if (isSnooze and end == "snooze") parkSnooze(y.rec, "agentTime", u, true, clock, fresh, "agent")          // 4712 byAgent
      else if (isSnooze and end == "snoozeRestart") parkSnooze(y.rec, "restart", FAR, false, clock, fresh, "agent")
      else if (isSnooze and end == "wordsLocal")                                                                     // hb:64-79
        parkWordsAnswered(parkWordsAsked(parkSnooze(y.rec, "time", u, false, clock, fresh, "agent"), true, callId), u, false, true)
      else if (isSnooze and end == "words") parkWordsAsked(parkSnooze(y.rec, "time", FAR, false, clock, fresh, "agent"), true, callId) // hb:90
      else if (forApp) parkForApp(parkSnooze(y.rec, "time", u, false, clock, fresh, "agent"))                       // 4536-4540
      else y.rec
    val y2 = { ...y, rec: yrec,
               inflight: if (free and isSnooze and end == "words") y.inflight.union(Set({ id: callId, byAgent: true, afterCheck: x.turnCheck })) else y.inflight }
    // waitOn reconciles at once (hb:321): a finish already there wakes it now;
    // an archive reconciles too (5550).
    val thC = if (free and (isWait and okTarget or isArchive)) reconcile(thB.set(t, y2), r, clock, hold) else thB.set(t, y2)
    // 4568-4588: a check's turn (or one with a check owed) that ends awake is marked unread.
    val z = thC.get(t)
    val mark = (x.turnCheck or (z.rec.checkOwed and not(z.rec.qRunner))) and not(x.turnByMike)
    val z2 = if (mark and z.rec.place != "archived" and bucket(z.rec, clock) == "inbox") { ...z, rec: { ...z.rec, unread: true } } else z
    val endEv = { kind: "turnEnd", t: t, cause: end, sleep: z2.rec.sleep, by: outcome, prePlace: x.rec.place, postPlace: z2.rec.place,
                  epoch: z2.rec.epoch, dup: false, postTurn: z2.turn, unreadSet: false, stale: false }
    all {
      fresh < MAX_FRESH or not(newSleep),
      commit(clock, thC.set(t, z2), disk, procs, app1, saveFails, if (newSleep) fresh + 1 else fresh,
             th, true, Set(), Set(), Set(endEv), false, "TurnEnds"),
    }
  }

  // hibernation.ts:101-142: the model's answer for a hibernateWhen call.
  // 105: refused if the thread was woken or put away again meanwhile (by
  // whether a pending ask with the same words is there, not which call
  // asked it); that and an error (108-116) fail the call, which for its
  // agent's call says "Not hibernated" in the thread (runner.ts:4696-4700)
  // and marks a check's thread unread if awake (4721-4726).
  action WordsAnswer(t: int, c: Call, ans: str, u: int): bool = all { th.get(t).inflight.contains(c), u > clock, WordsAnswerDo(t, c, ans, u) }
  action WordsAnswerDo(t: int, c: Call, ans: str, u: int): bool = {
    val x = th.get(t)
    val y = { ...x, inflight: x.inflight.exclude(Set(c)) }
    val pending = y.rec.sleep == "wordsPending"
    val failed = not(pending) or ans == "error"
    val rec1 = if (not(pending)) y.rec
               else if (ans == "error") parkWordsFailed(y.rec)
               else parkWordsAnswered(y.rec, if (ans == "topic") FAR else u, ans != "time", c.byAgent)
    val y1 = { ...y, rec: rec1 }
    val y2 = if (pending and ans == "error" and bucket(rec1, clock) == "inbox") kickQueue(y1) else y1        // 114
    val y3 = if (failed and c.byAgent and c.afterCheck and bucket(y2.rec, clock) == "inbox") { ...y2, rec: { ...y2.rec, unread: true } } else y2
    val misleading = failed and c.byAgent and bucket(y3.rec, clock) != "inbox"
    val ev = { kind: "wordsAnswer", t: t, cause: ans, sleep: x.rec.sleep, by: if (c.byAgent) "agent" else "mike",
               prePlace: x.rec.place, postPlace: rec1.place, epoch: x.rec.epoch, dup: false, postTurn: y3.turn,
               unreadSet: false, stale: pending and (x.rec.askId != c.id or x.rec.byAgent != c.byAgent) }
    commit(clock, th.set(t, y3), disk, procs, appWatch, saveFails, fresh, th, true, Set(), Set(), Set(ev), misleading, "WordsAnswer")
  }

  // hibernation.ts:164-206 wakeForTopic: Mike's topic wakes it (173);
  // its agent's gets a check (183-205).
  action LibrarianHears(t: int): bool = all {
    ownerOk(t), th.get(t).rec.sleep == "words", th.get(t).rec.topic, th.get(t).rec.place != "archived", bucket(th.get(t).rec, clock) == "snoozed",
    LibrarianDo(t),
  }
  action LibrarianDo(t: int): bool = {
    val x = th.get(t)
    val nx = if (not(x.rec.byAgent)) wakeTh(x, "topic", false) else wakeToCheckTh(x, "topicCheck")
    commit(clock, th.set(t, nx), disk, procs, appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "LibrarianHears")
  }

  // app-restarts.ts:302, 316-337 tell: off the list; archived gets the note
  // only (321-330); else a runner message (332) through sendTo.
  action AppTells(t: int): bool = all { APP_WAITS, appWatch.contains(t), ownerOk(t), AppTellsDo(t) }
  action AppTellsDo(t: int): bool = {
    val x = th.get(t)
    val nx = if (x.rec.place == "archived") x else sendToTh(x, false, "appRestart", false)
    commit(clock, th.set(t, nx), disk, procs, appWatch.exclude(Set(t)), saveFails, fresh, th, true, Set(), Set(), Set(), false, "AppTells")
  }

  // A thread.json save starts or stops failing.
  action SaveFault(t: int): bool = all {
    SAVE_FAULTS,
    commit(clock, th, disk, procs, appWatch,
           if (saveFails.contains(t)) saveFails.exclude(Set(t)) else saveFails.union(Set(t)), fresh,
           th, true, Set(), Set(), Set(), false, "SaveFault"),
  }

  action Done = all {
    clock == MAX_T,
    commit(clock, th, disk, procs, appWatch, saveFails, fresh, th, true, Set(), Set(), Set(), false, "Done"),
  }

  pure val ENDS = Set("nothing", "you", "fail", "snooze", "snoozeRestart", "wordsLocal", "words", "waitFor", "app", "archive")

  action threadStep = {
    nondet t = THREADS.oneOf()
    nondet kind = Set("time", "timeOrEmpty", "restart").oneOf()
    nondet u = 1.to(MAX_T + 1).oneOf()
    nondet local = Set(true, false).oneOf()
    nondet end = ENDS.oneOf()
    nondet target = THREADS.oneOf()
    nondet c = th.get(t).inflight.union(Set(NO_CALL)).oneOf()
    nondet ans = Set("time", "topic", "both", "error").oneOf()
    any {
      TimerFires(t),
      MikeSnooze(t, kind, u),
      MikeUnsnooze(t),
      MikeArchive(t),
      MikeUnarchive(t),
      MikeWords(t, local, u),
      MikeMessage(t),
      OtherMessage(t),
      TurnEnds(t, end, target, u),
      WordsAnswer(t, c, ans, u),
      LibrarianHears(t),
      AppTells(t),
      SaveFault(t),
    }
  }

  action runnerStep = {
    nondet r = RUNNERS.oneOf()
    nondet crash = Set(true, false).oneOf()
    any {
      Flush(r),
      InboxTimerFires(r),
      Mirror(r),
      SchedulesLoad(r),
      Listen(r),
      Restart(r, crash),
    }
  }

  action step = any { Tick, threadStep, runnerStep, Done }

  // ------------------------------------------------- focused steps
  // The same actions with fewer choices, to reach one scenario in a few
  // samples (quint run --step=...). They add no behaviour of their own.
  // Its agent hibernates in words twice while the first answer is out.
  action stepWords = {
    nondet c = th.get(0).inflight.union(Set(NO_CALL)).oneOf()
    nondet ans = Set("time", "topic", "both", "error").oneOf()
    any { Flush(0), MikeMessage(0), TurnEnds(0, "words", 1, MAX_T), all { c != NO_CALL, WordsAnswer(0, c, ans, MAX_T) } }
  }
  // wait_for_app_restart, then another sleep, then the app restarts.
  action stepApp = any {
    Flush(0), MikeMessage(0), TurnEnds(0, "app", 1, MAX_T), TurnEnds(0, "you", 1, MAX_T), TurnEnds(0, "snooze", 1, MAX_T),
    MikeSnooze(0, "time", MAX_T), AppTells(0),
  }
  // A sleep ends by its time, and the runner dies before the flush.
  action stepCrash = any { Tick, Flush(0), MikeSnooze(0, "time", 1), TimerFires(0), Restart(0, true), SchedulesLoad(0), Listen(0) }
  // Or-if-inbox-empties with the other threads leaving the Inbox, restarts and failed saves.
  action stepIE = {
    nondet t = Set(1, 2).oneOf()
    nondet crash = Set(true, false).oneOf()
    any {
      Tick, Flush(0), InboxTimerFires(0), Mirror(0), SchedulesLoad(0), Listen(0), Restart(0, crash),
      MikeSnooze(0, "timeOrEmpty", MAX_T), MikeArchive(t), MikeUnarchive(t), SaveFault(t),
    }
  }
  // The same with a planned restart and no undo: the shortest way to the armed set's loss.
  action stepIERestart = {
    nondet t = Set(1, 2).oneOf()
    any {
      Tick, Flush(0), InboxTimerFires(0), Mirror(0), SchedulesLoad(0), Listen(0), Restart(0, false),
      MikeSnooze(0, "timeOrEmpty", MAX_T), MikeArchive(t),
    }
  }
  // The same with another thread's thread.json failing to save.
  action stepIEDisk = {
    nondet t = Set(1, 2).oneOf()
    any {
      Tick, Flush(0), InboxTimerFires(0),
      all { th.get(0).rec.sleep == "none", MikeSnooze(0, "timeOrEmpty", MAX_T) }, MikeArchive(t), SaveFault(t),
    }
  }
  // Two or-if-inbox-empties sleepers, one with something queued from before:
  // Mike's message starts a turn, a schedule's queues behind it, Mike
  // hibernates it mid-turn (the queue stays, runner.ts:4888), then the other.
  action stepIEQueue = any {
    Tick, Flush(0), InboxTimerFires(0),
    all { th.get(0).rec.epoch == NONE, not(th.get(0).turn), MikeMessage(0) },
    all { th.get(0).turn, not(th.get(0).rec.qRunner), OtherMessage(0) },
    all { th.get(0).turn, th.get(0).rec.qRunner, th.get(0).rec.epoch == NONE, MikeSnooze(0, "timeOrEmpty", MAX_T) },
    all { th.get(0).interrupting, TurnEnds(0, "you", 1, MAX_T) },
    all { th.get(0).rec.epoch != NONE, th.get(1).rec.epoch == NONE, MikeSnooze(1, "timeOrEmpty", MAX_T) },
    all { th.get(1).rec.epoch != NONE, not(th.get(0).turn), MikeArchive(2) },
  }
  // Two sleepers that never slept before; one may be starred (main1_starred).
  action stepIETwo = {
    nondet t = Set(0, 1).oneOf()
    any { Tick, Flush(0), InboxTimerFires(0), all { th.get(t).rec.epoch == NONE, MikeSnooze(t, "timeOrEmpty", MAX_T) }, MikeArchive(2) }
  }
  // Two runners, one sleeper each, the rest archived (main2).
  action stepTwoMacs = {
    nondet r = RUNNERS.oneOf()
    nondet t = Set(1, 3).oneOf()
    any {
      Tick, Flush(r), InboxTimerFires(r), Mirror(r),
      MikeSnooze(0, "timeOrEmpty", MAX_T), MikeSnooze(2, "timeOrEmpty", MAX_T), MikeArchive(t),
    }
  }
  // Waits on other threads, with archives and finishes around them.
  action stepWaits = {
    nondet t = THREADS.oneOf()
    nondet x = THREADS.oneOf()
    nondet e = Set("nothing", "waitFor", "archive", "you").oneOf()
    nondet crash = Set(true, false).oneOf()
    any {
      Tick, Flush(0), TimerFires(t), MikeMessage(t), MikeArchive(t), MikeUnarchive(t), TurnEnds(t, e, x, MAX_T),
      Restart(0, crash), SchedulesLoad(0), Listen(0),
    }
  }
  // Words with a topic: the librarian, the latest time, checks.
  action stepTopic = {
    nondet c = th.get(0).inflight.union(Set(NO_CALL)).oneOf()
    nondet ans = Set("topic", "both").oneOf()
    nondet e = Set("nothing", "words", "you", "fail").oneOf()
    nondet crash = Set(true, false).oneOf()
    any {
      Tick, Flush(0), TimerFires(0), MikeMessage(0), MikeSnooze(0, "time", MAX_T), MikeUnsnooze(0), MikeArchive(0), MikeUnarchive(0),
      TurnEnds(0, e, 1, MAX_T), all { c != NO_CALL, WordsAnswer(0, c, ans, 3) }, LibrarianHears(0),
      Restart(0, crash), SchedulesLoad(0), Listen(0),
    }
  }

  // Its agent's words with a topic and a latest time, reaching that time.
  action stepLate = {
    nondet c = th.get(0).inflight.union(Set(NO_CALL)).oneOf()
    nondet e = Set("nothing", "words", "you", "fail", "snooze").oneOf()
    any {
      Tick, Flush(0), TimerFires(0), LibrarianHears(0),
      all { th.get(0).rec.epoch == NONE, not(th.get(0).turn), MikeMessage(0) },
      all { th.get(0).rec.epoch == NONE, TurnEnds(0, "words", 1, MAX_T) },
      all { th.get(0).rec.epoch != NONE, TurnEnds(0, e, 1, MAX_T) },
      all { c != NO_CALL, WordsAnswer(0, c, "both", 3) },
    }
  }

  // Mike hibernates it mid-turn for a short while, with something queued.
  action stepEarly = {
    nondet u = Set(1, 2).oneOf()
    any {
      Tick, Flush(0), TimerFires(0), MikeMessage(0), OtherMessage(0), MikeArchive(0), MikeUnarchive(0),
      all { th.get(0).turn, MikeSnooze(0, "time", u) }, TurnEnds(0, "you", 1, MAX_T),
    }
  }

  // ----------------------------------------------------------- invariants
  // A trigger only ends the kind of sleep it is for.
  val inv_WakeMatchesSleep = evs.forall(e => e.kind != "wake" or wakeFits(e))
  // The same sleep is never ended twice (a second "Woke up" / a second check turn).
  val inv_NoDoubleWake = evs.forall(e => e.kind != "wake" or not(e.dup))
  // A sleep ending inside the archive is quiet: still archived, no unread mark, no turn.
  val inv_ArchivedWakeQuiet = evs.forall(e =>
    e.kind != "wake" or e.prePlace != "archived"
    or e.cause == "mikeMessage" or e.cause == "otherMessage" or e.cause == "waits" or e.cause == "appRestart"
    or (e.postPlace == "archived" and not(e.postTurn) and not(e.unreadSet)))
  // A turn only starts on a thread in the inbox by the clock (placeBucket): never asleep or archived.
  val inv_NoTurnStartAway = evs.forall(e => e.kind != "turnStart" or e.cause == "inbox")
  // Stricter: not on a thread whose sleep hasn't been ended yet (its time passed, its timer not fired yet).
  val inv_NoTurnStartBeforeWake = evs.forall(e => e.kind != "turnStart" or e.postPlace == "inbox")
  // Its agent's own sleep never hides a message of Mike's waiting in its queue.
  val inv_AgentSleepHidesNoMikeMessage = THREADS.forall(t => not(agentSleep(th.get(t).rec) and th.get(t).rec.qMike))
  // Missed wake: a waiter whose waited-on thread here has finished or been
  // archived is never left asleep on a listening runner.
  val inv_NoMissedWaitWake = THREADS.forall(t => not(procs.get(OWNER.get(t)).phase == "listening" and waitMet(th, t, clock)))
  // Words pending with no model call to answer them would sleep for ever.
  val inv_NoOrphanWordsPending = THREADS.forall(t =>
    not(th.get(t).rec.sleep == "wordsPending" and th.get(t).inflight.size() == 0 and procs.get(OWNER.get(t)).phase == "listening"))
  // A sleep whose time has come is ended within LATE ticks on a listening runner.
  val inv_TimedSleepEnds = THREADS.forall(t =>
    not(procs.get(OWNER.get(t)).phase == "listening" and timerDue(t) and dueBy(t) < clock))
  // A check woken quietly is never left with nothing showing (no turn, nothing queued, not unread, not
  // stopped) unless Mike has acted on it since.
  val inv_CheckNotSilent = THREADS.forall(t => {
    val x = th.get(t)
    not(and { x.rec.checkOwed, x.rec.place == "inbox", x.rec.sleep == "none", not(x.turn), not(x.rec.qRunner), not(x.rec.qMike),
              not(x.rec.unread), x.rec.status == "idle", procs.get(OWNER.get(t)).phase == "listening", not(mikeTouched.get(t)) })
  })
  // An answer (or a failure) from the model applies to the ask it was made for.
  val inv_NoStaleWordsAnswer = evs.forall(e => e.kind != "wordsAnswer" or not(e.stale))
  // "Not hibernated, as the agent was asked to" is never said of a thread that is hibernating.
  val inv_NoMisleadingNote = not(misleadingNote)
  // Bounded liveness: an or-inbox-empty sleeper that saw the Inbox with
  // something in it while it slept (and no restart since) is woken within
  // K_IE ticks of the whole Inbox staying empty with every runner up.
  def ieStuck(t: int, ignoreRestarts: bool): bool = {
    val rec = th.get(t).rec
    and {
      ieSleeper(rec, clock), fullSeenEpoch.get(t) == rec.epoch,
      ignoreRestarts or restartedIn.get(t) != rec.epoch,
      emptySinceT != NONE, clock - emptySinceT >= K_IE,
    }
  }
  val inv_IEWakesWhenEmpty = THREADS.forall(t => not(ieStuck(t, false)))
  // The same across restarts (expected to fail: the armed set is memory only, accepted).
  val inv_IEWakesWhenEmptyAcrossRestarts = THREADS.forall(t => not(ieStuck(t, true)))
  // One at a time: at most one thread woken by the Inbox emptying is back and untouched, per runner / overall.
  val inv_OneIEWakePerRunner = RUNNERS.forall(r => THREADS.filter(t => OWNER.get(t) == r and ieWoken.get(t)).size() <= 1)
  val inv_OneIEWakeGlobal = THREADS.filter(t => ieWoken.get(t)).size() <= 1

  val inv_All = and {
    inv_WakeMatchesSleep, inv_NoDoubleWake, inv_ArchivedWakeQuiet, inv_NoTurnStartAway, inv_AgentSleepHidesNoMikeMessage,
    inv_NoMissedWaitWake, inv_NoOrphanWordsPending, inv_TimedSleepEnds, inv_CheckNotSilent, inv_NoStaleWordsAnswer,
    inv_NoMisleadingNote, inv_IEWakesWhenEmpty, inv_OneIEWakePerRunner,
  }
  // The ones expected to hold in every variant (the rest have findings).
  val inv_Core = and {
    inv_ArchivedWakeQuiet, inv_NoTurnStartAway, inv_AgentSleepHidesNoMikeMessage, inv_NoMissedWaitWake,
    inv_NoOrphanWordsPending, inv_CheckNotSilent, inv_TimedSleepEnds,
  }

  // ------------------------------------------- witnesses (should be violated)
  def wokeBy(cause: str): bool = evs.exists(e => e.kind == "wake" and e.cause == cause)
  val witness_InboxEmptyWake = not(wokeBy("inboxEmpty"))
  val witness_WaitsWake = not(wokeBy("waits"))
  val witness_TopicCheck = not(wokeBy("topicCheck"))
  val witness_LateCheck = not(wokeBy("lateCheck"))
  val witness_RestartWake = not(wokeBy("restart"))
  val witness_MessageWakesSleeper = not(wokeBy("mikeMessage"))
  val witness_AppRestartWake = not(wokeBy("appRestart"))
  val witness_ArchivedQuietWake = not(evs.exists(e => e.kind == "wake" and e.prePlace == "archived" and e.postPlace == "archived"))
  val witness_WordsAnswered = not(evs.exists(e => e.kind == "wordsAnswer" and e.cause != "error"))
  val witness_CheckTurn = not(THREADS.exists(t => th.get(t).turn and th.get(t).turnCheck))
  val witness_TwoInboxEmptyWoken = not(THREADS.filter(t => ieWoken.get(t)).size() >= 2)
  val witness_Crash = lastAction != "Crash"
  // An older call's failure ends the newer ask's sleep (B4's worse half).
  val witness_StaleErrorWakes = not(evs.exists(e => e.kind == "wordsAnswer" and e.cause == "error" and e.stale))
}

// ------------------------------------------------------------ variants
// One runner (the M5), three threads: every protocol path but the two-Mac
// one. Crashes before a flush on.
module main1 {
  import hibernate_wake(N = 3, R = 1, OWNER = Map(0 -> 0, 1 -> 0, 2 -> 0), STARRED = Set(), MAX_T = 8, SETTLE = 2, LATE = 1,
    K_IE = 4, MAX_FRESH = 6, SAVE_FAULTS = false, CRASHES = true, FLUSH_FIRST = true, APP_WAITS = true, MAX_RESTARTS = 2).*
}
// The same with no crashes (planned restarts only) and no app waits: what's left when
// the crash window and the app list are out of the picture.
module main1_planned {
  import hibernate_wake(N = 3, R = 1, OWNER = Map(0 -> 0, 1 -> 0, 2 -> 0), STARRED = Set(), MAX_T = 8, SETTLE = 2, LATE = 1,
    K_IE = 4, MAX_FRESH = 6, SAVE_FAULTS = false, CRASHES = false, FLUSH_FIRST = true, APP_WAITS = false, MAX_RESTARTS = 2).*
}
// thread.json saves can fail.
module main1_disk {
  import hibernate_wake(N = 3, R = 1, OWNER = Map(0 -> 0, 1 -> 0, 2 -> 0), STARRED = Set(), MAX_T = 8, SETTLE = 2, LATE = 1,
    K_IE = 4, MAX_FRESH = 6, SAVE_FAULTS = true, CRASHES = false, FLUSH_FIRST = true, APP_WAITS = false, MAX_RESTARTS = 2).*
}
// A starred thread among the sleepers.
module main1_starred {
  import hibernate_wake(N = 3, R = 1, OWNER = Map(0 -> 0, 1 -> 0, 2 -> 0), STARRED = Set(0), MAX_T = 8, SETTLE = 2, LATE = 1,
    K_IE = 4, MAX_FRESH = 6, SAVE_FAULTS = false, CRASHES = false, FLUSH_FIRST = true, APP_WAITS = false, MAX_RESTARTS = 2).*
}
// Two runners (two Macs), two threads each.
module main2 {
  import hibernate_wake(N = 4, R = 2, OWNER = Map(0 -> 0, 1 -> 0, 2 -> 1, 3 -> 1), STARRED = Set(), MAX_T = 8, SETTLE = 2, LATE = 1,
    K_IE = 4, MAX_FRESH = 6, SAVE_FAULTS = false, CRASHES = false, FLUSH_FIRST = true, APP_WAITS = false, MAX_RESTARTS = 2).*
}
// Small enough for TLC: two threads, one runner.
module tlc1 {
  import hibernate_wake(N = 2, R = 1, OWNER = Map(0 -> 0, 1 -> 0), STARRED = Set(), MAX_T = 5, SETTLE = 2, LATE = 1,
    K_IE = 4, MAX_FRESH = 3, SAVE_FAULTS = false, CRASHES = true, FLUSH_FIRST = true, APP_WAITS = true, MAX_RESTARTS = 2).*
}
