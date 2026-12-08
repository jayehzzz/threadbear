// -*- mode: Bluespec; -*-
// Login pools in Threadbear, as implemented (not as intended). Two protocols
// that share no state, so two modules:
//
// 1. LoginPools: one runner picking a login per turn from a pool, marking a
//    login that ran dry, failing over (same provider, then another), waiting
//    for room, the room timer (endWait / earlyLogin / ownLoginBack), the limit
//    recheck, Token Stats readings, a shared login being removed, and the
//    runner restarting (in-memory state lost, usage.json and thread.json kept).
//    Bounds: logins A1, A2 (Claude; A2 is a login shared from the main Mac)
//    and C (Codex, the one provider here that limit-recheck can read without
//    a turn); one pool [A1, A2, C], all main (no backups); threads T1, T2
//    (PINNED says which have no pool). 1 tick = 10 minutes: RECHECK_MS = 1
//    tick, UNKNOWN_WAIT_MS = 3 ticks, idle CLI release (idleMinutes 30) =
//    3 ticks, WAIT_SLACK_MS (1 minute) rounds to 0. A provider's reset is
//    1..AHEAD ticks ahead. clock < MAX_T. Usage is one window per login
//    (remaining level 0 = under MIN_ROOM_PERCENT, 1 = some, 2 = plenty,
//    -1 = unknown) with its reset time.
//    Left out: per-model windows and modelFallback schedules, the Claude
//    "5-hour limit" message path (claudeFiveHourLimit: same shape, other
//    window), sign-in refusals (SignInState), backups (grok/opencode),
//    shared readings from other runners, Mike moving a thread mid-turn,
//    queued messages, snoozed/archived threads, carryOnAtReset off.
//
// 2. LoginShare: the main Mac's "Use this Mac's Claude logins" switch for
//    one other runner R: LoginSharer (sealKey + share calls through the
//    Convex relay, one send at a time, 30 s wait, retry timer) and R's
//    command intake (takeCommand with a lost answer and a heartbeat retry,
//    the 5-minute staleness check) and applyShared (R's shared login
//    folders become exactly what the share names). Bounds: emails x, y;
//    token versions 0 (not shared) .. 2; at most MAX_CMD relay commands;
//    1 tick = 1 minute (SHARE_STALE_MS = 5 ticks, heartbeat = 1 tick,
//    CALL_MS = 30 s: the main Mac's wait must end before the clock passes
//    the next tick).
//
// Action -> code (paths under runner/src unless said):
//  LoginPools
//   Tick ............ the clock; UsageStore.scheduleWake (usage.ts:478-506)
//                     makes a store block or window reset wake armRoomTimer
//                     (runner.ts:1304 accountsChanged -> sendAccounts:1585)
//   UseUp ........... the provider's real limit (a subscription is one limit
//                     wherever it's used: this runner, others, Mike's own CLI)
//   MikeSends ....... startTurn (runner.ts:3077-3170): clears waitingForRoom
//                     (3149), beforeTurn (4899-4924), deliver (3280-3410: a
//                     live session is reused with no account check; with none,
//                     "Account X isn't available on this Mac" at 3409-3410)
//   StartCarry ...... the restart carry-on (runner/stopped-work.ts:74-100)
//   TurnReading ..... the 'limits' output (runner.ts:3818-3856) and
//                     UsageStore.record (usage.ts:256-302); Claude's reading
//                     from rate_limit_event (adapters/claude/normalize.ts
//                     621-648: a rejected event with no parseable window is
//                     { windows: [], blocked: true })
//   TurnEnds ........ completeTurn/failTurn -> endTurn -> afterTurn
//                     (runner.ts:4335, 4804-4874) -> onUsageLimit
//                     (runner/pools.ts:338-388) with markRanDry (430-467),
//                     nextLogin (pools.ts:246-264), moveLogin (474-513),
//                     startWait (568-580), carryOn (629-643); a pinned thread
//                     waitForOwnLogin (519-534)
//   RoomTimer ....... armRoomTimer (runner/pools.ts:691-721): endWait
//                     (586-624), earlyLogin (652-670), ownLoginBack (677-685)
//   Recheck ......... LimitRecheck.readOne / refreshNow (limit-recheck.ts
//                     168-254) -> Runner.recordReading (runner.ts:1453-1485)
//   TokenStats ...... limits.json baseline (usage.ts:446-475, compute 368-428)
//   IdleRelease ..... scheduleIdle (runner/clis.ts:13-58), cfg.idleMs
//   RemoveShared .... applyShared removing a shared folder (login-share.ts
//                     340-347, 478-487) then rescan; renewTokens
//                     (runner.ts:1572-1586) only walks logins still listed
//   Restart ......... a new runner process: ranDry/dryRoom/readBack (runner.ts
//                     1081-1091) and CLIs gone; usage.json (usage.ts:548) and
//                     thread.json (waitingForRoom) kept
//  LoginShare
//   SetSwitch ....... LoginSharer.set (login-share.ts:599-648)
//   WantChange ...... a token made/renewed, a login hidden/noted/removed on
//                     the main Mac (shareable/gatherLogins 67-125)
//   Check ........... LoginSharer.check (659-674): onAccountsChanged
//                     (main.ts:2011) and the 10-minute timer (682-691)
//   MainHear/Timeout  sendOnce (727-799) awaiting relay.command
//                     (relay.ts:1726-1790, CALL_MS 30 s, "hasn't answered yet"
//                     -> state 'waiting' via the offline regex at 795)
//   RTake/RRetry .... ConvexSync.takeCommands/takeAndRun (sync.ts:5893-5960),
//                     command-intake.ts takeFailed/retryableTakes,
//                     convex/sync.ts:3577-3600 (same attempt -> true again),
//                     retryCommands on each heartbeat (sync.ts:6026-6035)
//   apply ........... sync.ts:6345-6358 (5-minute staleness), main.ts:776-809,
//                     applyShared (login-share.ts:415-489)
//   RRestart ........ R's process restarting: CommandIntake is in memory

module LoginPools {
  const FIX_OPEN_BLOCK: bool      // markRanDry bounds a store block that has no end
  const FIX_PERSIST_DRY: bool     // ranDry/dryRoom survive a restart
  const FIX_RELEASE_REMOVED: bool // a live CLI on a removed login is let go
  const PINNED: Set[str]          // threads with no pool
  const MAX_RESTARTS: int         // runner restarts allowed in a run

  pure val LOGINS: Set[str] = Set("A1", "A2", "C")
  pure val POOL: List[str] = ["A1", "A2", "C"]
  pure val THREADS: Set[str] = Set("T1", "T2")
  pure val THREAD_ORDER: List[str] = ["T1", "T2"]
  pure val SHARED: str = "A2"
  pure val NONE: int = -1
  pure val UNK: int = -1
  pure val INF_ROOM: int = 3
  pure val INF_T: int = 1000
  pure val NOL: str = ""
  // Every login-keyed map also has NOL, so a get on "no login" is always in
  // its domain: TLC and Apalache evaluate both sides of an if, and a get on
  // a missing key stops them (Apalache: "key not found").
  pure val LKEYS: Set[str] = LOGINS.union(Set(NOL))
  pure val MAX_T: int = 8
  pure val UNKNOWN_WAIT: int = 3
  pure val WAIT_SLACK: int = 0
  pure val IDLE: int = 3
  pure val AHEAD: int = 3

  pure def prov(l: str): str = if (l == "C") "codex" else "claude"
  pure def imax(a: int, b: int): int = if (a > b) a else b
  pure def imin(a: int, b: int): int = if (a < b) a else b

  type Ev = { kind: str, t: str, src: str, dst: str }
  type St = {
    clock: int,
    realOut: str -> int,     // the provider refuses while clock < realOut
    // usage.json (UsageStore live readings), persisted
    sBlocked: str -> bool,
    sUntil: str -> int,      // blockedUntil; NONE = the block has no end
    sRoom: str -> int,
    sReset: str -> int,
    // Runner memory
    ranDry: str -> int,      // 0 = none
    dryRoom: str -> int,     // NONE, 0..2, INF_ROOM
    readBack: str -> bool,
    present: str -> bool,    // the login is in this runner's account list
    // threads: acct and waits persisted (thread.json), the rest in memory
    acct: str -> str,
    waitUntil: str -> int,
    waitFor: str -> str,
    turnOn: str -> str,
    session: str -> str,
    idleAt: str -> int,
    carry: str -> bool,
    roomDirty: bool,
    restarts: int,
    // ghosts
    gRanDry: str -> int,     // ranDry/dryRoom as they'd be with no restart
    gDryRoom: str -> int,
    toldEnd: str -> int,     // latest end the runner set or was told for a block
    limitMoves: str -> int,  // limit failovers this tick
    clears: int,             // recheck readings that lifted a block this tick
    evs: Set[Ev],
  }

  var s: St

  // ------------------------------------------------------------ views

  // UsageStore.compute: blocked while live.blocked and (no blockedUntil or now < it) (usage.ts:390)
  pure def storeBlocked(st: St, l: str): bool =
    st.sBlocked.get(l) and (st.sUntil.get(l) == NONE or st.clock < st.sUntil.get(l))
  // afterReset: a window whose reset passed is full again (usage.ts:566-569)
  pure def room(st: St, l: str): int =
    if (st.sRoom.get(l) != UNK and st.sReset.get(l) != NONE and st.sReset.get(l) <= st.clock) 2 else st.sRoom.get(l)
  // Runner.usable: a ranDry login counts as blocked (runner/pools.ts:118-127)
  pure def blockedV(st: St, l: str): bool = storeBlocked(st, l) or st.ranDry.get(l) > st.clock
  // loginOk (pools.ts:161-165)
  pure def loginOk(st: St, l: str): bool =
    not(blockedV(st, l)) and (room(st, l) == UNK or room(st, l) >= 1)
  // weeklyReset (pools.ts:226-230)
  pure def resetOf(st: St, l: str): int =
    if (st.sRoom.get(l) != UNK and st.sReset.get(l) != NONE and st.sReset.get(l) > st.clock) st.sReset.get(l) else INF_T
  // pool.accountIds holds only logins this runner has (fromShared, defaultPools)
  pure def poolList(st: St): List[str] = POOL.select(l => st.present.get(l))

  // pickLogin (pools.ts:201-220), no `prefer`
  pure def pickLogin(st: St, p: str, excl: Set[str], current: str): str = {
    val members = poolList(st).select(l => prov(l) == p and not(excl.contains(l)))
    val hasCurrent = members.foldl(false, (acc, l) => acc or l == current)
    val best = members.foldl(NOL, (b, l) =>
      if (blockedV(st, l) or room(st, l) == UNK or room(st, l) < 1) b
      else if (b == NOL) l
      else if (resetOf(st, l) < resetOf(st, b)) l
      else if (resetOf(st, l) == resetOf(st, b) and room(st, l) > room(st, b)) l
      else b)
    val unknown = members.foldl(NOL, (b, l) =>
      if (b == NOL and not(blockedV(st, l)) and room(st, l) == UNK) l else b)
    if (hasCurrent and loginOk(st, current)) current
    else if (best != NOL) best
    else unknown
  }

  // nextLogin (pools.ts:246-264), every login main tier
  pure def nextLogin(st: St, threadAcct: str): str = {
    val same = pickLogin(st, prov(threadAcct), Set(threadAcct), NOL)
    val provs = ["claude", "codex"].select(p => p != prov(threadAcct) and poolList(st).foldl(false, (a, l) => a or prov(l) == p))
    val other = provs.foldl(NOL, (b, p) => if (b != NOL) b else pickLogin(st, p, Set(), NOL))
    if (same != NOL) same else other
  }

  // Runner.dryUntil (runner/pools.ts:136-142, usage.ts:348-352)
  pure def dryUntil(st: St, l: str): int =
    if (st.ranDry.get(l) > st.clock) st.ranDry.get(l)
    else if (st.sBlocked.get(l) and st.sUntil.get(l) != NONE and st.sUntil.get(l) > st.clock) st.sUntil.get(l)
    else NONE

  // backAt (pools.ts:319-333)
  pure def backAt(st: St, l: str): int = {
    val r = room(st, l)
    val holding = r != UNK and r < 1
    val rs = st.sReset.get(l)
    val d = dryUntil(st, l)
    if (not(holding) and blockedV(st, l))
      (if (d != NONE) d else if (r != UNK and rs != NONE and rs > st.clock) rs else NONE)
    else if (holding) (if (rs != NONE and rs > st.clock) rs else NONE)
    else NONE
  }

  // roomWait (pools.ts:287-301)
  pure def roomWait(st: St): (int, str) = {
    val first = poolList(st).foldl((INF_T, NOL), (acc, l) =>
      if (loginOk(st, l)) acc
      else if (backAt(st, l) != NONE and backAt(st, l) < acc._1) (backAt(st, l), l)
      else acc)
    if (first._2 == NOL) (st.clock + UNKNOWN_WAIT, NOL) else (first._1 + WAIT_SLACK, first._2)
  }

  // blockedUntil (pools.ts:365-377); msg = parseResetIn of the error, as an absolute tick
  pure def blockedUntilFn(st: St, l: str, msg: int): int = {
    val r = room(st, l)
    val rs = st.sReset.get(l)
    if (r != UNK and r < 1 and rs != NONE and rs > st.clock) rs
    else if (msg != NONE) msg
    else if (r != UNK and rs != NONE and rs > st.clock) rs
    else st.clock + UNKNOWN_WAIT
  }

  pure def emit(st: St, k: str, t: str, f: str, dst: str): St =
    { ...st, evs: st.evs.union(Set({ kind: k, t: t, src: f, dst: dst })) }

  // ------------------------------------------------------------ transitions

  // markRanDry (runner/pools.ts:430-467), non-5-hour path
  pure def markRanDry(st: St, l: str, msg: int): St = {
    val until = blockedUntilFn(st, l, msg)
    val blockedBefore = blockedV(st, l)
    val gBlockedBefore = storeBlocked(st, l) or st.gRanDry.get(l) > st.clock
    val roomNow = if (room(st, l) == UNK) INF_ROOM else room(st, l)
    val stillDry = st.ranDry.get(l) > st.clock and st.dryRoom.get(l) != NONE
    val gStillDry = st.gRanDry.get(l) > st.clock and st.gDryRoom.get(l) != NONE
    // pools.ts:453 `if (account.usage?.blocked) return;` skips the store write.
    // FIX_OPEN_BLOCK (the fix as written): it returns only when the store's
    // block has an end still ahead (UsageStore.blockedUntil).
    val storeEnd = st.sBlocked.get(l) and st.sUntil.get(l) != NONE and st.sUntil.get(l) > st.clock
    val writeStore = not(blockedBefore) or (FIX_OPEN_BLOCK and not(storeEnd))
    { ...st,
      ranDry: st.ranDry.set(l, until),
      dryRoom: if (stillDry) st.dryRoom else st.dryRoom.set(l, if (blockedBefore) 0 else roomNow),
      readBack: st.readBack.set(l, false),
      gRanDry: st.gRanDry.set(l, until),
      gDryRoom: if (gStillDry) st.gDryRoom else st.gDryRoom.set(l, if (gBlockedBefore) 0 else roomNow),
      sBlocked: if (writeStore) st.sBlocked.set(l, true) else st.sBlocked,
      sUntil: if (writeStore) st.sUntil.set(l, until) else st.sUntil,
      toldEnd: st.toldEnd.set(l, imax(st.toldEnd.get(l), until)),
    }
  }

  // The 'limits' output of a turn on l (runner.ts:3818-3856) into
  // UsageStore.record (usage.ts:256-302).
  // A reading with hasWin false and rs set is a rejection with no window
  // that names its reset (resetsAt): normalize.ts drops rs unless
  // FIX_OPEN_BLOCK, which carries it as blockedUntil.
  pure def turnReading(st: St, l: str, blocked: bool, hasWin: bool, r: int, rs: int): St = {
    val was = st.dryRoom.get(l)
    val dry = was != NONE and st.ranDry.get(l) > st.clock
    val least = if (blocked) 0 else if (hasWin) r else was
    val ends = blocked and hasWin and r < 1 and rs != NONE
    // FIX_OPEN_BLOCK: the CLI's own end for a block no window explains, if ahead
    val ownEnd = if (FIX_OPEN_BLOCK and blocked and not(hasWin) and rs != NONE and rs > st.clock) rs else NONE
    val end = if (ends) rs else ownEnd
    val newRanDry = if (dry and end != NONE) imax(st.ranDry.get(l), end) else st.ranDry.get(l)
    val gwas = st.gDryRoom.get(l)
    val gdry = gwas != NONE and st.gRanDry.get(l) > st.clock
    val gleast = if (blocked) 0 else if (hasWin) r else gwas
    val gNewRanDry = if (gdry and end != NONE) imax(st.gRanDry.get(l), end) else st.gRanDry.get(l)
    val recBlocked = if (dry and not(blocked)) true else blocked
    // FIX_OPEN_BLOCK: with no end of its own, a login no recheck reads
    // (Claude) gets the documented 30 minutes (runner.ts limits handler).
    val fallback = if (FIX_OPEN_BLOCK and blocked and prov(l) == "claude" and not(ends) and ownEnd == NONE) st.clock + UNKNOWN_WAIT else NONE
    val passed = if (ownEnd != NONE) ownEnd else fallback
    // The store's end: a window at its limit first (usage.ts:285-286), then
    // what the runner passed: ranDry while dry (always with the fix, only
    // for a reading that isn't blocked without it), else that end.
    val recUntil = if (ends) rs else if (dry and (FIX_OPEN_BLOCK or not(blocked))) newRanDry else passed
    { ...st,
      dryRoom: if (dry) st.dryRoom.set(l, imin(was, least)) else st.dryRoom,
      ranDry: st.ranDry.set(l, newRanDry),
      gDryRoom: if (gdry) st.gDryRoom.set(l, imin(gwas, gleast)) else st.gDryRoom,
      gRanDry: st.gRanDry.set(l, gNewRanDry),
      sRoom: if (hasWin) st.sRoom.set(l, r) else st.sRoom,
      sReset: if (hasWin) st.sReset.set(l, rs) else st.sReset,
      sBlocked: st.sBlocked.set(l, recBlocked),
      sUntil: st.sUntil.set(l, if (recBlocked) recUntil else NONE),
      toldEnd: if (blocked) st.toldEnd.set(l, if (end != NONE) imax(st.toldEnd.get(l), end) else if (dry) st.toldEnd.get(l) else passed) else st.toldEnd,
      roomDirty: true,
    }
  }

  // Runner.recordReading (runner.ts:1453-1485), full snapshot from limit-recheck
  pure def recheckReading(st: St, l: str, blocked: bool, hasWin: bool, r: int, rs: int): St = {
    val least = if (hasWin) r else UNK
    val was = st.dryRoom.get(l)
    val clear = not(blocked) and least != UNK and least >= 1 and (was == NONE or least > was)
    val keep = not(clear) and st.ranDry.get(l) > st.clock
    val gwas = st.gDryRoom.get(l)
    val gclear = not(blocked) and least != UNK and least >= 1 and (gwas == NONE or least > gwas)
    val gkeep = not(gclear) and st.gRanDry.get(l) > st.clock
    val recBlocked = if (keep and not(blocked)) true else blocked
    val recUntil = if (keep and not(blocked)) st.ranDry.get(l) else if (blocked and hasWin and r < 1 and rs != NONE) rs else NONE
    val newLeast = if (blocked) 0 else if (least == UNK) was else least
    val gNewLeast = if (blocked) 0 else if (least == UNK) gwas else least
    val st1 = { ...st,
      ranDry: if (clear) st.ranDry.set(l, 0) else st.ranDry,
      dryRoom: if (clear) st.dryRoom.set(l, NONE) else if (keep and was != NONE) st.dryRoom.set(l, imin(was, newLeast)) else st.dryRoom,
      readBack: if (clear) st.readBack.set(l, true) else st.readBack,
      gRanDry: if (gclear) st.gRanDry.set(l, 0) else st.gRanDry,
      gDryRoom: if (gclear) st.gDryRoom.set(l, NONE) else if (gkeep and gwas != NONE) st.gDryRoom.set(l, imin(gwas, gNewLeast)) else st.gDryRoom,
      sRoom: if (hasWin) st.sRoom.set(l, r) else st.sRoom,
      sReset: if (hasWin) st.sReset.set(l, rs) else st.sReset,
      sBlocked: st.sBlocked.set(l, recBlocked),
      sUntil: st.sUntil.set(l, if (recBlocked) recUntil else NONE),
      toldEnd: if (blocked) st.toldEnd.set(l, if (hasWin and r < 1 and rs != NONE) imax(st.toldEnd.get(l), rs) else NONE) else st.toldEnd,
      roomDirty: true,
    }
    if (clear) emit({ ...st1, clears: imin(st1.clears + 1, 9) }, "recheckClear", NOL, l, l) else st1
  }

  // moveLogin (runner/pools.ts:474-513): a new session on the new login
  pure def moveLogin(st: St, t: str, dst: str, kind: str): St =
    emit({ ...st, acct: st.acct.set(t, dst), session: st.session.set(t, NOL) }, kind, t, st.acct.get(t), dst)

  // startWait (runner/pools.ts:568-580); its armRoomTimer runs as RoomTimer
  pure def startWait(st: St, t: str, w: (int, str)): St =
    emit({ ...st, waitUntil: st.waitUntil.set(t, w._1), waitFor: st.waitFor.set(t, w._2), roomDirty: true }, "wait", t, st.acct.get(t), w._2)

  // beforeTurn (runner.ts:4899-4924): stay if OK, else move, else start where it is
  pure def beforeTurn(st: St, t: str): St = {
    val l = st.acct.get(t)
    val nxt = nextLogin(st, l)
    if (st.present.get(l) and loginOk(st, l)) st
    else if (nxt == NOL) st
    else moveLogin(st, t, nxt, "move")
  }

  // deliver (runner.ts:3280-3410): a live CLI is reused as is; else a new one
  // on rec.accountId, which must be listed
  pure def deliver(st: St, t: str, origin: str): St = {
    val l = st.acct.get(t)
    val sess0 = st.session.get(t)
    val sess = if (FIX_RELEASE_REMOVED and sess0 != NOL and not(st.present.get(sess0))) NOL else sess0
    val on = if (sess != NOL) sess else l
    val kind = if (loginOk(st, on)) origin else "startAnyway"
    if (sess != NOL) emit({ ...st, turnOn: st.turnOn.set(t, sess) }, kind, t, NOL, sess)
    else if (st.present.get(l)) emit({ ...st, session: st.session.set(t, l), turnOn: st.turnOn.set(t, l) }, kind, t, NOL, l)
    else emit({ ...st, session: st.session.set(t, NOL) }, "failAbsent", t, NOL, l)
  }

  // startTurn: any turn ends a wait (runner.ts:3149-3152), then beforeTurn
  // for a pool thread (3160), then deliver
  pure def startTurnFlow(st: St, t: str, origin: str): St = {
    val wasWaiting = st.waitUntil.get(t) != NONE
    val st1 = { ...st, waitUntil: st.waitUntil.set(t, NONE), waitFor: st.waitFor.set(t, NOL), roomDirty: st.roomDirty or wasWaiting }
    val st2 = if (PINNED.contains(t)) st1 else beforeTurn(st1, t)
    deliver(st2, t, origin)
  }

  // waitForOwnLogin (runner/pools.ts:519-534)
  pure def waitOwn(st: St, t: str, msg: int): St = {
    val l = st.acct.get(t)
    val b = backAt(st, l)
    val at = if (not(st.present.get(l))) st.clock + UNKNOWN_WAIT else if (b != NONE) b else blockedUntilFn(st, l, msg)
    startWait(st, t, (at + WAIT_SLACK, l))
  }

  // onUsageLimit for a pool thread (runner/pools.ts:338-388)
  pure def onLimitPooled(st: St, t: str, l: str, msg: int): St = {
    val st1 = if (st.present.get(l)) markRanDry(st, l, msg) else st
    val nxt = nextLogin(st1, st1.acct.get(t))
    val st2 = moveLogin(st1, t, nxt, "limitMove")
    val st3 = { ...st2, limitMoves: st2.limitMoves.set(t, imin(st2.limitMoves.get(t) + 1, 9)) }
    if (nxt == NOL) startWait(st1, t, roomWait(st1))
    else startTurnFlow(st3, t, "carryOn")
  }

  pure def turnEnds(st: St, t: str, msg: int): St = {
    val l = st.turnOn.get(t)
    val st1 = { ...st, turnOn: st.turnOn.set(t, NOL), idleAt: st.idleAt.set(t, st.clock) }
    if (st.realOut.get(l) > st.clock)
      (if (PINNED.contains(t)) waitOwn(emit(st1, "limit", t, l, l), t, msg)
       else onLimitPooled(emit(st1, "limit", t, l, l), t, l, msg))
    else emit(st1, "completed", t, l, l)
  }

  // endWait (runner/pools.ts:586-624)
  pure def endWait(st: St, t: str, early: str): St = {
    val st0 = { ...st, waitUntil: st.waitUntil.set(t, NONE), waitFor: st.waitFor.set(t, NOL) }
    val l = st0.acct.get(t)
    val cur = st0.present.get(l)
    val dest = if (early != NOL and st0.present.get(early) and loginOk(st0, early)) early else NOL
    val nxt = nextLogin(st0, l)
    if (PINNED.contains(t))
      (if (cur and not(loginOk(st0, l))) waitOwn(st0, t, NONE) else startTurnFlow(st0, t, "carryOn"))
    else if (dest != NOL) startTurnFlow(moveLogin(st0, t, dest, "move"), t, "carryOn")
    else if (not(cur) or not(loginOk(st0, l)))
      (if (nxt == NOL) startWait(st0, t, roomWait(st0)) else startTurnFlow(moveLogin(st0, t, nxt, "move"), t, "carryOn"))
    else startTurnFlow(st0, t, "carryOn")
  }

  // earlyLogin (runner/pools.ts:652-670)
  pure def earlyLogin(st: St, t: str): str = {
    val nxt = nextLogin(st, st.acct.get(t))
    if (PINNED.contains(t) or nxt == NOL) NOL
    else if (nxt != st.waitFor.get(t) or st.clock < st.waitUntil.get(t) - WAIT_SLACK) nxt
    else NOL
  }

  // ownLoginBack (runner/pools.ts:677-685)
  pure def ownLoginBack(st: St, t: str): bool = {
    val l = st.acct.get(t)
    not(PINNED.contains(t)) and st.present.get(l) and st.readBack.get(l) and loginOk(st, l)
  }

  // one thread of armRoomTimer's loop (runner/pools.ts:700-710)
  pure def roomTimerOne(st: St, t: str): St =
    if (st.waitUntil.get(t) == NONE or st.turnOn.get(t) != NOL) st
    else if (st.waitUntil.get(t) <= st.clock) endWait(st, t, NOL)
    else if (earlyLogin(st, t) != NOL) endWait(st, t, earlyLogin(st, t))
    else if (ownLoginBack(st, t)) endWait(st, t, NOL)
    else st

  // The ticks 1..AHEAD after c. A constant range mapped, not
  // (c + 1).to(c + AHEAD), so Apalache sees a fixed-size set.
  pure def ahead(c: int): Set[int] = 1.to(AHEAD).map(d => c + d)

  // What a reading of l can say now. Claude: rate_limit_event (normalize.ts
  // 621-648): out -> rejected with the window at 0, or no parseable window
  // (line 646: rateLimitType missing or not in RATE_LIMIT_WINDOWS, e.g.
  // "overage", or no utilization, which sdk.d.ts makes optional). Codex: also
  // a refusal while its reading shows room (the 402 case markRanDry's
  // dryRoom guards against, runner/pools.ts:441-447).
  pure def readings(st: St, l: str): Set[(bool, bool, int, int)] = {
    val out = st.realOut.get(l) > st.clock
    val future = ahead(st.clock)
    val roomy = tuples(Set(1, 2), future).map(p => (false, true, p._1, p._2))
    if (not(out)) roomy
    else if (prov(l) == "claude") Set((true, true, 0, st.realOut.get(l)), (true, false, UNK, st.realOut.get(l)), (true, false, UNK, NONE))
    else Set((true, true, 0, st.realOut.get(l)), (true, false, UNK, NONE)).union(roomy)
  }

  // ------------------------------------------------------------ init/actions

  action init = {
    nondet a1 = LOGINS.oneOf()
    nondet a2 = LOGINS.oneOf()
    nondet r = Set(UNK, 1, 2).oneOf()
    all {
      s' = {
        clock: 0,
        realOut: LKEYS.mapBy(l => 0),
        sBlocked: LKEYS.mapBy(l => false),
        sUntil: LKEYS.mapBy(l => NONE),
        sRoom: LKEYS.mapBy(l => r),
        sReset: LKEYS.mapBy(l => NONE),
        ranDry: LKEYS.mapBy(l => 0),
        dryRoom: LKEYS.mapBy(l => NONE),
        readBack: LKEYS.mapBy(l => false),
        present: LKEYS.mapBy(l => true),
        acct: Map("T1" -> a1, "T2" -> a2),
        waitUntil: THREADS.mapBy(t => NONE),
        waitFor: THREADS.mapBy(t => NOL),
        turnOn: THREADS.mapBy(t => NOL),
        session: THREADS.mapBy(t => NOL),
        idleAt: THREADS.mapBy(t => 0),
        carry: THREADS.mapBy(t => false),
        roomDirty: false,
        restarts: 0,
        gRanDry: LKEYS.mapBy(l => 0),
        gDryRoom: LKEYS.mapBy(l => NONE),
        toldEnd: LKEYS.mapBy(l => NONE),
        limitMoves: THREADS.mapBy(t => 0),
        clears: 0,
        evs: Set(),
      },
    }
  }

  pure def fresh(st: St): St = { ...st, evs: Set() }

  action Tick = all {
    s.clock < MAX_T,
    val c = s.clock + 1
    s' = { ...fresh(s), clock: c, limitMoves: THREADS.mapBy(t => 0), clears: 0,
           roomDirty: s.roomDirty or LOGINS.exists(l => s.sUntil.get(l) == c or s.sReset.get(l) == c) },
  }

  action UseUp = {
    nondet l = LOGINS.oneOf()
    nondet until = ahead(s.clock).oneOf()
    all {
      s.realOut.get(l) <= s.clock,
      s' = emit({ ...fresh(s), realOut: s.realOut.set(l, until) }, "useUp", NOL, l, l),
    }
  }

  action MikeSends = {
    nondet t = THREADS.oneOf()
    all {
      s.turnOn.get(t) == NOL,
      s' = startTurnFlow(fresh(s), t, "mike"),
    }
  }

  action StartCarry = {
    nondet t = THREADS.oneOf()
    all {
      s.carry.get(t),
      s.turnOn.get(t) == NOL,
      s' = startTurnFlow({ ...fresh(s), carry: s.carry.set(t, false) }, t, "carryOn"),
    }
  }

  action TurnReading = {
    nondet t = THREADS.oneOf()
    val l = s.turnOn.get(t)
    all {
      l != NOL,
      nondet rd = readings(s, l).oneOf()
      s' = turnReading(fresh(s), l, rd._1, rd._2, rd._3, rd._4),
    }
  }

  action TurnEnds = {
    nondet t = THREADS.oneOf()
    nondet msg = Set(NONE).union(ahead(s.clock)).oneOf()
    all {
      s.turnOn.get(t) != NOL,
      s' = turnEnds(fresh(s), t, msg),
    }
  }

  action RoomTimer = all {
    s.roomDirty or THREADS.exists(t => s.waitUntil.get(t) != NONE and s.waitUntil.get(t) <= s.clock),
    s' = { ...THREAD_ORDER.foldl(fresh(s), (acc, t) => roomTimerOne(acc, t)), roomDirty: false },
  }

  action Recheck = {
    nondet l = Set("C").oneOf()
    all {
      s.present.get(l),
      nondet rd = readings(s, l).oneOf()
      s' = recheckReading(fresh(s), l, rd._1, rd._2, rd._3, rd._4),
    }
  }

  action TokenStats = {
    nondet l = Set("A1", "A2").oneOf()
    val out = s.realOut.get(l) > s.clock
    nondet w = (if (out) Set((0, s.realOut.get(l))) else tuples(Set(1, 2), ahead(s.clock))).oneOf()
    all {
      s.present.get(l),
      s' = { ...fresh(s), sRoom: s.sRoom.set(l, w._1), sReset: s.sReset.set(l, w._2), roomDirty: true },
    }
  }

  action IdleRelease = {
    nondet t = THREADS.oneOf()
    all {
      s.session.get(t) != NOL,
      s.turnOn.get(t) == NOL,
      s.clock >= s.idleAt.get(t) + IDLE,
      s' = { ...fresh(s), session: s.session.set(t, NOL) },
    }
  }

  action RemoveShared = all {
    s.present.get(SHARED),
    val st1 = { ...fresh(s), present: s.present.set(SHARED, false), roomDirty: true }
    s' = if (FIX_RELEASE_REMOVED)
           { ...st1, session: THREADS.mapBy(t => if (s.session.get(t) == SHARED and s.turnOn.get(t) == NOL) NOL else s.session.get(t)) }
         else st1,
  }

  action Restart = all {
    s.restarts < MAX_RESTARTS,
    s' = emit({ ...fresh(s),
      restarts: s.restarts + 1,
      ranDry: if (FIX_PERSIST_DRY) s.ranDry else LKEYS.mapBy(l => 0),
      dryRoom: if (FIX_PERSIST_DRY) s.dryRoom else LKEYS.mapBy(l => NONE),
      readBack: LKEYS.mapBy(l => false),
      carry: THREADS.mapBy(t => s.carry.get(t) or s.turnOn.get(t) != NOL),
      turnOn: THREADS.mapBy(t => NOL),
      session: THREADS.mapBy(t => NOL),
      roomDirty: true,
    }, "restart", NOL, NOL, NOL),
  }

  action step = any {
    Tick, UseUp, MikeSends, StartCarry, TurnReading, TurnEnds,
    RoomTimer, Recheck, TokenStats, IdleRelease, RemoveShared, Restart,
  }

  // ------------------------------------------------------------ invariants

  // A Claude login is never held out by a store block nothing will end:
  // Claude has no limit recheck (limit-recheck.ts: no readLimits for
  // claude), so only a turn on it could ever clear such a block.
  val inv_ClaudeBlockHasEnd = LOGINS.forall(l =>
    not(prov(l) == "claude" and s.present.get(l) and s.sBlocked.get(l) and s.sUntil.get(l) == NONE
        and s.ranDry.get(l) <= s.clock and THREADS.forall(t => s.turnOn.get(t) != l)))

  // Bounded liveness: once both the end the runner set or was told for a
  // Claude login's block and the provider's real reset are a tick past, the
  // runner no longer counts it blocked.
  val inv_ClaudeBackAfterToldEnd = LOGINS.forall(l =>
    (prov(l) == "claude" and s.present.get(l) and s.toldEnd.get(l) != NONE
     and s.clock >= imax(s.toldEnd.get(l), s.realOut.get(l)) + 1
     and THREADS.forall(t => s.turnOn.get(t) != l)) implies not(blockedV(s, l)))

  // The runner never moves a thread onto, or carries on / sends Mike's turn
  // to, a login it ran dry and would still hold out had it not restarted.
  val inv_NoRunnerTurnOnDryLogin = s.evs.forall(e =>
    (e.kind == "move" or e.kind == "limitMove" or e.kind == "carryOn" or e.kind == "mike")
      implies not(s.gRanDry.get(e.dst) > s.clock))

  // No turn starts on a login this runner no longer has (a shared login
  // the main Mac took back, sealed token deleted).
  val inv_NoTurnOnRemovedLogin = s.evs.forall(e =>
    (e.kind == "carryOn" or e.kind == "mike" or e.kind == "startAnyway") implies s.present.get(e.dst))

  // No runaway failover: within one tick a thread fails over on limits at
  // most once per other login in its pool, plus once per recheck reading
  // that lifted a block that tick (recordReading's "back with more room").
  val inv_FailoversPerTickBounded = THREADS.forall(t => s.limitMoves.get(t) <= POOL.length() - 1 + s.clears)

  // A thread waiting for room has no turn running.
  val inv_WaitMeansIdle = THREADS.forall(t => s.waitUntil.get(t) != NONE implies s.turnOn.get(t) == NOL)

  // A turn always runs on its thread's own login.
  val inv_TurnOnOwnLogin = THREADS.forall(t => s.turnOn.get(t) != NOL implies s.turnOn.get(t) == s.acct.get(t))

  // ------------------------------------------------------------ witnesses (should be violated)

  val witness_LimitFailover = not(s.evs.exists(e => e.kind == "limitMove"))
  val witness_CrossProviderFailover = not(s.evs.exists(e => e.kind == "limitMove" and prov(e.src) != prov(e.dst)))
  val witness_Waiting = not(THREADS.exists(t => s.waitUntil.get(t) != NONE))
  val witness_CarryOnAfterWait = not(s.evs.exists(e => e.kind == "carryOn") and s.restarts == 0 and THREADS.exists(t => s.limitMoves.get(t) == 0))
  val witness_RecheckClear = not(s.evs.exists(e => e.kind == "recheckClear"))
  val witness_OpenEndedBlock = not(LOGINS.exists(l => s.sBlocked.get(l) and s.sUntil.get(l) == NONE))
  val witness_RemovedWithLiveSession = not(not(s.present.get(SHARED)) and THREADS.exists(t => s.session.get(t) == SHARED))
  val witness_Restarted = not(s.restarts > 0 and THREADS.exists(t => s.waitUntil.get(t) != NONE))
}

// The code as it is: both threads in the pool.
module failover {
  import LoginPools(FIX_OPEN_BLOCK = false, FIX_PERSIST_DRY = false, FIX_RELEASE_REMOVED = false, PINNED = Set(), MAX_RESTARTS = 1).*
}

// T2 pinned to its login (no pool).
module failoverPinned {
  import LoginPools(FIX_OPEN_BLOCK = false, FIX_PERSIST_DRY = false, FIX_RELEASE_REMOVED = false, PINNED = Set("T2"), MAX_RESTARTS = 1).*
}

// No restarts: what needs no crash or deploy to happen.
module failoverNoRestart {
  import LoginPools(FIX_OPEN_BLOCK = false, FIX_PERSIST_DRY = false, FIX_RELEASE_REMOVED = false, PINNED = Set("T2"), MAX_RESTARTS = 0).*
}

// With the three fixes the notes suggest. FIX_OPEN_BLOCK is the F1 fix as
// written in the runner (normalize.ts carries resetsAt, the limits handler
// passes it on, with the 30-minute end when none is named on a login no
// recheck reads; markRanDry bounds a block with no end).
module failoverFixed {
  import LoginPools(FIX_OPEN_BLOCK = true, FIX_PERSIST_DRY = true, FIX_RELEASE_REMOVED = true, PINNED = Set("T2"), MAX_RESTARTS = 1).*
}

// The same, with both threads in the pool.
module failoverFixedPooled {
  import LoginPools(FIX_OPEN_BLOCK = true, FIX_PERSIST_DRY = true, FIX_RELEASE_REMOVED = true, PINNED = Set(), MAX_RESTARTS = 1).*
}

module LoginShare {
  const FIX_MONOTONIC: bool  // R refuses a share older than the newest it applied

  pure val EMAILS: Set[str] = Set("x", "y")
  pure val MAX_CMD: int = 6
  pure val CMDS: Set[int] = 1.to(MAX_CMD)
  // The command maps' keys: 0 is "none" (waitCmd between sends) and
  // MAX_CMD + 1 the one past the last, so no get or set, on either side of
  // an if, falls outside a map's domain (TLC: "not in the domain").
  pure val CKEYS: Set[int] = 0.to(MAX_CMD + 1)
  pure val MAX_T: int = 8
  pure val SHARE_STALE: int = 5
  pure val MAX_VER: int = 2
  pure val EMPTY: str -> int = EMAILS.mapBy(e => 0)

  pure def imax(a: int, b: int): int = if (a > b) a else b
  pure def imin(a: int, b: int): int = if (a < b) a else b
  pure def nonEmpty(m: str -> int): bool = EMAILS.exists(e => m.get(e) > 0)

  type St = {
    clock: int,
    want: str -> int,          // what gatherLogins(shareable(...)) gives now
    // login-share.json's row for R (persisted)
    row: bool, rowOn: bool, rowState: str,
    digestSet: bool, digest: str -> int,
    triedSet: bool, tried: str -> int,
    // LoginSharer memory: the send going and one asked for after it
    going: bool, sendOn: bool, payload: str -> int, phase: str, waitCmd: int, nextQueued: bool,
    // Convex commands table
    cmdKind: int -> str, cmdPayload: int -> (str -> int), cmdAt: int -> int, cmdState: int -> str,
    nextCmd: int,
    // R
    rRetry: int -> bool,       // CommandIntake retryTake (memory)
    rFolders: str -> int,      // R's shared login folders: token version, 0 = none
    rNewest: int,              // FIX_MONOTONIC only
    everOn: bool,
    evs: Set[str],
  }

  var s: St

  pure def emit(st: St, k: str): St = { ...st, evs: st.evs.union(Set(k)) }

  pure def queueCmd(st: St, kind: str, p: str -> int): St =
    { ...st,
      cmdKind: st.cmdKind.set(st.nextCmd, kind),
      cmdPayload: st.cmdPayload.set(st.nextCmd, p),
      cmdAt: st.cmdAt.set(st.nextCmd, st.clock),
      cmdState: st.cmdState.set(st.nextCmd, "pending"),
      waitCmd: st.nextCmd,
      nextCmd: st.nextCmd + 1 }

  // sendOnce's start (login-share.ts:727-752): tried, then sealKey if any
  // login goes, else straight to the share
  pure def sendStart(st: St): St = {
    val p = if (st.rowOn) st.want else EMPTY
    val st1 = { ...st, going: true, sendOn: st.rowOn, payload: p, triedSet: true, tried: p }
    if (not(st.row)) st
    else if (nonEmpty(p)) { ...queueCmd(st1, "key", EMPTY), phase: "key" }
    else { ...queueCmd(st1, "share", p), phase: "share" }
  }

  // send (705-725): one at a time, one more after it. A send needs up to two
  // commands; past the model's MAX_CMD it stays owed (not quiescent).
  pure def send(st: St): St =
    if (st.going or st.nextCmd + 1 > MAX_CMD) { ...st, nextQueued: true } else sendStart(st)

  // finish (732-746), then the send asked for meanwhile
  pure def finish(st: St, state: str, setDigest: bool): St = {
    val cur = st.row and st.rowOn == st.sendOn
    val st1 =
      if (not(cur)) st
      else if (not(st.sendOn) and state == "ok") { ...st, row: false, rowOn: false, rowState: "off", digestSet: false, triedSet: false }
      else { ...st, rowState: state, digestSet: st.digestSet or setDigest, digest: if (setDigest) st.payload else st.digest }
    val st2 = { ...st1, going: false, phase: "none", waitCmd: 0 }
    if (st2.nextQueued and st2.nextCmd + 1 <= MAX_CMD) sendStart({ ...st2, nextQueued: false }) else st2
  }

  // R running a taken command (sync.ts:6345-6358, main.ts:776-809, applyShared)
  pure def apply(st: St, c: int): St = {
    val stale = st.clock - st.cmdAt.get(c) > SHARE_STALE
    val superseded = FIX_MONOTONIC and st.cmdKind.get(c) == "share" and c < st.rNewest
    val st0 = { ...st, rRetry: st.rRetry.set(c, false) }
    if (stale) emit({ ...st0, cmdState: st.cmdState.set(c, "failed") }, "staleRefused")
    else if (superseded) emit({ ...st0, cmdState: st.cmdState.set(c, "failed") }, "superseded")
    else if (st.cmdKind.get(c) == "share")
      emit({ ...st0, cmdState: st.cmdState.set(c, "done"), rFolders: st.cmdPayload.get(c), rNewest: imax(st.rNewest, c) }, "applied")
    else { ...st0, cmdState: st.cmdState.set(c, "done") }
  }

  pure def check(st: St, retry: bool): St = {
    val cur = if (st.rowOn) st.want else EMPTY
    val due = st.row and not(st.going) and
      (if (retry) (st.rowState != "ok" or not(st.digestSet) or st.digest != cur)
       else (not(st.triedSet) or st.tried != cur))
    if (due) send(st) else st
  }

  pure def fresh(st: St): St = { ...st, evs: Set() }

  pure def quiescent(st: St): bool =
    CMDS.forall(c => st.cmdState.get(c) != "pending" and not(st.cmdState.get(c) == "taken" and st.rRetry.get(c)))
    and not(st.going) and not(st.nextQueued)

  action init = {
    nondet wx = Set(0, 1).oneOf()
    nondet wy = Set(0, 1).oneOf()
    all {
      s' = {
        clock: 0,
        want: Map("x" -> wx, "y" -> wy),
        row: false, rowOn: false, rowState: "off",
        digestSet: false, digest: EMPTY, triedSet: false, tried: EMPTY,
        going: false, sendOn: false, payload: EMPTY, phase: "none", waitCmd: 0, nextQueued: false,
        cmdKind: CKEYS.mapBy(c => ""), cmdPayload: CKEYS.mapBy(c => EMPTY), cmdAt: CKEYS.mapBy(c => 0), cmdState: CKEYS.mapBy(c => "none"),
        nextCmd: 1,
        rRetry: CKEYS.mapBy(c => false),
        rFolders: EMPTY,
        rNewest: 0,
        everOn: false,
        evs: Set(),
      },
    }
  }

  action Tick = all {
    s.clock < MAX_T,
    // CALL_MS: the main Mac's 30-second wait ends before the next tick passes
    s.phase == "none" or s.clock < s.cmdAt.get(s.waitCmd) + 1,
    s' = { ...fresh(s), clock: s.clock + 1 },
  }

  action SetSwitch = {
    nondet on = Set(true, false).oneOf()
    all {
      on or s.row,
      s' = send({ ...fresh(s), row: true, rowOn: on, rowState: "waiting", digestSet: false, triedSet: false, everOn: s.everOn or on }),
    }
  }

  action WantChange = {
    nondet e = EMAILS.oneOf()
    nondet v = 0.to(MAX_VER).oneOf()
    all {
      v != s.want.get(e),
      v == 0 or v > s.want.get(e),
      s' = emit({ ...fresh(s), want: s.want.set(e, v) }, if (v == 0) "removed" else "renewed"),
    }
  }

  action Check = {
    nondet retry = Set(true, false).oneOf()
    s' = check(fresh(s), retry)
  }

  action MainHear = all {
    s.phase != "none",
    s.cmdState.get(s.waitCmd) == "done" or s.cmdState.get(s.waitCmd) == "failed",
    s' = if (s.cmdState.get(s.waitCmd) == "failed") finish(fresh(s), "failed", false)
         else if (s.phase == "key") { ...queueCmd(fresh(s), "share", s.payload), phase: "share" }
         else finish(fresh(s), "ok", true),
  }

  action MainTimeout = all {
    s.phase != "none",
    s' = finish(emit(fresh(s), "timeout"), "waiting", false),
  }

  // R takes the oldest pending command (takeCommands sorts by createdAt and
  // runs calls in order); the take's answer may be lost after it committed.
  action RTake = {
    val pending = CMDS.filter(c => s.cmdState.get(c) == "pending")
    val c = pending.fold(MAX_CMD + 1, (m, x) => imin(m, x))
    nondet heard = Set(true, false).oneOf()
    all {
      pending.size() > 0,
      s' = if (heard) apply(fresh(s), c)
           else emit({ ...fresh(s), cmdState: s.cmdState.set(c, "taken"), rRetry: s.rRetry.set(c, true) }, "lostTake"),
    }
  }

  // The next heartbeat asks again with the same attempt, and it's yes.
  action RRetry = {
    nondet c = CMDS.oneOf()
    all {
      s.rRetry.get(c),
      s.cmdState.get(c) == "taken",
      s' = apply(fresh(s), c),
    }
  }

  action RRestart = all {
    CMDS.exists(c => s.rRetry.get(c)),
    s' = emit({ ...fresh(s), rRetry: CKEYS.mapBy(c => false) }, "rRestart"),
  }

  action step = any { Tick, SetSwitch, WantChange, Check, MainHear, MainTimeout, RTake, RRetry, RRestart }

  // Settled with the main Mac's row saying its logins landed: R has them.
  val inv_SettledShareMatches =
    (quiescent(s) and s.row and s.rowOn and s.rowState == "ok" and s.digestSet and s.digest == s.want)
      implies s.rFolders == s.want

  // Switched off and settled (the row gone, as a landed off deletes it): R has none.
  val inv_OffClearsRunner = (quiescent(s) and not(s.row) and s.everOn) implies s.rFolders == EMPTY

  // R never holds a token version the main Mac no longer shares while the
  // main Mac thinks R is up to date.
  val inv_NoStaleTokenWhenSettled =
    (quiescent(s) and s.row and s.rowState == "ok" and s.digestSet and s.digest == (if (s.rowOn) s.want else EMPTY))
      implies EMAILS.forall(e => s.rFolders.get(e) == 0 or s.rFolders.get(e) == s.want.get(e))

  val witness_Landed = not(s.rowState == "ok" and nonEmpty(s.rFolders))
  val witness_TimedOut = not(s.evs.contains("timeout"))
  val witness_LostTake = not(CMDS.exists(c => s.rRetry.get(c)))
  val witness_SwitchedOff = not(quiescent(s) and not(s.row) and s.everOn)
  val witness_Renewed = not(EMAILS.exists(e => s.rFolders.get(e) == 2))
  val witness_StaleRefused = not(s.evs.contains("staleRefused"))
}

module share {
  import LoginShare(FIX_MONOTONIC = false).*
}

module shareFixed {
  import LoginShare(FIX_MONOTONIC = true).*
}
