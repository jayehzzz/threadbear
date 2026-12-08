// -*- mode: Bluespec; -*-
// Threadbear runner requests, one variant (spec/runner-requests.qnt has the
// model and its notes; spec/notes/commands-requests.md the findings).
// No restarts and hand backs that keep their claim: what is left of
// inv_ClaimHasOwner is the reclaim refused as stale (--step=stepClaimPath).
module requestsOnlyReclaim {
  import requestsCore(MAIN_CRASH = false, FIX_RECLAIM = false, FIX_HANDBACK = true, PERSIST = "off").* from "./runner-requests"
}
