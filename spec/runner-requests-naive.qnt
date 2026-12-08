// -*- mode: Bluespec; -*-
// Threadbear runner requests, one variant (spec/runner-requests.qnt has the
// model and its notes; spec/notes/commands-requests.md the findings).
// The "obvious" fix: lostClaims saved to disk and read by the next process
// at start. Double start: --init=initLostClaimNewProcess --step=stepTwoMains.
module requestsPersistNaive {
  import requestsCore(MAIN_CRASH = true, FIX_RECLAIM = true, FIX_HANDBACK = true, PERSIST = "naive").* from "./runner-requests"
}
