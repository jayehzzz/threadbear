// -*- mode: Bluespec; -*-
/*
 * Threadbear: runner requests (relay handover), as implemented (worktree
 * slot-59, 4 Dec 2026). Notes: spec/notes/commands-requests.md. Commands:
 * spec/commands.qnt.
 *
 * requestsCore: a `runnerRequests` row: the asking runner's card, the main
 * Mac's runner process(es) answering it, the confirmation and release
 * calls, Convex's request machine. (The confirmation and release are
 * commands too, abstracted to "queued, then answered by the runner with the
 * card", which is all decideRequest reads of them.) 1 tick = 30 s
 * (CONFIRMATION_MS = 2 ticks, the asking runner's 30 s confirm window =
 * 1 tick, closeAfterConfirmation = 2 ticks). The card's hour is an untimed
 * event (Mike may click at any point in it).
 *
 * Instances (--main), one per file so each compiles small:
 *   requests              this file: as implemented
 *   requestsNoCrash       runner-requests-nocrash.qnt: main Mac runner never
 *                         restarts (ClaimHasOwner failures from other paths)
 *   requestsOnlyReclaim   runner-requests-reclaim.qnt: no restarts, hand
 *                         backs keep their claim: isolates the reclaim refusal
 *   requestsPersistNaive  runner-requests-naive.qnt: "obvious" fix, lostClaims
 *                         saved to disk and read by the next process at start
 *   requestsFixed         runner-requests-fixed.qnt: candidate fix: reclaim
 *                         refusal, failed hand back and nothing-made keep (and
 *                         save) the claim; a saved claim is adopted only when
 *                         no other main Mac process is live
 * Steps: step (verification), stepSim (faults on 1 step in 5, for quint
 * run), and targeted subsets stepNoFaults, stepNoFaultsTimed, stepClaimPath,
 * stepTwoMains (with --init=initLostClaimNewProcess). No action-name
 * variable: use `quint run --mbt` to see actions.
 *
 * Bounds: 1 request, 2 main Mac runner processes, claim ids 1..3, clock 0..5.
 *
 * Action -> code (more in the notes):
 *   MainClickAllow, MainClickDeny  runner cross-runner.ts:279-370 (answer/answerNow up to confirmStart)
 *   MainConfirmResult  cross-runner.ts:371-381, relay.ts:1726-1790, 2295-2305
 *   MainClaim     cross-runner.ts:382-393; convex relay.ts:756-783, requestMachine.ts:47,55,68
 *   MainCreate    cross-runner.ts:394-415, main.ts:2099-2107, relay.ts:2243-2256
 *   MainAllow     cross-runner.ts:416-417; requestMachine.ts:56
 *   MainRespond   cross-runner.ts:420
 *   MainHandBack  cross-runner.ts:302-315; requestMachine.ts:57,77; relay.ts:782
 *   MainDeny, MainDenyRespond  cross-runner.ts:329-337; requestMachine.ts:48
 *   AApplyConfirm runner sync.ts:6318-6326, runner/approvals.ts:360-376
 *   AApplyRelease runner sync.ts:6318-6326 (release), approvals.ts:360-376
 *   AApplyRespondAllow, AApplyRespondDeny, PhoneDeny  runner/approvals.ts:79-93
 *   CardExpire    runner/approvals.ts:28-35,350 (timer, Mike writes, Stop)
 *   AskerClose    cross-runner.ts:233-235; convex relay.ts:788-806
 *   AskerRead     cross-runner.ts:236-243
 *   CloseTimerFires  convex relay.ts:803,809-823
 */

module requestsCore {
  const MAIN_CRASH: bool    // main Mac runner processes may die (restart, crash)
  const FIX_RECLAIM: bool   // a reclaim whose claim call is refused keeps its claim
  const FIX_HANDBACK: bool  // a hand back that didn't go through keeps its claim
  const PERSIST: str        // lostClaims on disk: "off" | "naive" | "fenced"

  pure val PROCS = Set("M1", "M2")
  pure val CLAIMS = Set(1, 2, 3)
  pure val MAX_CLAIM = 3
  pure val MAX_T = 5
  pure val CONF_TICKS = 2    // relay.ts:738 CONFIRMATION_MS = 60 s
  pure val ASKER_TICKS = 1   // sync.ts:6325 30 s on the asking runner
  pure val CLOSE_TICKS = 2   // relay.ts:803 runAfter(CONFIRMATION_MS)

  // A main Mac runner process: status notStarted|live|dead; lost = lostClaims
  // for this request (cross-runner.ts:170); pc = where its answer() is.
  type Main = { status: str, lost: int, pc: str, allow: bool, reclaim: bool, claim: int, afterHB: str }
  type Conf = { st: str, at: int }   // a requests.confirmStart command: none|queued|true|false, createdAt
  type Seen = { lostClaim: bool, reclaimed: bool, handedBack: bool, refusedReclaim: bool, failedHandBack: bool, allowNotRecorded: bool }

  // ---- Convex
  var rState: str            // pending|claimed|allowed|denied|closed
  var rClaim: int            // 0 = none
  var rCloseWhenHB: bool     // closeWhenHandedBack
  var closeTimer: int        // closeAfterConfirmation due tick, -1 = none
  var conf: int -> Conf
  var rel: int -> str        // release command for a claim: none|queued|applied
  var resp: { allow: bool, deny: bool }   // respond commands queued to the asking runner
  var clock: int
  // ---- asking runner (runner key): its card is in memory
  var card: str              // waiting|authorized|gone
  var cardClaims: Set[int]
  var aPc: str               // up|closing|reading|done
  var aResolved: str         // ""|declined|expired|authorized|started
  var told: str              // what create_thread told the agent: ""|started|declined|expired|closedNoStart|unknown
  // ---- main Mac runner processes (owner key)
  var mains: str -> Main
  var nextClaim: int
  var disk: Set[int]         // PERSIST only: the saved lost claims (one record per claim)
  // ---- ghosts
  var starts: int            // threads started for this request
  var lateCreate: bool       // a create command queued on another runner that may still run
  var uncertain: bool        // a create whose outcome its runner never learned (the claim is kept on purpose)
  var seen: Seen

  pure val M0: Main = { status: "notStarted", lost: 0, pc: "idle", allow: false, reclaim: false, claim: 0, afterHB: "idle" }
  pure val NOCONF: Conf = { st: "none", at: 0 }

  def confOf(c: int): Conf = if (CLAIMS.contains(c)) conf.get(c) else NOCONF

  action init = all {
    rState' = "pending", rClaim' = 0, rCloseWhenHB' = false, closeTimer' = -1,
    conf' = CLAIMS.mapBy(c => NOCONF), rel' = CLAIMS.mapBy(c => "none"),
    resp' = { allow: false, deny: false }, clock' = 0,
    card' = "waiting", cardClaims' = Set(), aPc' = "up", aResolved' = "", told' = "",
    mains' = Map("M1" -> M0.with("status", "live"), "M2" -> M0),
    nextClaim' = 0, disk' = Set(),
    starts' = 0, lateCreate' = false, uncertain' = false,
    seen' = { lostClaim: false, reclaimed: false, handedBack: false, refusedReclaim: false, failedHandBack: false, allowNotRecorded: false },
  }

  action keepRow = all { rState' = rState, rClaim' = rClaim, rCloseWhenHB' = rCloseWhenHB, closeTimer' = closeTimer }
  action keepCmds = all { conf' = conf, rel' = rel, resp' = resp }
  action keepAsker = all { card' = card, cardClaims' = cardClaims, aPc' = aPc, aResolved' = aResolved, told' = told }
  action keepMain = all { mains' = mains, nextClaim' = nextClaim, disk' = disk }
  action keepGhost = all { starts' = starts, lateCreate' = lateCreate, uncertain' = uncertain, seen' = seen }

  def reclaimOf(m: Main): bool = rState == "claimed" and m.lost != 0 and rClaim == m.lost
  // The saved claim follows this process's lostClaims for claim C (fix variants only).
  def diskAfter(C: int, lost: int): Set[int] = if (PERSIST == "off") disk else if (lost != 0) disk.union(Set(C)) else disk.exclude(Set(C))

  // ------------------------------------------------ main Mac: Start it / Don't

  // answerNow up to the confirmation (cross-runner.ts:295-300 read and reclaim,
  // 322 openCard: the mirrored thread row, which may still show a closed card,
  // skipped for a Start it that reclaims; 370 claim = ours ?? new; 371 confirmStart
  // queues a requests.confirmStart call, relay.ts:2295-2299).
  action MainClickAllow(p: str): bool = {
    val m = mains.get(p)
    val reclaim = reclaimOf(m)
    val fresh = m.lost == 0
    val claim = if (fresh) nextClaim + 1 else m.lost
    nondet mirrorOpen = Set(true, false).oneOf()
    all {
      m.status == "live", m.pc == "idle",
      rState == "pending" or reclaim,
      reclaim or card != "gone" or mirrorOpen,
      not(fresh) or nextClaim < MAX_CLAIM,
      conf' = conf.set(claim, { st: "queued", at: clock }), rel' = rel, resp' = resp,
      mains' = mains.set(p, m.with("pc", "confirmWait").with("allow", true).with("reclaim", reclaim).with("claim", claim)),
      nextClaim' = if (fresh) nextClaim + 1 else nextClaim, disk' = disk,
      keepRow, clock' = clock, keepAsker, keepGhost,
    }
  }

  // Don't (cross-runner.ts:322-337). A reclaim hands its claim back first;
  // a closed card (per the mirror) with a reclaim only hands back.
  action MainClickDeny(p: str): bool = {
    val m = mains.get(p)
    val reclaim = reclaimOf(m)
    nondet mirrorOpen = Set(true, false).oneOf()
    val open = card != "gone" or mirrorOpen
    all {
      m.status == "live", m.pc == "idle",
      rState == "pending" or reclaim,
      open or reclaim,
      mains' = mains.set(p, if (reclaim) m.with("pc", "handBack").with("claim", m.lost).with("afterHB", if (open) "deny" else "idle").with("allow", false).with("reclaim", true)
                            else m.with("pc", "deny").with("allow", false).with("reclaim", false)),
      nextClaim' = nextClaim, disk' = disk,
      keepRow, keepCmds, clock' = clock, keepAsker, keepGhost,
    }
  }

  // The confirmation's outcome (relay.ts:1752-1790, done: true, CALL_MS):
  // true -> claim; false -> badParams; anything else (timeout, subscription
  // error, its queueCommand answer lost) -> RpcError other. cross-runner.ts:371-381.
  action MainConfirmResult(p: str): bool = {
    val m = mains.get(p)
    val c = confOf(m.claim)
    nondet outcome = Set("result", "error").oneOf()
    nondet relQueued = Set(true, false).oneOf()   // releaseStart(...).catch(() => {})
    all {
      m.status == "live", m.pc == "confirmWait",
      // A result counts only within CALL_MS (30 s) of the call (relay.ts:1752-1767).
      outcome == "error" or (c.st != "queued" and clock - c.at <= 1),
      if (outcome == "result" and c.st == "true") all {
        mains' = mains.set(p, m.with("pc", "claim")), rel' = rel,
      } else if (outcome == "result") all {
        mains' = mains.set(p, if (m.reclaim) m.with("pc", "handBack").with("afterHB", "idle") else m.with("pc", "idle")), rel' = rel,
      } else all {
        mains' = mains.set(p, if (m.reclaim) m.with("pc", "handBack").with("afterHB", "idle") else m.with("pc", "idle")),
        rel' = if (not(m.reclaim) and relQueued) rel.set(m.claim, "queued") else rel,
      },
      conf' = conf, resp' = resp, nextClaim' = nextClaim, disk' = disk,
      keepRow, clock' = clock, keepAsker, keepGhost,
    }
  }

  // lostClaims.set, then relay:decideRequest claimed (cross-runner.ts:382-393;
  // relay.ts:761-769 fresh confirmation, 780-781 CLAIM: pending -> claimed, or
  // claimed with sameClaim -> yes and nothing changes, requestMachine.ts:47,55,68).
  action MainClaim(p: str): bool = {
    val m = mains.get(p)
    val C = m.claim
    val fresh = confOf(C).st == "true" and clock - confOf(C).at < CONF_TICKS
    val accepted = fresh and (rState == "pending" or (rState == "claimed" and rClaim == C))
    nondet out = Set("ok", "lost", "notSent").oneOf()
    nondet relQueued = Set(true, false).oneOf()
    val commits = accepted and out != "notSent" and rState == "pending"
    val keepIt = FIX_RECLAIM and m.reclaim and rState == "claimed" and rClaim == C
    // What lostClaims holds afterwards: answered yes -> deleted (393); refused
    // (badArgs/notFound/forbidden) -> deleted and released (387-390); a network
    // error -> kept (391).
    val lost2 = if (out == "ok" and accepted) 0 else if (out == "ok" and not(keepIt)) 0 else C
    all {
      m.status == "live", m.pc == "claim",
      rState' = if (commits) "claimed" else rState,
      rClaim' = if (commits) C else rClaim,
      rCloseWhenHB' = rCloseWhenHB, closeTimer' = closeTimer,
      mains' = mains.set(p, m.with("lost", lost2).with("pc", if (out == "ok" and accepted) "create" else "idle")),
      rel' = if (out == "ok" and not(accepted) and not(keepIt) and relQueued) rel.set(C, "queued") else rel,
      conf' = conf, resp' = resp, nextClaim' = nextClaim, disk' = diskAfter(C, lost2),
      clock' = clock, keepAsker,
      starts' = starts, lateCreate' = lateCreate, uncertain' = uncertain,
      seen' = seen.with("lostClaim", seen.lostClaim or (accepted and out == "lost"))
                  .with("reclaimed", seen.reclaimed or (m.reclaim and out == "ok" and accepted))
                  .with("refusedReclaim", seen.refusedReclaim or (m.reclaim and out == "ok" and not(accepted))),
    }
  }

  // Start it here (createHere, main.ts:2099-2103) or there (createThere ->
  // relay.create, a `create` command, relay.ts:2243-2256). nothingMade:
  // badParams here or notSent there -> hand back (cross-runner.ts:402,409-411);
  // unknown: any other failure keeps the claim; the thread may exist now,
  // later (a create command still queued there) or never (413).
  action MainCreate(p: str): bool = {
    val m = mains.get(p)
    nondet out = Set("made", "nothingMade", "unknown").oneOf()
    nondet fate = Set("now", "later", "never").oneOf()
    all {
      m.status == "live", m.pc == "create",
      starts' = if (out == "made" or (out == "unknown" and fate == "now")) starts + 1 else starts,
      lateCreate' = (lateCreate or (out == "unknown" and fate == "later")),
      uncertain' = (uncertain or out == "unknown"),
      seen' = seen,
      // FIX_HANDBACK: nothing was made, so the claim is safe to reuse again
      // and is kept (and saved) until its hand back commits.
      mains' = mains.set(p, if (out == "made") m.with("pc", "allow")
                            else if (out == "nothingMade") m.with("pc", "handBack").with("afterHB", "idle").with("lost", if (FIX_HANDBACK) m.claim else m.lost)
                            else m.with("pc", "idle")),
      nextClaim' = nextClaim,
      disk' = if (out == "nothingMade" and FIX_HANDBACK) diskAfter(m.claim, m.claim) else disk,
      keepRow, keepCmds, clock' = clock, keepAsker,
    }
  }

  // A create command queued on another runner, taken after the main Mac gave up on it.
  action LateCreate: bool = all {
    lateCreate,
    starts' = starts + 1, lateCreate' = false, uncertain' = uncertain, seen' = seen,
    keepRow, keepCmds, clock' = clock, keepAsker, keepMain,
  }

  // decideRequest allowed (cross-runner.ts:416-417; relay.ts:771-772 the claim
  // must still hold; ALLOW claimed -> allowed requestMachine.ts:56).
  action MainAllow(p: str): bool = {
    val m = mains.get(p)
    val accepted = rState == "claimed" and rClaim == m.claim
    nondet out = Set("ok", "lost", "notSent").oneOf()
    all {
      m.status == "live", m.pc == "allow",
      rState' = if (accepted and out != "notSent") "allowed" else rState,
      rClaim' = rClaim, rCloseWhenHB' = rCloseWhenHB, closeTimer' = closeTimer,
      mains' = mains.set(p, m.with("pc", if (out == "ok" and accepted) "respond" else "idle")),
      nextClaim' = nextClaim, disk' = disk,
      keepCmds, clock' = clock, keepAsker,
      starts' = starts, lateCreate' = lateCreate, uncertain' = uncertain,
      seen' = seen.with("allowNotRecorded", seen.allowNotRecorded or not(accepted) or out == "notSent"),
    }
  }

  // respondThere(allow).catch(() => {}) (cross-runner.ts:420): a respond command to the card.
  action MainRespond(p: str): bool = {
    val m = mains.get(p)
    nondet queued = Set(true, false).oneOf()
    all {
      m.status == "live", m.pc == "respond",
      resp' = if (queued) resp.with("allow", true) else resp,
      mains' = mains.set(p, m.with("pc", "idle")),
      conf' = conf, rel' = rel, nextClaim' = nextClaim, disk' = disk,
      keepRow, clock' = clock, keepAsker, keepGhost,
    }
  }

  // handBack (cross-runner.ts:302-315): decideRequest pending with the claim
  // (relay.ts:771-772, HAND_BACK requestMachine.ts:57,77, then CLOSE if
  // closeWhenHandedBack relay.ts:782), tried twice unless refused; then the
  // release; then the caller deletes lostClaims (325, 333, 347, 376).
  action MainHandBack(p: str): bool = {
    val m = mains.get(p)
    val C = m.claim
    val accepted = rState == "claimed" and rClaim == C
    nondet out = Set("went", "failed").oneOf()   // failed: both tries failed before Convex
    nondet relQueued = Set(true, false).oneOf()
    val commits = accepted and out == "went"
    val keepIt = FIX_HANDBACK and accepted and out == "failed"
    val lost2 = if (keepIt) C else 0
    all {
      m.status == "live", m.pc == "handBack",
      rState' = if (commits) (if (rCloseWhenHB) "closed" else "pending") else rState,
      rClaim' = if (commits) 0 else rClaim,
      rCloseWhenHB' = rCloseWhenHB, closeTimer' = closeTimer,
      rel' = if (relQueued) rel.set(C, "queued") else rel,
      conf' = conf, resp' = resp,
      mains' = mains.set(p, m.with("lost", lost2).with("pc", if (m.afterHB == "deny") "deny" else "idle")),
      nextClaim' = nextClaim, disk' = diskAfter(C, lost2),
      clock' = clock, keepAsker,
      starts' = starts, lateCreate' = lateCreate, uncertain' = uncertain,
      seen' = seen.with("handedBack", seen.handedBack or commits).with("failedHandBack", seen.failedHandBack or (accepted and out == "failed")),
    }
  }

  // decideRequest denied (cross-runner.ts:335; DENY only from pending, requestMachine.ts:48).
  action MainDeny(p: str): bool = {
    val m = mains.get(p)
    val accepted = rState == "pending"
    nondet out = Set("ok", "lost", "notSent").oneOf()
    all {
      m.status == "live", m.pc == "deny",
      rState' = if (accepted and out != "notSent") "denied" else rState,
      rClaim' = rClaim, rCloseWhenHB' = rCloseWhenHB, closeTimer' = closeTimer,
      mains' = mains.set(p, m.with("pc", if (out == "ok" and accepted) "denyRespond" else "idle")),
      nextClaim' = nextClaim, disk' = disk,
      keepCmds, clock' = clock, keepAsker, keepGhost,
    }
  }

  // respondThere(deny) (cross-runner.ts:336).
  action MainDenyRespond(p: str): bool = {
    val m = mains.get(p)
    nondet queued = Set(true, false).oneOf()
    all {
      m.status == "live", m.pc == "denyRespond",
      resp' = if (queued) resp.with("deny", true) else resp,
      mains' = mains.set(p, m.with("pc", "idle")),
      conf' = conf, rel' = rel, nextClaim' = nextClaim, disk' = disk,
      keepRow, clock' = clock, keepAsker, keepGhost,
    }
  }

  // The process ends (a restart, a crash): starting, lostClaims gone (in memory,
  // cross-runner.ts:167-170). One dying in create may or may not have made it.
  action MainCrash(p: str): bool = {
    val m = mains.get(p)
    nondet fate = Set("now", "later", "never").oneOf()
    all {
      MAIN_CRASH,
      m.status == "live",
      starts' = if (m.pc == "create" and fate == "now") starts + 1 else starts,
      lateCreate' = (lateCreate or (m.pc == "create" and fate == "later")),
      uncertain' = (uncertain or m.pc == "create"),
      seen' = seen,
      mains' = mains.set(p, M0.with("status", "dead")),
      nextClaim' = nextClaim, disk' = disk,
      keepRow, keepCmds, clock' = clock, keepAsker,
    }
  }

  // A new main Mac runner process (the restart's new release). With PERSIST
  // it reads the saved claims and keeps the one the row holds (runnerRequest
  // returns the claim, convex/relay.ts:718-728): "naive" always, "fenced"
  // only if no other main Mac process is live.
  action MainStart(p: str): bool = {
    val m = mains.get(p)
    val otherLive = PROCS.exists(q => q != p and mains.get(q).status == "live")
    val reads = PERSIST == "naive" or (PERSIST == "fenced" and not(otherLive))
    val loaded = if (reads and rClaim != 0 and disk.contains(rClaim)) rClaim else 0
    all {
      m.status == "notStarted",
      mains' = mains.set(p, M0.with("status", "live").with("lost", loaded)),
      nextClaim' = nextClaim, disk' = disk,
      keepRow, keepCmds, clock' = clock, keepAsker, keepGhost,
    }
  }

  // Fix variant "fenced": once no other main Mac process is live (the old
  // one has stopped answering, or died), a live one adopts the saved claim.
  action MainAdopt(p: str): bool = {
    val m = mains.get(p)
    all {
      PERSIST == "fenced",
      m.status == "live", m.pc == "idle", rClaim != 0, disk.contains(rClaim), m.lost != rClaim,
      not(PROCS.exists(q => q != p and mains.get(q).status == "live")),
      mains' = mains.set(p, m.with("lost", rClaim)),
      nextClaim' = nextClaim, disk' = disk,
      keepRow, keepCmds, clock' = clock, keepAsker, keepGhost,
    }
  }

  // ------------------------------------------------ the asking runner

  // requests.confirmStart (sync.ts:6318-6326: refused at 30 s; approvals.ts:360-376:
  // an open card that hasn't expired adds the claim and says yes).
  action AApplyConfirm: bool = {
    nondet C = CLAIMS.oneOf()
    val ok = card != "gone" and clock - confOf(C).at < ASKER_TICKS
    all {
      confOf(C).st == "queued",
      conf' = conf.set(C, conf.get(C).with("st", if (ok) "true" else "false")),
      card' = if (ok) "authorized" else card,
      cardClaims' = if (ok) cardClaims.union(Set(C)) else cardClaims,
      aPc' = aPc, aResolved' = aResolved, told' = told,
      rel' = rel, resp' = resp, keepRow, clock' = clock, keepMain, keepGhost,
    }
  }

  // The release (same call, release: true): that claim only (approvals.ts:365-373).
  // A thread's commands run in order there (sync.ts:5991-6002): after its confirm.
  action AApplyRelease: bool = {
    nondet C = CLAIMS.oneOf()
    val open = card != "gone"
    val left = cardClaims.exclude(Set(C))
    all {
      rel.get(C) == "queued", confOf(C).st != "queued",
      rel' = rel.set(C, "applied"),
      cardClaims' = if (open) left else cardClaims,
      card' = if (open) (if (left.size() == 0) "waiting" else "authorized") else card,
      aPc' = aPc, aResolved' = aResolved, told' = told,
      conf' = conf, resp' = resp, keepRow, clock' = clock, keepMain, keepGhost,
    }
  }

  // respondApproval on a request card (approvals.ts:79-93): deny on a waiting
  // card declines; otherwise check() reads the row (cross-runner.ts:225-231):
  // allowed -> started; denied/closed -> declined; claimed/pending -> refused.
  action answerCard(isDeny: bool): bool =
    if (card == "gone") keepAsker
    else if (isDeny and card == "waiting") all { card' = "gone", cardClaims' = Set(), aPc' = "closing", aResolved' = "declined", told' = told }
    else if (rState == "allowed") all { card' = "gone", cardClaims' = Set(), aPc' = "done", aResolved' = "started", told' = "started" }
    else if (rState == "denied" or rState == "closed") all { card' = "gone", cardClaims' = Set(), aPc' = "closing", aResolved' = "declined", told' = told }
    else keepAsker

  action AApplyRespondAllow: bool = all {
    resp.allow,
    resp' = resp.with("allow", false), answerCard(false),
    conf' = conf, rel' = rel, keepRow, clock' = clock, keepMain, keepGhost,
  }

  action AApplyRespondDeny: bool = all {
    resp.deny,
    resp' = resp.with("deny", false), answerCard(true),
    conf' = conf, rel' = rel, keepRow, clock' = clock, keepMain, keepGhost,
  }

  // Deny from anywhere else (the phone, the asking runner's own app).
  action PhoneDeny: bool = all {
    card != "gone",
    answerCard(true),
    keepCmds, keepRow, clock' = clock, keepMain, keepGhost,
  }

  // The card's hour, Mike writing in that thread, or Stop (approvals.ts:28-35, 350).
  action CardExpire: bool = all {
    card != "gone",
    aResolved' = if (card == "authorized") "authorized" else "expired",
    card' = "gone", cardClaims' = Set(), aPc' = "closing", told' = told,
    keepCmds, keepRow, clock' = clock, keepMain, keepGhost,
  }

  // closeRequest(id, authorized ? true : undefined).catch(() => {}) (cross-runner.ts:235;
  // relay.ts:800 close a pending one, or 801-803 mark it and close it in 60 s).
  action AskerClose: bool = {
    nondet delivered = Set(true, false).oneOf()
    val after = aResolved == "authorized"
    val mark = delivered and after and not(rCloseWhenHB) and (rState == "pending" or rState == "claimed")
    all {
      aPc == "closing",
      rState' = if (delivered and not(after) and rState == "pending") "closed" else rState,
      rClaim' = rClaim,
      rCloseWhenHB' = (rCloseWhenHB or mark),
      closeTimer' = if (mark) clock + CLOSE_TICKS else closeTimer,
      aPc' = if (after) "reading" else "done",
      told' = if (after) told else aResolved,
      card' = card, cardClaims' = cardClaims, aResolved' = aResolved,
      keepCmds, clock' = clock, keepMain, keepGhost,
    }
  }

  // An authorized card read again (cross-runner.ts:236-243).
  action AskerRead: bool = {
    nondet readOk = Set(true, false).oneOf()
    all {
      aPc == "reading",
      told' = if (not(readOk)) "unknown" else if (rState == "allowed") "started"
              else if (rState == "closed" or rState == "denied") "closedNoStart" else "unknown",
      aPc' = "done",
      card' = card, cardClaims' = cardClaims, aResolved' = aResolved,
      keepCmds, keepRow, clock' = clock, keepMain, keepGhost,
    }
  }

  // The asking runner's process dies: the card (in memory) goes, nothing is closed.
  action ACrash: bool = all {
    aPc != "done",
    card' = "gone", cardClaims' = Set(), aPc' = "done", aResolved' = aResolved, told' = told,
    keepCmds, keepRow, clock' = clock, keepMain, keepGhost,
  }

  // closeAfterConfirmation (relay.ts:809-823): closes a still-pending request.
  action CloseTimerFires: bool = all {
    closeTimer >= 0, clock >= closeTimer,
    rState' = if (rState == "pending") "closed" else rState,
    closeTimer' = -1,
    rClaim' = rClaim, rCloseWhenHB' = rCloseWhenHB,
    keepCmds, clock' = clock, keepAsker, keepMain, keepGhost,
  }

  // Only while a time check is pending (a queued or answered confirmation, the
  // close timer): every comparison is a difference of ticks, so ticks with none
  // pending change nothing but use up MAX_T.
  action Tick: bool = all {
    clock < MAX_T,
    or {
      closeTimer >= 0,
      CLAIMS.exists(c => conf.get(c).st == "queued"),
      PROCS.exists(p => mains.get(p).status == "live" and Set("confirmWait", "claim").contains(mains.get(p).pc)),
    },
    clock' = clock + 1,
    keepRow, keepCmds, keepAsker, keepMain, keepGhost,
  }

  // A subset of step (no clock, crashes, denials, expiry or unknown creates
  // left to chance), for reaching deep witnesses in a short simulation
  // (--step=stepNoFaults): each of its runs is a run of step.
  action stepNoFaults = {
    nondet p = PROCS.oneOf()
    any {
      MainClickAllow(p), MainConfirmResult(p), MainClaim(p), MainCreate(p), MainAllow(p), MainRespond(p),
      MainHandBack(p), MainStart(p), AApplyConfirm, AApplyRelease, AApplyRespondAllow, AskerClose, AskerRead,
    }
  }

  // The same with the clock (for the stale confirmation of a reclaim).
  action stepNoFaultsTimed = any { stepNoFaults, Tick }
  // One process clicking Start it, with the clock: the claim path alone.
  action stepClaimPath = any { MainClickAllow("M1"), MainConfirmResult("M1"), MainClaim("M1"), AApplyConfirm, Tick }
  // The state right after witness_LostClaim's trace (M1: Start it, confirmed,
  // claim committed with its answer lost) and a second main Mac process
  // starting (a restart's new release while the old one drains). Reachable
  // in every variant; used as --init with stepTwoMains, as random runs from
  // init seldom line up the 15 steps of the double start.
  action initLostClaimNewProcess = all {
    rState' = "claimed", rClaim' = 1, rCloseWhenHB' = false, closeTimer' = -1,
    conf' = CLAIMS.mapBy(c => if (c == 1) { st: "true", at: 0 } else NOCONF),
    rel' = CLAIMS.mapBy(c => "none"),
    resp' = { allow: false, deny: false }, clock' = 0,
    card' = "authorized", cardClaims' = Set(1), aPc' = "up", aResolved' = "", told' = "",
    mains' = Map("M1" -> M0.with("status", "live").with("lost", 1).with("claim", 1).with("allow", true),
                 "M2" -> M0.with("status", "live").with("lost", if (PERSIST == "naive") 1 else 0)),
    nextClaim' = 1, disk' = if (PERSIST == "off") Set() else Set(1),
    starts' = 0, lateCreate' = false, uncertain' = false,
    seen' = { lostClaim: true, reclaimed: false, handedBack: false, refusedReclaim: false, failedHandBack: false, allowNotRecorded: false },
  }
  // Two main Mac processes both clicking Start it (the persistence variants' double start).
  action stepTwoMains = {
    nondet p = PROCS.oneOf()
    any { MainClickAllow(p), MainConfirmResult(p), MainClaim(p), MainCreate(p), MainStart(p), AApplyConfirm }
  }

  // Crashes, the card's hour and the phone's deny are offered on 1 step in
  // `damp`: step (damp 1) for verification; stepSim (damp 5) for random runs.
  action stepWith(damp: int): bool = {
    nondet p = PROCS.oneOf()
    nondet roll = 0.to(damp - 1).oneOf()
    any {
      MainClickAllow(p), MainClickDeny(p), MainConfirmResult(p), MainClaim(p), MainCreate(p),
      MainAllow(p), MainRespond(p), MainHandBack(p), MainDeny(p), MainDenyRespond(p),
      MainStart(p), MainAdopt(p), LateCreate,
      AApplyConfirm, AApplyRelease, AApplyRespondAllow, AApplyRespondDeny,
      AskerClose, AskerRead, CloseTimerFires, Tick,
      all { roll == 0, any { MainCrash(p), ACrash, CardExpire, PhoneDeny } },
    }
  }

  action step = stepWith(1)
  action stepSim = stepWith(5)

  // ------------------------------------------------ properties

  // A live process can still settle the claim the row holds (its lostClaims,
  // or an answer in progress under it).
  def holds(p: str): bool = {
    val m = mains.get(p)
    m.status == "live" and rClaim != 0
      and (m.lost == rClaim or (Set("claim", "create", "allow", "respond", "handBack").contains(m.pc) and m.claim == rClaim))
  }
  // (Fix variants: a saved claim counts, as the next process adopts it.)
  def ownedStrict: bool = rState != "claimed" or starts >= 1 or lateCreate or PROCS.exists(p => holds(p))
    or (PERSIST != "off" and disk.contains(rClaim))
  // Less the documented case: a create whose outcome is unknown keeps its
  // claim on purpose (cross-runner.ts:398-414, docs/protocol/runners.md:478-481).
  def owned: bool = ownedStrict or uncertain

  // One thread per request, whatever retries, clicks and restarts do.
  val inv_AtMostOneStart = starts <= 1
  // Allowed means a thread was started.
  val inv_AllowedHasThread = rState == "allowed" implies starts >= 1
  // Denied or closed means none was, or will be (a deny racing an allow).
  val inv_EndedNoThread = (rState == "denied" or rState == "closed") implies (starts == 0 and not(lateCreate))
  // What the asking agent is told is true.
  val inv_ToldTruth = (told == "started" implies starts >= 1)
    and (Set("declined", "expired", "closedNoStart").contains(told) implies (starts == 0 and not(lateCreate)))
  // A claimed request has someone who can still finish or hand back its claim
  // (else it reads "being started" with nothing starting; docs/lifecycles.md:15).
  val inv_ClaimHasOwner = owned
  val inv_ClaimHasOwnerStrict = ownedStrict
  // A started thread ends up recorded as allowed (so the asking agent learns
  // where), unless its create's outcome was never known (documented).
  val inv_StartedIsRecorded = (starts >= 1 and not(uncertain)) implies (rState == "allowed" or PROCS.exists(p => mains.get(p).status == "live" and mains.get(p).pc == "allow"))

  // Reachability checks.
  val witness_Started = not(told == "started")
  val witness_Reclaimed = not(seen.reclaimed and told == "started")
  val witness_Denied = not(rState == "denied" and told == "declined")
  val witness_ClosedAfterConfirmation = not(rState == "closed" and rCloseWhenHB)
  val witness_LostClaim = not(seen.lostClaim)
  // docs/lifecycles.md:15's end state: the agent told the result is unknown,
  // nothing started, the request still claimed and nobody holding its claim.
  val witness_DocumentedStuck = not(told == "unknown" and starts == 0 and not(lateCreate) and rState == "claimed" and not(owned))
}

// As implemented (--main=requests).
module requests {
  import requestsCore(MAIN_CRASH = true, FIX_RECLAIM = false, FIX_HANDBACK = false, PERSIST = "off").*
}
