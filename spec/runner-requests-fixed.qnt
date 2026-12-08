// -*- mode: Bluespec; -*-
// Threadbear runner requests, one variant (spec/runner-requests.qnt has the
// model and its notes; spec/notes/commands-requests.md the findings).
// Candidate fix: reclaim refusal, failed hand back and nothing-made keep (and
// save) the claim; a saved claim is adopted only when no other main Mac
// process is live.
// Check it with --step=stepInOrder (stepInOrderSim for quint run): see
// MainClickAllowInOrder for why the core's step isn't enough here.
module requestsFixed {
  import requestsCore(MAIN_CRASH = true, FIX_RECLAIM = true, FIX_HANDBACK = true, PERSIST = "fenced").* from "./runner-requests"

  // The asking runner runs a thread's commands in the order they were queued
  // (convex/sync.ts pendingCommands sorts by createdAt; runner sync.ts
  // takeCommands, inOrder), and the main Mac awaits each release before its
  // answer returns (cross-runner.ts:313, 378), so a release is applied before
  // any later Start it's confirmation of the same claim. requestsCore keeps
  // one confirmation and one release per claim, so it can't tell which came
  // first: a claim used again while its release is still queued (here a
  // failed hand back keeps it) let the old release land after the new yes and
  // undo it (TLC, 4 Dec 2026, ToldTruth at depth 15). Here a Start it that
  // reuses a claim waits for that release to apply: the asking runner sees
  // the same order.
  action MainClickAllowInOrder(p: str): bool = all {
    not(CLAIMS.exists(c => c == mains.get(p).lost and rel.get(c) == "queued")),
    MainClickAllow(p),
  }

  // requestsCore's stepWith, with Start it in order.
  action stepInOrderWith(damp: int): bool = {
    nondet p = PROCS.oneOf()
    nondet roll = 0.to(damp - 1).oneOf()
    any {
      MainClickAllowInOrder(p), MainClickDeny(p), MainConfirmResult(p), MainClaim(p), MainCreate(p),
      MainAllow(p), MainRespond(p), MainHandBack(p), MainDeny(p), MainDenyRespond(p),
      MainStart(p), MainAdopt(p), LateCreate,
      AApplyConfirm, AApplyRelease, AApplyRespondAllow, AApplyRespondDeny,
      AskerClose, AskerRead, CloseTimerFires, Tick,
      all { roll == 0, any { MainCrash(p), ACrash, CardExpire, PhoneDeny } },
    }
  }

  action stepInOrder = stepInOrderWith(1)
  action stepInOrderSim = stepInOrderWith(5)

  // TLC's trace after its 6th step: Start it, confirmed, claimed; nothing
  // made; the hand back failed, so claim 1 is kept and saved, but its release
  // went. Then (--step=stepAfterFailedHandBack) Start it again reclaims it,
  // the card says yes, a thread starts, the old release takes claim 1 off
  // the card, which expires as unanswered: told "expired" with a thread
  // running. stepAfterFailedHandBackInOrder runs the same from here in order.
  action initFailedHandBack = all {
    rState' = "claimed", rClaim' = 1, rCloseWhenHB' = false, closeTimer' = -1,
    conf' = CLAIMS.mapBy(c => if (c == 1) { st: "true", at: 0 } else NOCONF),
    rel' = CLAIMS.mapBy(c => if (c == 1) "queued" else "none"),
    resp' = { allow: false, deny: false }, clock' = 0,
    card' = "authorized", cardClaims' = Set(1), aPc' = "up", aResolved' = "", told' = "",
    mains' = Map("M1" -> M0.with("status", "live").with("lost", 1).with("claim", 1).with("allow", true), "M2" -> M0),
    nextClaim' = 1, disk' = Set(1),
    starts' = 0, lateCreate' = false, uncertain' = false,
    seen' = { lostClaim: false, reclaimed: false, handedBack: false, refusedReclaim: false, failedHandBack: true, allowNotRecorded: false },
  }
  action stepAfterFailedHandBackWith(inOrder: bool): bool = any {
    all { not(inOrder), MainClickAllow("M1") }, all { inOrder, MainClickAllowInOrder("M1") },
    MainConfirmResult("M1"), MainClaim("M1"), MainCreate("M1"), MainAllow("M1"), MainRespond("M1"),
    AApplyConfirm, AApplyRelease, AApplyRespondAllow, CardExpire, AskerClose, AskerRead,
  }
  action stepAfterFailedHandBack = stepAfterFailedHandBackWith(false)
  action stepAfterFailedHandBackInOrder = stepAfterFailedHandBackWith(true)
}
