// -*- mode: Bluespec; -*-
/**
 * Threadbear: schedule leasing across runner processes, as implemented on
 * 4 Dec 2026 (commit 78cbf0b3e). Notes, citations and findings:
 * spec/notes/schedule-leasing.md.
 *
 * WHAT IS MODELLED
 * One owned `schedules` row in Convex (convex/sync.ts) for a schedule that
 * starts a NEW THREAD each run (the case with no idempotency at the
 * receiving end: a schedule sent to an existing thread is deduplicated by
 * its run id, runner.ts:2617-2630). Two runner processes P1, P2 of the
 * schedule's own runnerId share one data folder (schedule-runs/ files).
 * P1 starts as the live process; it can stop as a handover (draining:
 * in-flight awaits finish, new threads refused, P2 may start beside it) or
 * as an exit (a signal may still let a new thread through; P2 waits for the
 * lock), or crash. P2 starts only once P1 is draining or dead (one runner
 * per data dir: lock.ts:15-48; the handover stops the scheduler before the
 * lock is released, main.ts:2686 vs 2786; exit: main.ts:229). An editor E is the main
 * Mac (owner key) editing or deleting the row from ITS OWN subscription
 * view (schedules.ts:1348-1462 with `away`), which may lag.
 *
 * TIME: 1 tick = 40 s of Convex time. The claim lasts CLAIM_T = 3 ticks
 * (120 s, CLAIM_MS sync.ts:2832); a held claim is re-taken every RENEW_T =
 * 1 tick (code: 45 s, CLAIM_RENEW_MS schedules.ts:121; 40 s here only adds
 * behaviours, as timers may fire arbitrarily late in the model). The cron
 * is due at ticks 1, 4, 7 (slots 1..3); slot 4 (BEYOND) is past MAX_T. All
 * processes share one clock (same machine); the lease is judged only on
 * Convex's clock (sync.ts:3119-3124), renewals use relative timers.
 *
 * ACTION -> CODE
 *  Tick             time passes; timers can be late (Mac sleep, busy loop)
 *  OnRows(p)        Scheduler.onRows + overlayUnrecorded   schedules.ts:948-979, 1634-1666
 *  TickAdopt(p)     backendTick ranElsewhere (run file of the other process) schedules.ts:1901, 1732-1740
 *  TickClaim(p)     backendTick due check, slotRan, claim, hold   schedules.ts:1899-1908; sync.ts:3103-3127
 *  CheckDone(p)     check finished: stopped?, stillDue, 'later'   schedules.ts:1918-1927, 2050-2057
 *  Confirm(p)       confirmed() then stillDue                     schedules.ts:1931-1935, 1719-1727
 *  SendFinish(p)    send() -> createAfterModelProbe; plan/finish; recordRun's saveRun
 *                   schedules.ts:1966-1973, 2292-2400, 2445-2461, 1573-1590; runner.ts:1363-1374;
 *                   draining refusal runner/new-threads.ts:322
 *  Record(p)        recordRuns -> scheduleRan                     schedules.ts:1595-1624; sync.ts:3147-3207
 *  Renew(p)         hold's timer re-takes the claim               schedules.ts:1680-1702
 *  Stop(1)          scheduler.stop(), draining (handover) or exiting; holds let go
 *                   schedules.ts:839-857; main.ts:2590, 2686; restart.ts:592
 *  Crash(p)         process gone; memory lost, files kept
 *  Start(2)         start(): readRuns into unrecorded             schedules.ts:768-809 (802)
 *  OwnRename/OwnPause(p)  updateNow -> put -> saveSchedule on the own runner
 *                   schedules.ts:1348-1462, 1063-1074; sync.ts:2992-3033
 *  ESync/ERename/EPause   the main Mac's view / its edits of this runner's row (same code, `away`)
 *  EDelete          deleteSchedule                                sync.ts:3036-3050
 *
 * FAULTS: a Convex call's answer can be lost after it committed or before it
 * reached Convex (`net`); mutations are atomic. Subscriptions lag (OnRows
 * fires whenever). A stopped process finishes in-flight awaits. Optional
 * (DISK_FAULTS): saveRun's write fails (it only logs, schedules.ts:1767-1770;
 * the cloud box's disk did fill, THREADBEAR-1R).
 *
 * BOUNDS (constants): MAX_T ticks, MAX_RUNS sends (<= 3), MAX_UPD saves.
 * The main_* modules use 10/3/3; the *_small ones 5/2/2 (for TLC).
 *
 * RUNNING: `step` is the full relation (use it with quint verify).
 * `step_lease` and `step_ownEdits` are narrower random walks, and the
 * `script_*` actions replay each counterexample deterministically
 * (`quint run --step=script_... --max-samples=1`); all are sub-relations of
 * `step`, built from the same actions with legal arguments.
 * Check `inv_Core` on the non-fixed variants (`inv_All` also has
 * NoResurrect, which fails there in 3 steps) and `inv_All` on the fixed ones.
 * Commands and expected results: spec/notes/schedule-leasing.md, section 10.
 */
module scheduleLeasing {
  // ----------------------------------------------------------- parameters
  // The schedule is a one-off (`at` = slot 1) rather than a cron.
  const ONEOFF: bool
  // The main Mac saves (renames, pauses/resumes) this runner's schedule from
  // its own view. Deletes from elsewhere happen in every variant.
  const EDITOR_SAVES: bool
  // saveRun's file write can fail.
  const DISK_FAULTS: bool
  // Proposed fixes (not in the code): see saveFixed and ranRow.
  const FIX: bool

  pure val NONE = 0
  // Bounds: ticks, sends (run ids 1..MAX_RUNS, at most 3), saves.
  const MAX_T: int
  pure val CLAIM_T = 3
  pure val RENEW_T = 1
  pure val BEYOND = 4
  const MAX_RUNS: int
  const MAX_UPD: int
  pure val PROCS = Set(1, 2)
  pure val SLOTS = Set(1, 2, 3)
  pure val RUN_ID_SET = Set(1, 2, 3)
  // Insertion order of the runner's `unrecorded` Map (ids grow with time).
  pure val RUN_IDS = [1, 2, 3]
  pure val NETS = Set("ok", "lostCommitted", "lostBefore")

  pure def dueAt(s: int): int = if (s == 1) 1 else if (s == 2) 4 else if (s == 3) 7 else 100
  pure def planAfter(t: int): int = if (t < 1) 1 else if (t < 4) 2 else if (t < 7) 3 else BEYOND
  // plan() (schedules.ts:2445-2454): none while paused or finished; a
  // one-off's own time; a cron's next time after now, however many missed.
  pure def planned(paused: bool, fin: bool, t: int): int =
    if (paused or fin) NONE else if (ONEOFF) 1 else planAfter(t)

  // ---------------------------------------------------------------- types
  // A schedule as a runner's items hold it (the subscription row, with
  // overlays and in-place plan()/finish() after a send).
  type View = { known: bool, exists: bool, next: int, paused: bool, fin: bool, upd: int, lastAt: int, lastId: int }
  // The Convex row: nextRunAt, paused, finishedAt, updatedAt (a version),
  // lastRun (at, and the run's identity = its new thread id), claim.
  type Row = { exists: bool, next: int, paused: bool, fin: bool, upd: int, lastAt: int, lastId: int, holder: int, until: int }
  // An unrecorded run in a process's memory (HeldRun).
  type Entry = { has: bool, expUpd: int, acked: bool }
  // Its schedule-runs/ file (UnrecordedRun, without `acked`).
  type DiskEntry = { has: bool, expUpd: int }
  // What a sent run says (ran()'s arguments): its slot, time, next time.
  type RunInfo = { slot: int, at: int, next: int, fin: bool, by: int, upd0: int }
  // st: off | on | draining | exiting | dead.  pc (this schedule's step in backendTick):
  // idle | checking | confirm | sending | recording.
  // sv/svLive: the record object backendTick holds; onRows replaces items
  // with new objects, so after one, plan()/finish() no longer reach items.
  type Proc = { st: str, view: View, pc: str, slot: int, holdOn: bool, holdSlot: int, holdNext: int, mem: int -> Entry, sv: View, svLive: bool }
  type Ghost = {
    sends: int -> int, sentNoClaim: bool, deleted: bool, resurrected: bool, lostSlot: bool,
    adopted: bool, lostAnswer: bool, staleSave: bool, lapsedMidHold: bool, restartMidHold: bool,
    sentByNew: bool, timingRefused: bool, retold: bool
  }

  pure val emptyEntry: Entry = { has: false, expUpd: 0, acked: false }
  pure val noDisk: DiskEntry = { has: false, expUpd: 0 }
  pure val noRun: RunInfo = { slot: 0, at: 0, next: 0, fin: false, by: 0, upd0: 0 }
  pure val emptyMem: int -> Entry = RUN_ID_SET.mapBy(_ => emptyEntry)
  pure val row0: Row = { exists: true, next: 1, paused: false, fin: false, upd: 0, lastAt: -1, lastId: NONE, holder: NONE, until: 0 }
  pure def rowView(r: Row): View = { known: true, exists: r.exists, next: r.next, paused: r.paused, fin: r.fin, upd: r.upd, lastAt: r.lastAt, lastId: r.lastId }
  pure val unknownView: View = { known: false, exists: false, next: NONE, paused: false, fin: false, upd: 0, lastAt: -1, lastId: NONE }

  // ---------------------------------------------------------------- state
  var now: int
  var row: Row
  var procs: int -> Proc
  var disk: int -> DiskEntry
  var runs: int -> RunInfo
  var runSeq: int
  var updSeq: int
  var ed: View
  var g: Ghost
  var lastAction: str

  // ------------------------------------------------------- Convex (atomic)
  // claimSchedule, kind 'due' (sync.ts:3116-3125).
  pure def claimOk(r: Row, p: int, slot: int, t: int): bool =
    r.exists and not(r.holder != NONE and r.until > t and r.holder != p) and not(r.paused) and r.next == slot
  pure def claimed(r: Row, p: int, t: int): Row = { ...r, holder: p, until: t + CLAIM_T }
  // releaseSchedule (sync.ts:3131-3142): the holder's claim only, lapsed or not.
  pure def released(r: Row, p: int): Row = if (r.exists and r.holder == p) { ...r, holder: NONE, until: 0 } else r
  // scheduleRan (sync.ts:3160-3206). FIX also records a one-off's finish
  // when an edit came in meanwhile (its `at` can't change in this model).
  pure def ranRow(r: Row, p: int, id: int, info: RunInfo, expUpd: int): Row =
    if (not(r.exists)) r
    else {
      val older = r.lastId != NONE and info.at < r.lastAt
      val seen = older or r.lastId == id
      val timing = r.upd == expUpd and not(older)
      val clear = r.holder == p and timing
      val finAnyway = FIX and info.fin and not(older)
      {
        exists: true,
        paused: r.paused,
        upd: r.upd,
        lastAt: if (seen) r.lastAt else info.at,
        lastId: if (seen) r.lastId else id,
        holder: if (clear) NONE else r.holder,
        until: if (clear) 0 else r.until,
        next: if (timing) info.next else if (finAnyway) NONE else r.next,
        fin: if (timing) info.fin else if (finAnyway) true else r.fin,
      }
    }
  // saveSchedule as it is (sync.ts:2992-3033): the whole row from the
  // saver's view; inserted if missing (owner key, or the runner's own key:
  // scheduleIdTaken only bars other runners, sync.ts:2908-2918); the claim
  // kept only if nextRunAt is the same (3028).
  pure def saveAsIs(r: Row, doc: View, newUpd: int): Row = {
    val keep = r.exists and r.next == doc.next
    { exists: true, next: doc.next, paused: doc.paused, fin: doc.fin, upd: newUpd, lastAt: doc.lastAt, lastId: doc.lastId,
      holder: if (keep) r.holder else NONE, until: if (keep) r.until else 0 }
  }
  // Proposed: run state (lastRun, finishedAt, and nextRunAt unless the edit
  // replans) stays the row's; an update never recreates a deleted row.
  pure def saveFixed(r: Row, doc: View, newUpd: int, replan: bool): Row =
    if (not(r.exists)) r
    else {
      val nx = if (replan) (if (r.fin) NONE else doc.next) else r.next
      val keep = r.next == nx
      { exists: true, next: nx, paused: doc.paused, fin: r.fin, upd: newUpd, lastAt: r.lastAt, lastId: r.lastId,
        holder: if (keep) r.holder else NONE, until: if (keep) r.until else 0 }
    }
  pure def saveRow(r: Row, doc: View, newUpd: int, replan: bool): Row =
    if (FIX) saveFixed(r, doc, newUpd, replan) else saveAsIs(r, doc, newUpd)

  // --------------------------------------------------------- runner helpers
  type Ov = { view: View, mem: int -> Entry, disk: int -> DiskEntry }
  pure def forget(o: Ov, id: int): Ov = { ...o, mem: o.mem.set(id, emptyEntry), disk: o.disk.set(id, noDisk) }
  // One run of overlayUnrecorded (schedules.ts:1635-1665).
  pure def ovStep(o: Ov, id: int, rs: int -> RunInfo): Ov = {
    val e = o.mem.get(id)
    val r = rs.get(id)
    val v = o.view
    if (not(e.has)) o
    else if (not(v.exists) or (v.lastId != NONE and v.lastAt > r.at)) forget(o, id)
    else {
      val recorded = v.lastId == id
      val stale = v.next == r.slot and not(v.paused)
      if ((recorded or e.acked) and not(stale)) forget(o, id)
      else {
        val refresh = stale and v.upd != e.expUpd
        val e2 = if (refresh) { has: true, expUpd: v.upd, acked: false } else if (stale and e.acked) { ...e, acked: false } else e
        val d2 = if (refresh) o.disk.set(id, { has: true, expUpd: v.upd }) else o.disk
        val v2 = if (not(recorded)) { ...v, lastAt: r.at, lastId: id } else v
        val v3 = if (v2.upd == e2.expUpd) { ...v2, next: r.next, fin: if (r.fin) true else v2.fin } else v2
        { view: v3, mem: o.mem.set(id, e2), disk: d2 }
      }
    }
  }
  pure def overlay(v: View, m: int -> Entry, d: int -> DiskEntry, rs: int -> RunInfo): Ov =
    RUN_IDS.foldl({ view: v, mem: m, disk: d }, (o, id) => ovStep(o, id, rs))

  pure def dueIn(v: View, t: int): bool = v.known and v.exists and not(v.paused) and v.next != NONE and dueAt(v.next) <= t
  // stillDue (schedules.ts:2050-2057) on top of stillClaimed (2071-2083).
  pure def stillDue(v: View, slot: int): bool = v.exists and not(v.paused) and not(v.fin) and v.next == slot
  pure def slotRan(m: int -> Entry, rs: int -> RunInfo, slot: int): bool = RUN_ID_SET.exists(id => m.get(id).has and rs.get(id).slot == slot)
  pure def diskSlot(d: int -> DiskEntry, rs: int -> RunInfo, slot: int): bool = RUN_ID_SET.exists(id => d.get(id).has and rs.get(id).slot == slot)
  pure def letGo(pr: Proc): Proc = { ...pr, holdOn: false }
  pure def stopped(st: str): bool = st == "draining" or st == "exiting"
  pure def alive(st: str): bool = st == "on" or stopped(st)
  pure def inFlight(pc: str): bool = pc == "checking" or pc == "confirm" or pc == "sending"

  // ----------------------------------------------------------------- init
  action init = all {
    now' = 0,
    row' = row0,
    procs' = PROCS.mapBy(p => {
      st: if (p == 1) "on" else "off",
      view: if (p == 1) rowView(row0) else unknownView,
      pc: "idle", slot: NONE, holdOn: false, holdSlot: NONE, holdNext: 0, mem: emptyMem,
      sv: unknownView, svLive: false,
    }),
    disk' = RUN_ID_SET.mapBy(_ => noDisk),
    runs' = RUN_ID_SET.mapBy(_ => noRun),
    runSeq' = 0,
    updSeq' = 0,
    ed' = rowView(row0),
    g' = {
      sends: SLOTS.mapBy(_ => 0), sentNoClaim: false, deleted: false, resurrected: false, lostSlot: false,
      adopted: false, lostAnswer: false, staleSave: false, lapsedMidHold: false, restartMidHold: false,
      sentByNew: false, timingRefused: false, retold: false,
    },
    lastAction' = "init",
  }

  // ------------------------------------------------------------- actions
  action Tick = all {
    now < MAX_T,
    now' = now + 1,
    row' = row, procs' = procs, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed,
    g' = { ...g, lapsedMidHold: g.lapsedMidHold or PROCS.exists(p => procs.get(p).holdOn and row.holder == p and row.until <= now + 1) },
    lastAction' = "Tick",
  }

  // The subscription delivers the row as it is now (a lagging one just
  // hasn't fired yet). schedules.ts:948-979; 949: nothing once stopped.
  action OnRows(p: int): bool = {
    val pr = procs.get(p)
    val o = overlay(rowView(row), pr.mem, disk, runs)
    all {
      pr.st == "on",
      procs' = procs.set(p, { ...pr, view: o.view, mem: o.mem, svLive: false }),
      disk' = o.disk,
      now' = now, row' = row, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed, g' = g,
      lastAction' = "OnRows",
    }
  }

  // ranElsewhere: a run file for the due slot (the other process's) is taken
  // on, and the slot is not claimed (schedules.ts:1901, 1732-1740).
  action TickAdopt(p: int): bool = {
    val pr = procs.get(p)
    val s = pr.view.next
    all {
      pr.st == "on", pr.pc == "idle", dueIn(pr.view, now),
      not(slotRan(pr.mem, runs, s)), diskSlot(disk, runs, s),
      procs' = procs.set(p, { ...pr, mem: RUN_ID_SET.mapBy(id =>
        if (not(pr.mem.get(id).has) and disk.get(id).has and runs.get(id).slot == s) { has: true, expUpd: disk.get(id).expUpd, acked: false }
        else pr.mem.get(id)) }),
      g' = { ...g, adopted: true },
      now' = now, row' = row, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed,
      lastAction' = "TickAdopt",
    }
  }

  // backendTick: due by the runner's view, not run here, no file for it;
  // claim; on a yes, hold it (schedules.ts:1899-1908). A lost answer reads
  // as no (the .catch), whether or not the claim committed.
  action TickClaim(p: int, net: str): bool = {
    val pr = procs.get(p)
    val s = pr.view.next
    val ok = claimOk(row, p, s, now)
    all {
      pr.st == "on", pr.pc == "idle", dueIn(pr.view, now),
      not(slotRan(pr.mem, runs, s)), not(diskSlot(disk, runs, s)),
      row' = if (ok and net != "lostBefore") claimed(row, p, now) else row,
      procs' = if (ok and net == "ok") procs.set(p, { ...pr, pc: "checking", slot: s, holdOn: true, holdSlot: s, holdNext: now + RENEW_T }) else procs,
      now' = now, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed, g' = g,
      lastAction' = "TickClaim",
    }
  }

  // The check returns (time passed meanwhile). Stopped: dropped without a
  // release (1920). Not due any more by the view (stillDue, 1921 and 1912):
  // released, not awaited (2056). 'later': released (1924-1926). Else on to
  // the confirm. `rel`: whether the release reaches Convex.
  action CheckDone(p: int, later: bool, rel: bool): bool = {
    val pr = procs.get(p)
    val drop = stopped(pr.st)
    val giveUp = not(drop) and (not(stillDue(pr.view, pr.slot)) or later)
    all {
      pr.pc == "checking", alive(pr.st),
      row' = if (giveUp and rel) released(row, p) else row,
      procs' = procs.set(p, if (drop) { ...pr, pc: "idle" } else if (giveUp) { ...letGo(pr), pc: "idle" } else { ...pr, pc: "confirm" }),
      now' = now, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed, g' = g,
      lastAction' = if (drop) "CheckDone:stopped" else if (giveUp) "CheckDone:release" else "CheckDone",
    }
  }

  // confirmed() (1719-1727): no hold (stopped, or a renewal said no): false,
  // no release. Else claim again; a yes still held -> stillDue on the view
  // (1934; released if not); a no or no answer -> released (awaited, may not land).
  action Confirm(p: int, net: str, rel: bool): bool = {
    val pr = procs.get(p)
    val noHold = stopped(pr.st) or not(pr.holdOn)
    val ok = claimOk(row, p, pr.slot, now)
    val row1 = if (not(noHold) and ok and net != "lostBefore") claimed(row, p, now) else row
    val yes = not(noHold) and ok and net == "ok"
    val go = yes and stillDue(pr.view, pr.slot)
    all {
      pr.pc == "confirm", alive(pr.st),
      row' = if (noHold or go) row1 else if (rel) released(row1, p) else row1,
      procs' = procs.set(p,
        if (noHold) { ...pr, pc: "idle" }
        else if (go) { ...pr, pc: "sending", sv: pr.view, svLive: true }
        else { ...letGo(pr), pc: "idle" }),
      now' = now, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed, g' = g,
      lastAction' = if (noHold) "Confirm:noHold" else if (go) "Confirm" else "Confirm:release",
    }
  }

  // send(): createAfterModelProbe. With the model lists known it makes the
  // thread at once; else it awaits a probe (<= 25 s) first, so this can
  // come later than the confirm (an onRows meanwhile clears svLive). After
  // the probe a schedule this process has heard was deleted fails instead
  // (runner.ts:1369-1371 via Scheduler.wasDeleted; a 'failed' run, no
  // thread). A draining runner refuses a new thread (busy -> 'retry' ->
  // release, 1967-1970; runner/new-threads.ts:322); an exiting one may still make
  // it (refuse = false: a signal, not a planned restart). Then plan()/finish()
  // on the record object and recordRun's saveRun before ran() (1971-1973,
  // 1573-1590). `diskOk`: the run file was written.
  action SendFinish(p: int, refuse: bool, rel: bool, diskOk: bool): bool = {
    val pr = procs.get(p)
    val refused = pr.st == "draining" or (pr.st == "exiting" and refuse)
    val gone = not(refused) and not(pr.svLive) and not(pr.view.exists)
    val sent = not(refused) and not(gone)
    val id = runSeq + 1
    val nxt = planned(pr.sv.paused, ONEOFF or pr.sv.fin, now)
    val info: RunInfo = { slot: pr.slot, at: now, next: nxt, fin: ONEOFF, by: p, upd0: pr.sv.upd }
    val sv2 = { ...pr.sv, lastAt: now, lastId: id, next: nxt, fin: pr.sv.fin or ONEOFF }
    val written = not(DISK_FAULTS) or diskOk
    all {
      pr.pc == "sending", alive(pr.st),
      not(sent) or runSeq < MAX_RUNS,
      row' = if (refused and rel) released(row, p) else row,
      procs' = procs.set(p,
        if (refused) { ...letGo(pr), pc: "idle", svLive: false }
        else if (gone) { ...pr, pc: "idle" }
        else { ...pr, pc: "recording", sv: sv2, view: if (pr.svLive) sv2 else pr.view,
               mem: pr.mem.set(id, { has: true, expUpd: pr.sv.upd, acked: false }) }),
      disk' = if (sent and written) disk.set(id, { has: true, expUpd: pr.sv.upd }) else disk,
      runs' = if (sent) runs.set(id, info) else runs,
      runSeq' = if (sent) id else runSeq,
      g' = if (not(sent)) g else { ...g,
        sends: g.sends.setBy(pr.slot, c => c + 1),
        sentNoClaim: g.sentNoClaim or not(row.holder == p and row.until > now),
        sentByNew: g.sentByNew or p == 2 },
      now' = now, updSeq' = updSeq, ed' = ed,
      lastAction' = if (refused) "SendFinish:refused" else if (gone) "SendFinish:deleted" else "SendFinish:SENT",
    }
  }

  // recordRuns (1595-1624): the oldest run not yet acked, one ran() call.
  // A live process from a tick (pc idle) or right after its send; a stopped
  // one only the in-flight call after its send. Answer heard -> acked.
  action Record(p: int, net: str): bool = {
    val pr = procs.get(p)
    val todo = RUN_IDS.select(id => pr.mem.get(id).has and not(pr.mem.get(id).acked))
    val hasTodo = todo.length() > 0
    val id = if (hasTodo) todo.head() else 1
    val e = pr.mem.get(id)
    val info = runs.get(id)
    val call = hasTodo and net != "lostBefore"
    val newRow = if (call) ranRow(row, p, id, info, e.expUpd) else row
    val timing = row.exists and row.upd == e.expUpd and not(row.lastId != NONE and info.at < row.lastAt)
    all {
      (pr.st == "on" and (pr.pc == "idle" or pr.pc == "recording")) or (stopped(pr.st) and pr.pc == "recording"),
      hasTodo or pr.pc == "recording",
      row' = newRow,
      procs' = procs.set(p, { ...pr,
        pc: if (pr.pc == "recording") "idle" else pr.pc,
        mem: if (hasTodo and net == "ok") pr.mem.set(id, { ...e, acked: true }) else pr.mem }),
      g' = { ...g,
        lostAnswer: g.lostAnswer or (call and net == "lostCommitted"),
        timingRefused: g.timingRefused or (call and row.exists and not(timing)),
        retold: g.retold or (call and timing and e.expUpd != info.upd0),
        lostSlot: g.lostSlot or (call and timing and row.next != NONE and row.next != BEYOND and dueAt(row.next) <= now
                                 and newRow.next != row.next and g.sends.get(row.next) == 0) },
      now' = now, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed,
      lastAction' = if (not(hasTodo)) "Record:nothing" else if (call) "Record:ran" else "Record:failed",
    }
  }

  // The hold's timer (1683-1700): only while live; claims again; a heard no
  // ends the hold; no answer keeps it and tries again.
  action Renew(p: int, net: str): bool = {
    val pr = procs.get(p)
    val ok = claimOk(row, p, pr.holdSlot, now)
    all {
      pr.st == "on", pr.holdOn, now >= pr.holdNext,
      row' = if (ok and net != "lostBefore") claimed(row, p, now) else row,
      procs' = procs.set(p, if (net == "ok" and not(ok)) letGo(pr) else { ...pr, holdNext: now + RENEW_T }),
      now' = now, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed, g' = g,
      lastAction' = "Renew",
    }
  }

  // scheduler.stop() (839-857): holds let go, not released; awaits in
  // flight carry on. A handover (main.ts:2686) goes on draining: new
  // threads refused (runner draining, runner/new-threads.ts:322), and the next
  // process may start beside it (lock released, main.ts:2786). A restart or
  // SIGTERM (main.ts:2590) is exiting: a planned restart refuses new turns
  // (restart.ts:592), a signal may not; the lock stays until it's gone.
  action Stop(p: int, handover: bool): bool = {
    val pr = procs.get(p)
    all {
      p == 1, pr.st == "on",
      procs' = procs.set(p, { ...letGo(pr), st: if (handover) "draining" else "exiting" }),
      g' = { ...g, restartMidHold: g.restartMidHold or inFlight(pr.pc) },
      now' = now, row' = row, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed,
      lastAction' = if (handover) "Stop:handover" else "Stop:exit",
    }
  }

  action Crash(p: int): bool = {
    val pr = procs.get(p)
    all {
      alive(pr.st),
      procs' = procs.set(p, { ...pr, st: "dead", pc: "idle", holdOn: false, mem: emptyMem, svLive: false }),
      g' = { ...g, restartMidHold: g.restartMidHold or inFlight(pr.pc) },
      now' = now, row' = row, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed,
      lastAction' = "Crash",
    }
  }

  // The next runner process (802: every run file into `unrecorded`). Its
  // first tick waits for the subscription (OnRows).
  action Start(p: int): bool = {
    val pr = procs.get(p)
    all {
      p == 2, pr.st == "off", procs.get(1).st == "draining" or procs.get(1).st == "dead",
      procs' = procs.set(p, { ...pr, st: "on", view: unknownView, pc: "idle", holdOn: false,
        mem: RUN_ID_SET.mapBy(id => if (disk.get(id).has) { has: true, expUpd: disk.get(id).expUpd, acked: false } else emptyEntry) }),
      g' = { ...g, adopted: g.adopted or RUN_ID_SET.exists(id => disk.get(id).has) },
      now' = now, row' = row, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed,
      lastAction' = "Start",
    }
  }

  // Mike (or a thread) renames it, or pauses/resumes it, on its own runner:
  // updateNow from that process's items, put -> saveSchedule; items take the
  // saved copy (1110-1113 via put). `auth`: a thread's edit carries
  // expectedAuthority (rpc-gate.ts:453, threadbear-mcp.ts:1330); the app's
  // and tb's don't (schedules.ts:2671-2673). It binds updatedAt and paused,
  // not nextRunAt, finishedAt or lastRun (schedule-authority.ts:3), and a
  // missing row (sync.ts:3004); a refused save changes nothing, so it's left out.
  pure def authOk(r: Row, base: View): bool = r.exists and r.upd == base.upd and r.paused == base.paused
  action OwnSave(p: int, pause: bool, auth: bool): bool = {
    val pr = procs.get(p)
    val v = pr.view
    val newUpd = updSeq + 1
    val doc = if (pause) { ...v, upd: newUpd, paused: not(v.paused), next: planned(not(v.paused), v.fin, now) } else { ...v, upd: newUpd }
    val newRow = saveRow(row, doc, newUpd, pause)
    all {
      pr.st == "on", v.known, v.exists, updSeq < MAX_UPD,
      not(auth) or authOk(row, v),
      row' = newRow,
      procs' = procs.set(p, { ...pr, view: doc, svLive: false }),
      updSeq' = newUpd,
      g' = { ...g,
        resurrected: g.resurrected or (not(row.exists) and newRow.exists),
        staleSave: g.staleSave or (row.exists and (v.lastId != row.lastId or v.fin != row.fin or (not(pause) and v.next != row.next))) },
      now' = now, disk' = disk, runs' = runs, runSeq' = runSeq, ed' = ed,
      lastAction' = if (pause) "OwnPauseToggle" else "OwnRename",
    }
  }

  // The main Mac's subscription delivers the row.
  action ESync = all {
    ed' = rowView(row),
    now' = now, row' = row, procs' = procs, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, g' = g,
    lastAction' = "ESync",
  }

  // The main Mac saves this runner's schedule from its view (owner key;
  // `auth` as in OwnSave).
  action ESave(pause: bool, auth: bool): bool = {
    val newUpd = updSeq + 1
    val doc = if (pause) { ...ed, upd: newUpd, paused: not(ed.paused), next: planned(not(ed.paused), ed.fin, now) } else { ...ed, upd: newUpd }
    val newRow = saveRow(row, doc, newUpd, pause)
    all {
      EDITOR_SAVES, ed.exists, updSeq < MAX_UPD,
      not(auth) or authOk(row, ed),
      row' = newRow,
      ed' = doc,
      updSeq' = newUpd,
      g' = { ...g,
        resurrected: g.resurrected or (not(row.exists) and newRow.exists),
        staleSave: g.staleSave or (row.exists and (ed.lastId != row.lastId or ed.fin != row.fin or (not(pause) and ed.next != row.next))) },
      now' = now, procs' = procs, disk' = disk, runs' = runs, runSeq' = runSeq,
      lastAction' = if (pause) "EPauseToggle" else "ERename",
    }
  }

  // deleteSchedule from anywhere it is listed (the phone, the website, the
  // main Mac): by id, so no view needed (sync.ts:3036-3050).
  action EDelete = all {
    row.exists,
    row' = { ...row, exists: false, holder: NONE, until: 0 },
    ed' = { ...ed, exists: false },
    g' = { ...g, deleted: true },
    now' = now, procs' = procs, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq,
    lastAction' = "EDelete",
  }

  action Done = all {
    now == MAX_T,
    now' = now, row' = row, procs' = procs, disk' = disk, runs' = runs, runSeq' = runSeq, updSeq' = updSeq, ed' = ed, g' = g,
    lastAction' = "Done",
  }

  // `coin` and `netc` only bias random simulation (rare faults and edits,
  // mostly heard answers): every value is still reachable, so the state
  // space a model checker explores is the same.
  action procStep(p: int, net: str, coin: int, b1: bool, b2: bool, b3: bool): bool = any {
    OnRows(p),
    TickAdopt(p),
    TickClaim(p, net),
    CheckDone(p, b1 and b2, b3),
    Confirm(p, net, b1),
    SendFinish(p, b1, b2, b3),
    Record(p, net),
    Renew(p, net),
    all { coin == 0, Stop(p, b3) },
    all { coin == 0, Crash(p) },
    Start(p),
    all { coin == 0, OwnSave(p, b1, b2) },
  }

  action step = {
    nondet netc = 0.to(3).oneOf()
    nondet coin = 0.to(3).oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    nondet b3 = Set(true, false).oneOf()
    val net = if (netc == 0) "lostCommitted" else if (netc == 1) "lostBefore" else "ok"
    any {
      Tick,
      procStep(1, net, coin, b1, b2, b3),
      procStep(2, net, coin, b1, b2, b3),
      all { EDITOR_SAVES, ESync },
      all { coin == 0, ESave(b1, b2) },
      all { coin == 0, EDelete },
      Done,
    }
  }

  // Narrower random walks (sub-relations of `step`, so anything they find
  // is a trace of the full model): the lease, restarts and lost answers
  // only; and the same with edits on the runners' own views.
  action leaseProc(p: int, net: str, coin: int, b1: bool, b2: bool, b3: bool): bool = any {
    OnRows(p), TickAdopt(p), TickClaim(p, net), CheckDone(p, b1 and b2, b3), Confirm(p, net, b1),
    SendFinish(p, b1, b2, b3), Record(p, net), Renew(p, net),
    all { coin == 0, Stop(p, b3) }, all { coin == 0, Crash(p) }, Start(p),
  }
  action step_lease = {
    nondet netc = 0.to(3).oneOf()
    nondet coin = 0.to(3).oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    nondet b3 = Set(true, false).oneOf()
    val net = if (netc == 0) "lostCommitted" else if (netc == 1) "lostBefore" else "ok"
    any { Tick, leaseProc(1, net, coin, b1, b2, b3), leaseProc(2, net, coin, b1, b2, b3), Done }
  }
  action step_ownEdits = {
    nondet netc = 0.to(3).oneOf()
    nondet coin = 0.to(3).oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    nondet b3 = Set(true, false).oneOf()
    val net = if (netc == 0) "lostCommitted" else if (netc == 1) "lostBefore" else "ok"
    any {
      Tick, leaseProc(1, net, coin, b1, b2, b3), leaseProc(2, net, coin, b1, b2, b3),
      all { coin <= 1, OwnSave(1, b1, b2) }, all { coin <= 1, OwnSave(2, b1, b2) }, Done,
    }
  }

  // ------------------------------------------------- scripted replays
  // Random runs of 30 steps rarely line up the dozen steps these need, so
  // each counterexample is also written out as a script: a priority list of
  // the model's own actions with legal arguments (every step is a `step`
  // transition), run with `quint run --step=script_... --max-samples=1`.
  action advance(p: int): bool = {
    val pc = procs.get(p).pc
    if (pc == "checking") CheckDone(p, false, false)
    else if (pc == "confirm") Confirm(p, "ok", false)
    else if (pc == "sending") SendFinish(p, false, false, true)
    else Record(p, "ok")
  }
  action idleOn = if (now < MAX_T) Tick else Done

  // Cron. The runner sends slot 1 and records it; the main Mac, whose view
  // still has slot 1 as next, renames it; the row is due at slot 1 again.
  action script_staleRename = {
    val p1 = procs.get(1)
    if (now == 0) Tick
    else if (p1.pc != "idle") advance(1)
    else if (runSeq == 1 and p1.mem.get(1).has) OnRows(1)
    else if (runSeq == 1 and updSeq == 0) ESave(false, false)
    else if (p1.view.upd != row.upd) OnRows(1)
    else if (dueIn(p1.view, now) and runSeq < MAX_RUNS) TickClaim(1, "ok")
    else idleOn
  }

  // One-off, its own runner only. Mike pauses it while its new thread
  // waits on the model probe (an onRows/put meanwhile, so finish() lands on
  // the old record object), the run is recorded without its finish, then
  // he resumes it: due again.
  action script_oneoffOwnPauseResume = {
    val p1 = procs.get(1)
    if (now == 0) Tick
    else if (p1.pc == "sending" and updSeq == 0) OwnSave(1, true, true)
    else if (p1.pc != "idle") advance(1)
    else if (runSeq == 1 and p1.mem.get(1).has) OnRows(1)
    else if (runSeq == 1 and row.paused) OwnSave(1, true, true)
    else if (p1.view.upd != row.upd) OnRows(1)
    else if (dueIn(p1.view, now) and runSeq < MAX_RUNS) TickClaim(1, "ok")
    else idleOn
  }

  // One-off. The main Mac, with a fresh view, pauses it (with
  // expectedAuthority) while the runner's scheduleRan is on its way, then
  // resumes it: due again.
  action script_oneoffEditorPauseResume = {
    val p1 = procs.get(1)
    if (now == 0) Tick
    else if (p1.pc == "recording" and updSeq == 0 and lastAction != "ESync") ESync
    else if (p1.pc == "recording" and updSeq == 0) ESave(true, true)
    else if (p1.pc != "idle") advance(1)
    else if (runSeq == 1 and p1.mem.get(1).has) OnRows(1)
    else if (runSeq == 1 and row.paused) ESave(true, true)
    else if (p1.view.upd != row.upd) OnRows(1)
    else if (dueIn(p1.view, now) and runSeq < MAX_RUNS) TickClaim(1, "ok")
    else idleOn
  }

  // Cron, DISK_FAULTS. The run file can't be written and the record is
  // lost; the process goes; the next one claims slot 1 once the claim lapses.
  action script_diskFault = {
    val p1 = procs.get(1)
    val p2 = procs.get(2)
    if (now == 0) Tick
    else if (p1.st == "on" and p1.pc == "sending") SendFinish(1, false, false, false)
    else if (p1.st == "on" and p1.pc == "recording") Record(1, "lostBefore")
    else if (p1.st == "on" and p1.pc != "idle") advance(1)
    else if (p1.st == "on" and runSeq == 0) TickClaim(1, "ok")
    else if (p1.st == "on" and runSeq == 1) Crash(1)
    else if (p2.st == "off") Start(2)
    else if (not(p2.view.known)) OnRows(2)
    else if (p2.pc != "idle") advance(2)
    else if (dueIn(p2.view, now) and runSeq < 2 and claimOk(row, 2, p2.view.next, now)) TickClaim(2, "ok")
    else idleOn
  }

  // The protection that works (THREADBEAR-15): the record is lost, a
  // handover starts, the next process takes the run file and records it.
  action script_restartAfterLostRecord = {
    val p1 = procs.get(1)
    val p2 = procs.get(2)
    if (now == 0) Tick
    else if (p1.st == "on" and p1.pc == "recording") Record(1, "lostBefore")
    else if (p1.st == "on" and p1.pc != "idle") advance(1)
    else if (p1.st == "on" and runSeq == 0) TickClaim(1, "ok")
    else if (p1.st == "on" and runSeq == 1) Stop(1, true)
    else if (p2.st == "off") Start(2)
    else if (not(p2.view.known) or p2.view.upd != row.upd) OnRows(2)
    else if (p2.pc != "idle") advance(2)
    else if (RUN_ID_SET.exists(id => p2.mem.get(id).has and not(p2.mem.get(id).acked))) Record(2, "ok")
    else if (dueIn(p2.view, now) and runSeq < MAX_RUNS and claimOk(row, 2, p2.view.next, now)) TickClaim(2, "ok")
    else if (dueIn(p2.view, now) and not(slotRan(p2.mem, runs, p2.view.next)) and diskSlot(disk, runs, p2.view.next)) TickAdopt(2)
    else if (RUN_ID_SET.exists(id => p2.mem.get(id).has)) OnRows(2)
    else idleOn
  }

  // The edit-meanwhile path that works: renamed on its own runner while the
  // new thread waits on the probe, scheduleRan keeps the old next time, the
  // overlay sees the slot still due and tells the run again with the new
  // updatedAt (schedules.ts:1646-1651, sync.ts:3185-3191).
  action script_renameMidRecord = {
    val p1 = procs.get(1)
    if (now == 0) Tick
    else if (p1.pc == "sending" and updSeq == 0) OwnSave(1, false, false)
    else if (p1.pc != "idle") advance(1)
    else if (RUN_ID_SET.exists(id => p1.mem.get(id).has and not(p1.mem.get(id).acked))) Record(1, "ok")
    else if (RUN_ID_SET.exists(id => p1.mem.get(id).has) or p1.view.upd != row.upd) OnRows(1)
    else if (dueIn(p1.view, now) and runSeq < MAX_RUNS) TickClaim(1, "ok")
    else idleOn
  }

  // A delete from elsewhere, then a rename on its own runner before the
  // subscription says it's gone (no expectedAuthority: the app, tb).
  action script_resurrect = if (now == 0) Tick else if (row.exists and not(g.deleted)) EDelete else if (not(g.resurrected)) OwnSave(1, false, false) else idleOn

  // ----------------------------------------------------------- invariants
  // Each due occurrence starts at most one thread.
  val inv_NoDoubleSend = SLOTS.forall(s => g.sends.get(s) <= 1)
  // A deleted schedule doesn't come back by itself.
  val inv_NoResurrect = not(g.resurrected)
  // A runner's record never moves the row off a due slot nobody sent.
  val inv_NoLostSlot = not(g.lostSlot)
  // Every send happens while its process holds a live claim at Convex.
  val inv_SendUnderLiveClaim = not(g.sentNoClaim)
  // Early warning for a double send: while the row says a slot that was
  // already sent is due, a live process or a run file still knows it ran.
  val inv_SentSlotGuarded = RUN_ID_SET.forall(id =>
    (id <= runSeq and row.exists and not(row.paused) and not(row.fin) and row.next == runs.get(id).slot)
      implies (diskSlot(disk, runs, runs.get(id).slot)
               or PROCS.exists(q => procs.get(q).st == "on" and slotRan(procs.get(q).mem, runs, runs.get(id).slot))))
  val inv_All = inv_NoDoubleSend and inv_NoResurrect and inv_NoLostSlot and inv_SentSlotGuarded
  // The run-safety three, without NoResurrect (finding C fails it in 3 steps
  // in every non-fixed variant, which would hide the deeper traces).
  val inv_Core = inv_NoDoubleSend and inv_SentSlotGuarded and inv_NoLostSlot

  // ------------------------------------------- witnesses (should be violated)
  val witness_Sent = not(g.sends.get(1) >= 1)
  val witness_SecondSlotSent = not(g.sends.get(2) >= 1)
  val witness_SentByNewProcess = not(g.sentByNew)
  val witness_ClaimLapsedMidHold = not(g.lapsedMidHold)
  val witness_RestartMidHold = not(g.restartMidHold)
  val witness_AdoptedFromDisk = not(g.adopted)
  val witness_LostAnswer = not(g.lostAnswer)
  val witness_TimingRefused = not(g.timingRefused)
  val witness_Retold = not(g.retold)
  val witness_StaleSave = not(g.staleSave)
  val witness_Deleted = not(g.deleted)
}

// ------------------------------------------------------------ variants
// Cron, no saves from another runner's view: the lease, restarts, lost
// answers, own edits, deletes.
module main_cron { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = false, DISK_FAULTS = false, FIX = false, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
module main_oneoff { import scheduleLeasing(ONEOFF = true, EDITOR_SAVES = false, DISK_FAULTS = false, FIX = false, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
// Plus the main Mac editing from its own view.
module main_cron_editor { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = false, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
module main_oneoff_editor { import scheduleLeasing(ONEOFF = true, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = false, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
// saveRun's write failing.
module main_disk { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = false, DISK_FAULTS = true, FIX = false, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
// The proposed fixes, with the main Mac editing.
module main_cron_fixed { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = true, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
module main_oneoff_fixed { import scheduleLeasing(ONEOFF = true, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = true, MAX_T = 10, MAX_RUNS = 3, MAX_UPD = 3).* }
// Smaller bounds for an exhaustive TLC run (slots 1 and 2 only).
module main_cron_small { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = false, DISK_FAULTS = false, FIX = false, MAX_T = 5, MAX_RUNS = 2, MAX_UPD = 2).* }
module main_cron_editor_small { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = false, MAX_T = 5, MAX_RUNS = 2, MAX_UPD = 2).* }
module main_oneoff_editor_small { import scheduleLeasing(ONEOFF = true, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = false, MAX_T = 5, MAX_RUNS = 2, MAX_UPD = 2).* }
module main_cron_fixed_small { import scheduleLeasing(ONEOFF = false, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = true, MAX_T = 5, MAX_RUNS = 2, MAX_UPD = 2).* }
module main_oneoff_fixed_small { import scheduleLeasing(ONEOFF = true, EDITOR_SAVES = true, DISK_FAULTS = false, FIX = true, MAX_T = 5, MAX_RUNS = 2, MAX_UPD = 2).* }
