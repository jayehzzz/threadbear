// -*- mode: Bluespec; -*-
// Threadbear runner requests, one variant (spec/runner-requests.qnt has the
// model and its notes; spec/notes/commands-requests.md the findings).
// As implemented, but the main Mac runner never restarts, so what is left of
// inv_ClaimHasOwner comes from other paths (the failed hand back).
module requestsNoCrash {
  import requestsCore(MAIN_CRASH = false, FIX_RECLAIM = false, FIX_HANDBACK = false, PERSIST = "off").* from "./runner-requests"
}
