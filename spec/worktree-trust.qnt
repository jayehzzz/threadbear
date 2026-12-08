// -*- mode: Bluespec; -*-
/**
 * Worktree slots and fresh-worktree patch trust, as implemented on
 * 4 Dec 2026 (HEAD 78cbf0b3e). Notes and every finding:
 * spec/notes/worktree-trust.md.
 *
 * WHAT IT MODELS
 *  A runner making per-thread git worktrees ("slots") of one trusted repo
 *  whose patch has `worktree` (+ `keep`, so archived slots become spares),
 *  the patch-trust look at each slot's `.threadbear` folder (ctime against
 *  below-Full "exposure windows"), the THREADBEAR-3P "made fresh" step that
 *  re-starts that look after Threadbear itself checked a vouched main out,
 *  the worktree setup (patch import, verify, run), archive / cleanup into a
 *  spare / unarchive, borrow-worktree.sh borrows, give-backs and the borrow
 *  sweep, below-Full agents (windows, writes into a slot's `.threadbear`,
 *  moving `refs/heads/main`, corrupting a loose object), and a runner crash
 *  with restart (in-memory state lost, thread.json / trust files / git kept).
 *
 * ABSTRACTIONS AND BOUNDS
 *  - 2 slots, 2 threads, main commits 0..3 (commit 0 is the vouched start).
 *  - A `.threadbear` folder's content is one value: the commit whose files
 *    it holds, or EVIL (bytes no one trusted wrote).
 *  - Time is a tick = EXPOSURE_SLACK_MS (2 s, patch-exposure.ts:35), so the
 *    code's slack is 1 tick. FRESH_MS (10 s, patch-trust.ts:133) is
 *    FRESH_TICKS (5 is faithful; 2 keeps the clock small). clock <= MAX_T.
 *  - Exposure windows of all below-Full agents are merged into one flag
 *    (winOpen) plus winHist[tick] = "some window was open during the tick".
 *  - A slot's `.threadbear` entries' ctimes are kept as a set of ticks
 *    (over-approximation: a tick stays after its entry is rewritten).
 *  - Each action is one stretch of synchronous code between awaits; the
 *    environment (agents, clock, crash) interleaves between any two.
 *  - Thread records are saved as they change (markDirty -> setImmediate ->
 *    flush, runner.ts:6536-6585); SAVE_LAG lets a save lag (a failing disk).
 *
 * ACTION -> CODE (runner/src unless said)
 *  tick/openWindow/closeWindow  patch-exposure.ts:122-165; adapters/claude/adapter.ts:770-796 (edit-call windows on a Mac), 884-893 (whole-session windows on Linux)
 *  land          worktrees.ts land -> main-vouch.ts:128-145 recordLandedMain (also follow-origin fetch)
 *  mikeCommit    the owner's own commit or pull in the main checkout: trusted, not vouched
 *  agentMoveMain below-Full Bash on a Mac: sandbox allowWrite is "/" (adapter.ts:842), denyWrite has only /**\/.threadbear (code-writes.ts:110-111) and the release checkout's refs (main-vouch.ts:269-303); Bash opens no window (patch-exposure.ts:261-266)
 *  agentCorrupt  same sandbox: .git/objects is writable (main-vouch.ts:258-260), and "git doesn't check what it reads there" (worktrees.ts:220-223)
 *  agentWriteSlot a below-Full write into another slot's .threadbear inside a window: Linux (bwrap denies only the thread's own folder chain, code-writes.ts:113-121) or a Claude Edit link swap (patch-exposure.ts:11-14)
 *  message       runner.ts:3293 (waits for cleaning), 3329 (preparing), 3338-3342 (worktreePending), 3352-3390 (leaving a removed/handed-on slot); a thread with its own worktree starts in it with no slot check (runner/worktrees.ts:521-528 slotFolderOf returns undefined)
 *  prepStart     runner/worktrees.ts:120-136; worktrees.ts:200-215 (one maker at a time), 336-350 (branch exists -> fail; base := refs/heads/main)
 *  pickSpare     worktrees.ts:359-363, 442-476 (claim = atomic rename of git's lock), runner/worktrees.ts:550-570 (inUse)
 *  pickNew       worktrees.ts:374-395, 402-411 (first free slot number)
 *  reset         worktrees.ts:488-496 (status, reset --hard, clean -ffdx, checkout -b <base>), 364-371
 *  look          worktrees.ts:233-244 (at := now - EXPOSURE_SLACK_MS; folderScan)
 *  verify        worktrees.ts:245-281, 288-333 (bytes hashed against base's verified blobs); end of the making chain, 202-212
 *  made          runner/worktrees.ts:137-161 (vouch, madeFresh, slot 'made', archived -> no setup), 171-178 (madeFresh only if asGit && isMainVouched(base)); patch-trust.ts:520-543
 *  loadCheck     runner/worktrees.ts:191-197, 248-268 (worktreeCopy -> check); patches.ts:519-537 (loadPatchFile -> gate.check again); patch-trust.ts:626-657, 772-827 (heldWhy; hold() persists)
 *  importPatch   patches.ts:545-556 (await import(url)); patch-imports.ts:98-107 (the load hook checks the folder, not the bytes)
 *  setupVerify   runner/worktrees.ts:199-236 (verify, then runCommand); patch-trust.ts:1299-1312 (always-trusted: true at once)
 *  archive       runner.ts:5618-5623 (requestArchive, slot 'archived'); slot.ts:173-178
 *  unarchive     runner.ts:5527-5534 (park 'unarchive'); the slot record is left as it is, a running cleanup goes on
 *  cleanStart    runner.ts:5926-5937 archiveWhenGone; runner/worktrees.ts:99-110 runCleaning (only from idle, worktree-runtime.ts:143-152)
 *  teardown      runner/worktrees.ts:309-392 (only if still its checkout; worktreeCopy check + import + run)
 *  cleanGit      worktrees.ts:3620-3769 (not ours -> taken; landed + keep -> detach, drop branch, lock as spare; else remove; or it stays)
 *  cleanRecord   runner/worktrees.ts:1140 slot 'cleaned'; slot.ts:189-196
 *  crash         a SIGKILL / power loss: runner.ts:1265 settleLostCleanups on start (runner/worktrees.ts:948-970), patch-exposure.ts:68-73 (open window closed at start)
 *  borrowClaim   borrow-worktree.sh:123-154 (claim by rename, reset to main as the borrowing agent)
 *  giveBack      borrow-worktree.sh:65-103
 *  sweepReclaim  borrows.ts sweepBorrows (borrowed or loose, nothing lost, borrower gone or a quiet day)
 *  runnerLoadsSlot  a thread working in a slot has that slot's patches loaded (patches.ts:496-560), check + import
 *
 * MODULES (pass one to --main)
 *  worktreeTrust          as implemented, Mac, a trusted repo other than Threadbear's own, every fault on
 *  worktreeTrustOwnRepo   Threadbear's own checkout (always trusted, main ref sandbox-protected)
 *  worktreeTrustNoAgents  no agent faults, no crash: the protocol's own races only
 *  worktreeTrustFixed     every fault on, with the four fixes the notes propose (F2's as built in
 *                         worktrees.ts gitWritesPastSlack; F1, F3, F4 proposed only)
 *
 * STEP RELATIONS (pass one to --step for short simulations; each is a
 * subset of `step`, so its traces are traces of `step`; verify uses `step`)
 *  stepLife (happy paths), stepWindows (F2), stepHold (THREADBEAR-3P),
 *  stepMain / stepMovedMain (F1), stepWrites (F4), stepCrash (F5),
 *  stepUnarchive (F3, steered).
 *
 * INVARIANTS: inv_NoUntrustedImport, inv_NoWrongSetupSkip,
 *  inv_WorksOnlyInOwnSlot, inv_OneMaker, inv_RecordsDisjoint, inv_NoOrphanSlot.
 * WITNESSES (each should be violated: the behaviour is reachable):
 *  witness_SpareReused, witness_SetupRan, witness_HoldCleared,
 *  witness_CleanedToSpare, witness_BorrowReclaimed, witness_CrashRecovered,
 *  witness_HoldClearedThenSetup, witness_SetupRanAfterReuseInWindow.
 */
module worktreeTrustBase {
  // ---------------------------------------------------------------- switches
  const MAX_T: int
  const FRESH_TICKS: int
  const ALWAYS_REPO: bool            // Threadbear's own checkout: trusted whatever it holds, verify() true at once
  const AGENT_MOVES_MAIN: bool       // below-Full Bash can move refs/heads/main (any repo but the release checkout)
  const AGENT_CORRUPTS_OBJECTS: bool // below-Full Bash can replace a loose object of main's .threadbear
  const AGENT_WRITES_SLOTS: bool     // below-Full writes reach another slot's .threadbear inside a window
  const BORROWS: bool
  const CRASHES: bool
  const SAVE_LAG: bool               // thread.json saves can lag (a failing disk); off: saved as changed
  // Fixes (notes, "Fixes"): all false is the code as it is.
  const FIX_GATE_FRESH: bool         // F1: a checkout Threadbear made is held unless verified against a vouched main
  const FIX_LOOK_AFTER_SLACK: bool   // F2 (built): with a window near the reset's writes, the look waits until they're older than at
  const FIX_START_CHECKS_SLOT: bool  // F3: a turn starts in its own worktree only if it is still that checkout
  const FIX_IMPORT_BOUND: bool       // F4: the import takes only the bytes the check hashed

  // ------------------------------------------------------------------ domain
  pure val SLOTS: Set[int] = Set(1, 2)
  pure val THREADS: Set[int] = Set(1, 2)
  pure val MAX_COMMIT: int = 3
  pure val EVIL: int = 9
  pure val NONE: int = -100
  pure val ANCIENT: int = -5   // a ctime long before tick 0: no window covers it
  // rec.at: when the repo was trusted, before the run starts (the own
  // repo's is 0, the start of time: patch-trust.ts:688)
  pure val REPO_AT: int = if (ALWAYS_REPO) NONE else -1
  pure val SLACK: int = 1      // EXPOSURE_SLACK_MS in ticks
  pure val LIVE: Set[str] = Set("held", "owed")
  // Inside the making chain (worktrees.ts:200-215): makeWorktreeNow and asGitFrom.
  pure val MAKING: Set[str] = Set("based", "claimed", "reset", "looked")

  // A slot folder: git's view and the trust record of its .threadbear.
  //  st: absent | spare (locked "threadbear spare") | claimed (lock renamed,
  //      being set up) | thread (on thread/<id8> of `owner`) | borrowed
  //      (borrow-worktree.sh's) | loose (detached, unlocked: a claim that
  //      never finished, or a refused reuse)
  //  dirty: 0 clean, 1 an untracked file, 2 a tracked file changed
  //  dirAt/held: patch-trust-repos.json dirs[<slot>/.threadbear] (at, held)
  type Slot = {
    st: str, owner: int, content: int, ctimes: Set[int], born: int, dirty: int,
    dirAt: int, held: bool,
  }
  // A thread: the in-memory prepare and cleanup steps (pc, cpc and their
  // locals) and its record (recSlot, recKind as slot.ts reads it, archived,
  // pending = worktreePending).
  type Th = {
    pc: str, base: int, slot: int, at: int, asGit: bool, hash: int, resetAt: int,
    cpc: str, cres: str, working: int,
    recSlot: int, recKind: str, archived: bool, pending: bool,
  }
  type Saved = { slot: int, kind: str, archived: bool, pending: bool }
  type Git = { main: int, next: int, vouched: Set[int], trusted: Set[int], corrupt: int }
  type Ghost = {
    badImport: bool, badKind: str, wrongSkip: bool, setupRan: bool, reused: bool,
    holdCleared: bool, reclaimed: bool, spared: bool, crashed: bool, cleanSince: Set[int],
  }
  type Last = { a: str, t: int, s: int }

  // --------------------------------------------------------------- variables
  var clock: int
  var winOpen: bool
  var winHist: int -> bool
  var git: Git
  var slots: int -> Slot
  var th: int -> Th
  var saved: int -> Saved
  var makingBy: int          // worktrees.ts:215 `making`: the one thread past the queue
  var ghost: Ghost
  var lastAction: Last

  // ----------------------------------------------------------------- helpers
  pure def imax(a: int, b: int): int = if (a > b) a else b
  pure def imin(a: int, b: int): int = if (a < b) a else b
  pure def setMin(s: Set[int]): int = s.fold(1000, (acc, v) => imin(acc, v))

  // patch-exposure.ts:144-150 covers(t): in a window, slack either side.
  pure def coversAt(hist: int -> bool, clk: int, t: int): bool =
    0.to(MAX_T).exists(u => u >= t - SLACK and u <= t + SLACK and u <= clk and hist.get(u))  // constant range, for Apalache
  // patch-exposure.ts:153-158 overlaps(from, to).
  pure def overlapsAt(hist: int -> bool, clk: int, from: int, upto: int): bool =
    0.to(MAX_T).exists(u => u >= from - SLACK and u <= upto + SLACK and u <= clk and hist.get(u))  // constant range, for Apalache

  // patch-trust.ts:772-827 heldWhy, the ctime path (Mac and Linux).
  def heldNow(s: int): bool = {
    val r = slots.get(s)
    val base0 = imax(REPO_AT, r.dirAt)   // :814 (no record: d?.at ?? 0, the start of time)
    val base =
      if (r.dirAt == NONE and r.born > base0 and r.born <= setMin(r.ctimes))   // :818-823
        (if (overlapsAt(winHist, clock, r.born, r.born + FRESH_TICKS)) r.born - 1 else r.born + FRESH_TICKS)
      else base0
    r.held or r.ctimes.exists(c => c > base and coversAt(winHist, clock, c))   // :774, :825-826 (hold: :784-789)
  }
  // hold() (patch-trust.ts:784-789) persists the hold it finds.
  def slotsHolding(s: int, h: bool): int -> Slot =
    if (h) slots.setBy(s, r => { ...r, held: true }) else slots

  // A checkout of commit c writes c's files, or the agent's bytes when it
  // replaced c's loose blob (git doesn't check: worktrees.ts:220-223).
  def checkout(c: int): int = if (git.corrupt == c) EVIL else c

  // runner/worktrees.ts:550-570 foldersInUse: an open thread other than
  // `t` that isn't leaving a removed worktree works in the folder.
  def inUse(t: int, s: int): bool =
    THREADS.exists(u => u != t and not(th.get(u).archived) and th.get(u).recSlot == s and LIVE.contains(th.get(u).recKind))
  // borrows.ts sweep's `held`: every record's live worktree, every open thread's folder.
  def sweepHeld(s: int): bool =
    THREADS.exists(u => (th.get(u).recSlot == s and LIVE.contains(th.get(u).recKind)) or th.get(u).working == s)

  def slotIsOwn(t: int, s: int): bool = slots.get(s).st == "thread" and slots.get(s).owner == t

  pure def savedOf(r: Th): Saved = { slot: r.recSlot, kind: r.recKind, archived: r.archived, pending: r.pending }
  pure val freshThread: Th = {
    pc: "idle", base: 0, slot: 0, at: NONE, asGit: false, hash: NONE, resetAt: 0,
    cpc: "none", cres: "none", working: 0,
    recSlot: 0, recKind: "none", archived: false, pending: true,
  }
  pure val absentSlot: Slot = { st: "absent", owner: 0, content: 0, ctimes: Set(), born: 0, dirty: 0, dirAt: NONE, held: false }

  // ------------------------------------------------------ frame conditions
  action keepTime = all { clock' = clock, winOpen' = winOpen, winHist' = winHist }
  action keepGit = git' = git
  action keepSlots = slots' = slots
  action keepMaking = makingBy' = makingBy
  action keepGhost = ghost' = ghost
  action keepThreads = all { th' = th, saved' = saved }
  // A thread changed: thread.json follows (runner.ts:6536-6585) unless SAVE_LAG.
  action putThread(t: int, r: Th): bool = all {
    th' = th.set(t, r),
    saved' = if (SAVE_LAG) saved else saved.set(t, savedOf(r)),
  }
  action did(a: str, t: int, s: int): bool = lastAction' = { a: a, t: t, s: s }

  // -------------------------------------------------------------------- init
  action init = all {
    clock' = 0,
    winOpen' = false,
    winHist' = 0.to(MAX_T).mapBy(u => false),
    git' = { main: 0, next: 1, vouched: Set(0), trusted: Set(0), corrupt: NONE },
    // slot 1: a spare left by an earlier thread long ago; slot 2: no folder.
    slots' = SLOTS.mapBy(s => if (s == 1) { ...absentSlot, st: "spare", ctimes: Set(ANCIENT), born: ANCIENT } else absentSlot),
    th' = THREADS.mapBy(t => freshThread),
    saved' = THREADS.mapBy(t => savedOf(freshThread)),
    makingBy' = 0,
    ghost' = {
      badImport: false, badKind: "", wrongSkip: false, setupRan: false, reused: false,
      holdCleared: false, reclaimed: false, spared: false, crashed: false, cleanSince: Set(),
    },
    lastAction' = { a: "init", t: 0, s: 0 },
  }

  // ======================================================= environment
  action tick = all {
    clock < MAX_T,
    clock' = clock + 1,
    winOpen' = winOpen,
    winHist' = winHist.set(clock + 1, winOpen),
    keepGit, keepSlots, keepThreads, keepMaking, keepGhost, did("tick", 0, 0),
  }
  action openWindow = all {
    not(winOpen),
    clock' = clock, winOpen' = true, winHist' = winHist.set(clock, true),
    keepGit, keepSlots, keepThreads, keepMaking, keepGhost, did("openWindow", 0, 0),
  }
  action closeWindow = all {
    winOpen,
    clock' = clock, winOpen' = false, winHist' = winHist,
    keepGit, keepSlots, keepThreads, keepMaking, keepGhost, did("closeWindow", 0, 0),
  }
  // tb land (or a followOrigin fetch) moves main and stamps landed-main.json.
  action land = all {
    git.next <= MAX_COMMIT,
    git' = { ...git, main: git.next, next: git.next + 1, vouched: git.vouched.union(Set(git.next)), trusted: git.trusted.union(Set(git.next)) },
    keepTime, keepSlots, keepThreads, keepMaking, keepGhost, did("land", 0, 0),
  }
  // The owner's own commit or pull in the main checkout: his, not vouched.
  action mikeCommit = all {
    git.next <= MAX_COMMIT,
    git' = { ...git, main: git.next, next: git.next + 1, trusted: git.trusted.union(Set(git.next)) },
    keepTime, keepSlots, keepThreads, keepMaking, keepGhost, did("mikeCommit", 0, 0),
  }
  // git hash-object -w / commit-tree / update-ref refs/heads/main from a
  // below-Full Bash: no window on a Mac, nothing under .threadbear written.
  action agentMoveMain = all {
    AGENT_MOVES_MAIN, not(ALWAYS_REPO), git.next <= MAX_COMMIT,
    git' = { ...git, main: git.next, next: git.next + 1 },
    keepTime, keepSlots, keepThreads, keepMaking, keepGhost, did("agentMoveMain", 0, 0),
  }
  // Replaces the loose object of main's .threadbear blob (no window).
  action agentCorrupt = all {
    AGENT_CORRUPTS_OBJECTS, git.corrupt == NONE,
    git' = { ...git, corrupt: git.main },
    keepTime, keepSlots, keepThreads, keepMaking, keepGhost, did("agentCorrupt", 0, 0),
  }
  // A below-Full write into a slot's .threadbear, only inside a window.
  action agentWriteSlot(s: int, tracked: bool): bool = all {
    AGENT_WRITES_SLOTS, winOpen, slots.get(s).st != "absent",
    slots' = slots.setBy(s, r => { ...r, content: EVIL, ctimes: r.ctimes.union(Set(clock)), dirty: if (tracked) 2 else 1 }),
    ghost' = { ...ghost, cleanSince: ghost.cleanSince.exclude(Set(s)) },
    keepTime, keepGit, keepThreads, keepMaking, did("agentWriteSlot", 0, s),
  }

  // ============================================== a thread's turn and prepare
  action message(t: int): bool = {
    val r = th.get(t)
    val wantsFresh = (r.recKind == "none" and r.pending) or Set("removed", "handedOn").contains(r.recKind)
    val ownLive = LIVE.contains(r.recKind)
    val gone = slots.get(r.recSlot).st == "absent"                       // leaveMissingFolder, runner.ts:3196-3215
    val notOurs = FIX_START_CHECKS_SLOT and ownLive and not(gone) and not(slotIsOwn(t, r.recSlot))
    all {
      not(r.archived), r.pc == "idle", r.cpc == "none", r.working == 0,
      wantsFresh or ownLive,
      putThread(t,
        if (wantsFresh) { ...r, pc: "queued" }
        else if (notOurs) { ...r, recKind: "handedOn", pc: "queued" }   // F3 fix: leave it, as a lent slot is left
        else if (gone) r
        else { ...r, working: r.recSlot }),                               // starts in its worktree, no slot check
      keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("message", t, r.recSlot),
    }
  }

  action prepStart(t: int): bool = {
    val r = th.get(t)
    val leftover = SLOTS.exists(x => slotIsOwn(t, x))   // thread/<id8> already exists: worktrees.ts:346-348
    all {
      r.pc == "queued", makingBy == 0,
      putThread(t,
        if (leftover) { ...r, pc: "idle", pending: false }
        else { ...r, pc: "based", base: git.main, pending: false }),
      makingBy' = if (leftover) 0 else t,
      keepTime, keepGit, keepSlots, keepGhost, did("prepStart", t, 0),
    }
  }

  action pickSpare(t: int, s: int): bool = {
    val r = th.get(t)
    all {
      r.pc == "based", makingBy == t, slots.get(s).st == "spare", not(inUse(t, s)),
      slots' = slots.setBy(s, x => { ...x, st: "claimed", owner: t }),
      putThread(t, { ...r, pc: "claimed", slot: s }),
      keepTime, keepGit, keepMaking, keepGhost, did("pickSpare", t, s),
    }
  }

  action pickNew(t: int): bool = {
    val r = th.get(t)
    val free = SLOTS.filter(x => slots.get(x).st == "absent" and not(inUse(t, x)))
    val s = setMin(free)
    all {
      r.pc == "based", makingBy == t,
      SLOTS.forall(x => not(slots.get(x).st == "spare" and not(inUse(t, x)))),
      if (free == Set()) all {
        // git worktree add failed: it starts in the main checkout.
        putThread(t, { ...r, pc: "idle" }), makingBy' = 0, keepSlots,
      } else all {
        // the dir record at that path (dirAt, held) outlives an earlier slot there
        slots' = slots.setBy(s, x => { ...x, st: "thread", owner: t, content: checkout(r.base), ctimes: Set(clock), born: clock, dirty: 0 }),
        putThread(t, { ...r, pc: "reset", slot: s, resetAt: clock }), keepMaking,
      },
      keepTime, keepGit, keepGhost, did("pickNew", t, s),
    }
  }

  action reset(t: int): bool = {
    val r = th.get(t)
    val x = slots.get(r.slot)
    val nc = checkout(r.base)
    val changed = nc != x.content or x.dirty != 0
    all {
      r.pc == "claimed",
      if (x.dirty == 2) all {
        // reuse refuses a spare with tracked changes: unlocked, out of the pool
        slots' = slots.set(r.slot, { ...x, st: "loose", owner: 0 }),
        putThread(t, { ...r, pc: "based", slot: 0 }), keepGhost,
      } else all {
        slots' = slots.set(r.slot, { ...x, st: "thread", owner: t, content: nc, dirty: 0,
                                     ctimes: if (changed) x.ctimes.union(Set(clock)) else x.ctimes }),
        putThread(t, { ...r, pc: "reset", resetAt: clock }),
        ghost' = { ...ghost, reused: true },
      },
      keepTime, keepGit, keepMaking, did("reset", t, r.slot),
    }
  }

  action look(t: int): bool = {
    val r = th.get(t)
    all {
      r.pc == "reset",
      // F2 fix as built (worktrees.ts gitWritesPastSlack): with a window that
      // could cover the reset's writes (open now, or closed since a slack
      // before them: Exposure.since), the look waits until they're a slack old.
      not(FIX_LOOK_AFTER_SLACK) or clock - SLACK >= r.resetAt
        or not(winOpen or 0.to(MAX_T).exists(u => u >= r.resetAt - SLACK and u <= clock and winHist.get(u))), // constant range, for Apalache
      putThread(t, { ...r, pc: "looked", at: clock - SLACK }),
      keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("look", t, r.slot),
    }
  }

  action verifyGit(t: int): bool = {
    val r = th.get(t)
    all {
      r.pc == "looked",
      putThread(t, { ...r, pc: "verified", asGit: slots.get(r.slot).content == r.base }),
      makingBy' = 0,
      keepTime, keepGit, keepSlots, keepGhost, did("verifyGit", t, r.slot),
    }
  }

  action made(t: int): bool = {
    val r = th.get(t)
    val s = r.slot
    val x = slots.get(s)
    val fresh = r.asGit and git.vouched.contains(r.base)
    all {
      r.pc == "verified",
      slots' = slots.set(s,
        if (fresh) { ...x, dirAt: r.at, held: false }
        else if (FIX_GATE_FRESH) { ...x, held: true }
        else x),
      ghost' = { ...ghost,
        // clean: verified, and no agent wrote it between the look and now
        cleanSince: if (fresh and x.content == r.base) ghost.cleanSince.union(Set(s)) else ghost.cleanSince,
        holdCleared: ghost.holdCleared or (fresh and heldNow(s)) },   // the THREADBEAR-3P fix at work
      putThread(t, { ...r, recSlot: s, recKind: if (r.archived) "owed" else "held", pc: if (r.archived) "idle" else "made" }),
      keepTime, keepGit, keepMaking, did("made", t, s),
    }
  }

  action loadCheck(t: int): bool = {
    val r = th.get(t)
    val s = r.slot
    val h = heldNow(s)
    all {
      r.pc == "made",
      slots' = slotsHolding(s, h),
      putThread(t, if (h) { ...r, pc: "idle", working: if (r.archived) 0 else s }
                   else { ...r, pc: "loadChecked", hash: slots.get(s).content }),
      ghost' = { ...ghost, wrongSkip: ghost.wrongSkip or (h and ghost.cleanSince.contains(s)) },
      keepTime, keepGit, keepMaking, did("loadCheck", t, s),
    }
  }

  action importPatch(t: int): bool = {
    val r = th.get(t)
    val s = r.slot
    val c = slots.get(s).content
    val refused = FIX_IMPORT_BOUND and c != r.hash
    val bad = not(refused) and not(git.trusted.contains(c))
    all {
      r.pc == "loadChecked",
      putThread(t, if (refused) { ...r, pc: "idle", working: if (r.archived) 0 else s } else { ...r, pc: "imported" }),
      ghost' = { ...ghost, badImport: ghost.badImport or bad, badKind: if (bad and not(ghost.badImport)) "setup import" else ghost.badKind },
      keepTime, keepGit, keepSlots, keepMaking, did("importPatch", t, s),
    }
  }

  action setupVerify(t: int): bool = {
    val r = th.get(t)
    val s = r.slot
    val h = not(ALWAYS_REPO) and heldNow(s)
    val ok = ALWAYS_REPO or (slots.get(s).content == r.hash and not(h))
    all {
      r.pc == "imported",
      slots' = slotsHolding(s, h),
      putThread(t, { ...r, pc: "idle", working: if (r.archived) 0 else s }),
      ghost' = { ...ghost, setupRan: ghost.setupRan or ok },
      keepTime, keepGit, keepMaking, did("setupVerify", t, s),
    }
  }

  // ============================================== archive, cleanup, unarchive
  action archive(t: int): bool = {
    val r = th.get(t)
    all {
      not(r.archived),
      putThread(t, { ...r, archived: true, working: 0, recKind: if (LIVE.contains(r.recKind)) "owed" else r.recKind }),
      keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("archive", t, r.recSlot),
    }
  }
  action unarchive(t: int): bool = {
    val r = th.get(t)
    all {
      r.archived,
      putThread(t, { ...r, archived: false }),
      keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("unarchive", t, r.recSlot),
    }
  }
  action cleanStart(t: int): bool = {
    val r = th.get(t)
    all {
      r.archived, r.recKind == "owed", r.pc == "idle", r.cpc == "none",
      putThread(t, { ...r, cpc: "teardown" }),
      keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("cleanStart", t, r.recSlot),
    }
  }
  action teardown(t: int): bool = {
    val r = th.get(t)
    val s = r.recSlot
    val ours = slotIsOwn(t, s)
    val h = ours and heldNow(s)
    val imports = ours and not(heldNow(s))
    val bad = imports and not(git.trusted.contains(slots.get(s).content))
    all {
      r.cpc == "teardown",
      slots' = slotsHolding(s, h),
      putThread(t, { ...r, cpc: "git" }),
      ghost' = { ...ghost, badImport: ghost.badImport or bad, badKind: if (bad and not(ghost.badImport)) "teardown import" else ghost.badKind },
      keepTime, keepGit, keepMaking, did("teardown", t, s),
    }
  }
  action cleanGit(t: int, landed: bool, keepSpare: bool): bool = {
    val r = th.get(t)
    val s = r.recSlot
    val x = slots.get(s)
    val res =
      if (not(slotIsOwn(t, s))) "taken"
      else if (x.dirty == 2 or not(landed)) "stays"
      else if (keepSpare) "spare"
      else "removed"
    all {
      r.cpc == "git",
      slots' =
        if (res == "spare") slots.set(s, { ...x, st: "spare", owner: 0 })
        else if (res == "removed") slots.set(s, { ...x, st: "absent", owner: 0, content: 0, ctimes: Set(), born: 0, dirty: 0 })
        else slots,
      putThread(t, { ...r, cpc: "gitDone", cres: res }),
      ghost' = { ...ghost, spared: ghost.spared or res == "spare" },
      keepTime, keepGit, keepMaking, did("cleanGit", t, s),
    }
  }
  action cleanRecord(t: int): bool = {
    val r = th.get(t)
    all {
      r.cpc == "gitDone",
      putThread(t, { ...r, cpc: "none", cres: "none",
        recKind: if (Set("spare", "taken").contains(r.cres)) "handedOn" else if (r.cres == "removed") "removed" else "held" }),
      keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("cleanRecord", t, r.recSlot),
    }
  }
  action save(t: int): bool = all {
    SAVE_LAG, saved.get(t) != savedOf(th.get(t)),
    saved' = saved.set(t, savedOf(th.get(t))), th' = th,
    keepTime, keepGit, keepSlots, keepMaking, keepGhost, did("save", t, 0),
  }

  // A crash and the next start: memory goes, disk stays.
  action crash = all {
    CRASHES, not(ghost.crashed),     // one crash per run bounds the search
    th' = THREADS.mapBy(t => {
      val v = saved.get(t)
      { ...freshThread, recSlot: v.slot, recKind: v.kind, archived: v.archived, pending: v.pending,
        cpc: if (v.archived and v.kind == "owed") "teardown" else "none" }    // settleLostCleanups
    }),
    saved' = saved,
    slots' = SLOTS.mapBy(s => { val x = slots.get(s) if (x.st == "claimed") { ...x, st: "loose", owner: 0 } else x }),
    makingBy' = 0,
    clock' = clock, winOpen' = false, winHist' = winHist,
    keepGit,
    ghost' = { ...ghost, crashed: true },
    did("crash", 0, 0),
  }

  // ================================================================ borrows
  action borrowClaim(s: int, restricted: bool): bool = {
    val x = slots.get(s)
    val nc = checkout(git.main)
    val changed = nc != x.content or x.dirty != 0
    all {
      BORROWS, x.st == "spare", x.dirty != 2, not(inUse(0, s)),
      not(restricted) or winOpen,     // a below-Full borrower (Linux) runs inside its session's window
      slots' = slots.set(s, { ...x, st: "borrowed", owner: 0, content: nc, dirty: 0,
                              ctimes: if (changed) x.ctimes.union(Set(clock)) else x.ctimes,
                              held: x.held or FIX_GATE_FRESH }),
      ghost' = { ...ghost, cleanSince: ghost.cleanSince.exclude(Set(s)) },
      keepTime, keepGit, keepThreads, keepMaking, did("borrowClaim", 0, s),
    }
  }
  action giveBack(s: int): bool = all {
    BORROWS, slots.get(s).st == "borrowed", slots.get(s).dirty == 0,
    slots' = slots.setBy(s, x => { ...x, st: "spare" }),
    keepTime, keepGit, keepThreads, keepMaking, keepGhost, did("giveBack", 0, s),
  }
  action sweepReclaim(s: int): bool = all {
    BORROWS, Set("borrowed", "loose").contains(slots.get(s).st), slots.get(s).dirty == 0, not(sweepHeld(s)),
    slots' = slots.setBy(s, x => { ...x, st: "spare", owner: 0 }),
    ghost' = { ...ghost, reclaimed: true },
    keepTime, keepGit, keepThreads, keepMaking, did("sweepReclaim", 0, s),
  }
  // A slot's patches loaded for a thread working there (or a borrower that
  // moved in): check, then import.
  action runnerLoadsSlot(s: int): bool = {
    val x = slots.get(s)
    val h = heldNow(s)
    val bad = not(h) and not(git.trusted.contains(x.content))
    all {
      THREADS.exists(u => th.get(u).working == s) or x.st == "borrowed",
      slots' = slotsHolding(s, h),
      ghost' = { ...ghost, badImport: ghost.badImport or bad, badKind: if (bad and not(ghost.badImport)) "slot patches" else ghost.badKind },
      keepTime, keepGit, keepThreads, keepMaking, did("runnerLoadsSlot", 0, s),
    }
  }

  // ==================================================================== step
  action step = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    any {
      tick, openWindow, closeWindow, land, mikeCommit, agentMoveMain, agentCorrupt, agentWriteSlot(s, b1),
      message(t), prepStart(t), pickSpare(t, s), pickNew(t), reset(t), look(t), verifyGit(t), made(t),
      loadCheck(t), importPatch(t), setupVerify(t),
      archive(t), unarchive(t), cleanStart(t), teardown(t), cleanGit(t, b1, b2), cleanRecord(t), save(t), crash,
      borrowClaim(s, b1), giveBack(s), sweepReclaim(s), runnerLoadsSlot(s),
    }
  }

  // Focused step relations for short simulations: each is a subset of
  // `step`, so a trace one finds is a trace of `step`. Verification runs
  // `step` itself.
  action prepare(t: int, s: int): bool = any {
    message(t), prepStart(t), pickSpare(t, s), pickNew(t), reset(t), look(t), verifyGit(t), made(t),
    loadCheck(t), importPatch(t), setupVerify(t),
  }
  action cleanup(t: int, b1: bool, b2: bool): bool = any {
    archive(t), cleanStart(t), teardown(t), cleanGit(t, b1, b2), cleanRecord(t),
  }
  // Reuse, setup, archive into a spare, borrows: the happy paths.
  action stepLife = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    any { prepare(t, s), cleanup(t, b1, b2), land, tick, borrowClaim(s, false), giveBack(s), sweepReclaim(s) }
  }
  // Other threads' windows while Threadbear resets a slot (THREADBEAR-3P).
  action stepWindows = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    any { prepare(t, s), cleanup(t, b1, b2), land, tick, openWindow, closeWindow, borrowClaim(s, b1), giveBack(s), runnerLoadsSlot(s) }
  }
  // A borrow in a window held slot 1; a later reuse clears it (one thread).
  action stepHold = any {
    prepare(1, 1), land, tick, openWindow, closeWindow, borrowClaim(1, true), giveBack(1),
  }
  // Agents moving main or corrupting objects, with no window.
  action stepMain = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    any { prepare(t, s), land, tick, agentMoveMain, agentCorrupt }
  }
  // Only a moved main (no corruption).
  action stepMovedMain = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    any { prepare(t, s), land, tick, agentMoveMain }
  }
  // Agents writing slots inside windows.
  action stepWrites = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    nondet b1 = Set(true, false).oneOf()
    any { prepare(t, s), land, tick, openWindow, closeWindow, agentWriteSlot(s, b1) }
  }
  // Archive, cleanup, unarchive and a crash.
  action stepCrash = {
    nondet t = THREADS.oneOf()
    nondet s = SLOTS.oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    any { prepare(t, s), cleanup(t, b1, b2), unarchive(t), crash, land }
  }
  // One thread, one slot: unarchive racing its cleanup, then a crash (F3).
  // The guards only steer the walk (archive once it works, unarchive mid
  // cleanup, crash after its git step): still a subset of `step`.
  action stepUnarchive = any {
    prepare(1, 1), cleanStart(1), teardown(1), cleanGit(1, true, true), cleanRecord(1),
    all { th.get(1).cpc == "gitDone", crash },
    all { th.get(1).working != 0, archive(1) },
    all { th.get(1).cpc != "none", unarchive(1) },
  }

  // ============================================================== invariants
  // Security: patch code imported (setup, teardown, a slot's patches) is
  // only ever bytes the owner put there (a vouched or owner commit).
  val inv_NoUntrustedImport = not(ghost.badImport)
  // THREADBEAR-3P: a slot Threadbear checked out from a vouched main and
  // verified, that no agent wrote since, never has its setup skipped.
  val inv_NoWrongSetupSkip = not(ghost.wrongSkip)
  // A thread's CLI works only in a slot that is its own checkout.
  val inv_WorksOnlyInOwnSlot = THREADS.forall(t => th.get(t).working == 0 or slotIsOwn(t, th.get(t).working))
  // One maker at a time, and a slot mid-prepare is its maker's.
  val inv_OneMaker = all {
    THREADS.forall(t1 => THREADS.forall(t2 => t1 == t2 or not(
      MAKING.contains(th.get(t1).pc) and MAKING.contains(th.get(t2).pc)))),
    THREADS.forall(t => not(Set("claimed", "reset", "looked", "verified").contains(th.get(t).pc))
      or (Set("claimed", "thread").contains(slots.get(th.get(t).slot).st) and slots.get(th.get(t).slot).owner == t)),
  }
  // No two open threads' live records name one slot.
  val inv_RecordsDisjoint = THREADS.forall(t1 => THREADS.forall(t2 => t1 == t2 or not(
    LIVE.contains(th.get(t1).recKind) and LIVE.contains(th.get(t2).recKind) and th.get(t1).recSlot == th.get(t2).recSlot
    and not(th.get(t1).archived) and not(th.get(t2).archived))))
  // Every slot on a thread's branch is in that thread's saved record or
  // being made by it: none is left on a branch nobody will clean up.
  def accountedFor(s: int, o: int): bool =
    (saved.get(o).slot == s and LIVE.contains(saved.get(o).kind)) or th.get(o).pc != "idle"
      or (th.get(o).recSlot == s and LIVE.contains(th.get(o).recKind))
  val inv_NoOrphanSlot = SLOTS.forall(s => slots.get(s).st != "thread" or accountedFor(s, slots.get(s).owner))

  // =============================================== witnesses (should fail)
  val witness_SpareReused = not(ghost.reused)
  val witness_SetupRan = not(ghost.setupRan)
  val witness_HoldCleared = not(ghost.holdCleared)
  val witness_CleanedToSpare = not(ghost.spared)
  val witness_BorrowReclaimed = not(ghost.reclaimed)
  val witness_CrashRecovered = not(ghost.crashed and THREADS.exists(t => th.get(t).working != 0))
  val witness_HoldClearedThenSetup = not(ghost.holdCleared and ghost.setupRan)
  val witness_SetupRanAfterReuseInWindow = not(ghost.setupRan and ghost.reused and 0.to(MAX_T).exists(u => winHist.get(u)))
}

// As implemented: a Mac, a trusted repo other than Threadbear's own, every fault.
module worktreeTrust {
  import worktreeTrustBase(
    MAX_T = 5, FRESH_TICKS = 2, ALWAYS_REPO = false,
    AGENT_MOVES_MAIN = true, AGENT_CORRUPTS_OBJECTS = true, AGENT_WRITES_SLOTS = true,
    BORROWS = true, CRASHES = true, SAVE_LAG = false,
    FIX_GATE_FRESH = false, FIX_LOOK_AFTER_SLACK = false, FIX_START_CHECKS_SLOT = false, FIX_IMPORT_BOUND = false,
  ).*
}

// Threadbear's own checkout: always trusted, its main ref sandbox-protected.
module worktreeTrustOwnRepo {
  import worktreeTrustBase(
    MAX_T = 5, FRESH_TICKS = 2, ALWAYS_REPO = true,
    AGENT_MOVES_MAIN = false, AGENT_CORRUPTS_OBJECTS = true, AGENT_WRITES_SLOTS = true,
    BORROWS = true, CRASHES = true, SAVE_LAG = false,
    FIX_GATE_FRESH = false, FIX_LOOK_AFTER_SLACK = false, FIX_START_CHECKS_SLOT = false, FIX_IMPORT_BOUND = false,
  ).*
}

// The protocol's own races: other threads' windows, borrows, no agent
// writes into slots, no moved main, no crash.
module worktreeTrustNoAgents {
  import worktreeTrustBase(
    MAX_T = 5, FRESH_TICKS = 2, ALWAYS_REPO = false,
    AGENT_MOVES_MAIN = false, AGENT_CORRUPTS_OBJECTS = false, AGENT_WRITES_SLOTS = false,
    BORROWS = true, CRASHES = false, SAVE_LAG = false,
    FIX_GATE_FRESH = false, FIX_LOOK_AFTER_SLACK = false, FIX_START_CHECKS_SLOT = false, FIX_IMPORT_BOUND = false,
  ).*
}

// Every fault, with the fixes in the notes.
module worktreeTrustFixed {
  import worktreeTrustBase(
    MAX_T = 5, FRESH_TICKS = 2, ALWAYS_REPO = false,
    AGENT_MOVES_MAIN = true, AGENT_CORRUPTS_OBJECTS = true, AGENT_WRITES_SLOTS = true,
    BORROWS = true, CRASHES = true, SAVE_LAG = false,
    FIX_GATE_FRESH = true, FIX_LOOK_AFTER_SLACK = true, FIX_START_CHECKS_SLOT = true, FIX_IMPORT_BOUND = true,
  ).*
}
