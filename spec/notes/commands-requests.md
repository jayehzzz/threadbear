# Cross-runner commands and runner requests: protocol notes for the Quint model

Model (Quint 0.35), split so each main compiles to a small IR (Apalache refuses
JSON over 20 MB; every main here is 1.2-6.1 MB):

| File | `--main` | IR |
|---|---|---|
| `spec/commands.qnt` | `commands` | 1.2 MB |
| `spec/runner-requests.qnt` | `requests` (as implemented; holds `requestsCore`) | 4.0 MB |
| `spec/runner-requests-nocrash.qnt` | `requestsNoCrash` | 6.1 MB |
| `spec/runner-requests-reclaim.qnt` | `requestsOnlyReclaim` | 6.1 MB |
| `spec/runner-requests-naive.qnt` | `requestsPersistNaive` | 6.1 MB |
| `spec/runner-requests-fixed.qnt` | `requestsFixed` | 6.1 MB |

Each main has `step` (verification) and `stepSim` (faults on 1 step in 5, for
`quint run --step=stepSim`; same reachable states). No action-name variable:
`quint run --mbt` shows each step's action and picks.

Code read at worktree slot-59, 4 Dec 2026.
All paths are repo-relative; `convex/` is the backend, `runner/src/` the runner.

## (a) Commands

### State and where it lives

| State | Where | Survives a runner restart |
|---|---|---|
| `commands` row: `state` pending/taken/done/failed (+ `lapsed`, read as failed), `attempt`, `runnerId`, `threadId`, `createdAt` | Convex (`convex/commandMachine.ts`, `convex/commandStates.ts:26-28`) | yes |
| `threads.runnerId` (who owns the thread now) | Convex | yes |
| `CommandIntake` per-command phase: taking, retryTake, running, deferredFinish, finishing, retryFinish (`runner/src/command-intake.ts:24-30, 52-58`) | runner memory | **no** |
| Per-thread order chain `inOrder` (`runner/src/sync.ts:5991-6002`) | runner memory, per process | no |
| `backendHeard` (a heartbeat has answered) | runner memory | no |

### Transitions (code -> model action)

| Step | Code | Model |
|---|---|---|
| Queue: phone `queue` (owner = `t.runnerId` at queue time), main Mac `relay:queueCommand`, machine `queued` | `convex/phone.ts:942, 1676-1686`; `convex/relay.ts:415-451`; `convex/machines.ts:54-60` | `PhoneQueue` |
| Phone takes it back while pending | `convex/phone.ts:972-985`; `commandMachine.ts:59` | `PhoneCancel` |
| 14-day expiry of a pending one | `commandMachine.ts:56, 61-62`; `convex/sync.ts:4208-4212` | `Expire` |
| Runner hears pending commands (subscription, pending only) | `convex/sync.ts:3550-3567`; `runner/src/sync.ts:5866-5907`; `command-intake.ts:76-86` (`enter`, only from absent or retryTake) | `Push` |
| Take: before a heartbeat answered, or with an earlier retryTake for the thread, defer (`command-intake.ts:93-114`); else `takeCommand` with a random attempt (`:125-132`) | `runner/src/sync.ts:5910-5952` | `TakeAndRun` |
| Convex take: pending -> taken(attempt); taken with the same attempt -> yes (lost answer); thread now another runner's -> `THREAD_ELSEWHERE` (failed) | `convex/sync.ts:3577-3621` (3597-3600 same attempt, 3601 not pending -> false, 3606-3616 elsewhere, 3619 TAKE); `commandMachine.ts:87` `sameAttempt` | `TakeAndRun` (Convex part atomic) |
| Take answer lost or not sent -> retryTake, retried on the next heartbeat; refused for good -> dropped | `command-intake.ts:135-147`; `runner/src/sync.ts:5394-5404, 6026-6035`; `command-intake.ts:265-282` | `TakeAndRun` out lost/notSent; `Heartbeat` |
| Apply (send/create/...) then finish | `runner/src/sync.ts:5954-5986` (`runTaken`) | `Apply` |
| Finish: taken or lapsed -> done/failed; retried with backoff up to FINISH_TRIES (60), then dropped | `convex/sync.ts:3627-3688` (3647 only from taken/lapsed, 3675); `command-intake.ts:174-238` | `FinishCall` (MAX_TRIES = 1) |
| 3-hour lease: taken -> lapsed (reads failed: "Its runner never said how it went"); 15-minute sweep | `commandMachine.ts:20-21, 67, 71-77, 102-106`; `convex/sync.ts:3702-3722`; `convex/crons.ts:12` | `Lapse` (untimed) |
| Thread moves: `threads.runnerId` := T at `moveClaim` | `convex/moves.ts:429-441, 457` | `MoveThread` |
| Runner update: new process subscribes at once (`sync.start`), old drains later (`void sync.stop()`) | `runner/src/main.ts:2441, 2716`; `runner/src/sync.ts:2256-2305, 2311-2317` | `ProcStart`, `ProcStop` |
| Crash: all intake state gone | process exit | `ProcCrash` |

### Faults modelled
Lost answers on every mutation (committed, reply lost) vs not sent; a process
stopping or crashing at any await; two processes of the same runner live at
once (update handover); a stale subscription push (a command listed after it
left pending); the lease, expiry and moves firing at any moment (untimed,
which over-approximates the 3 h / 14 d timers).

### Invariants and results (`commands --step=stepSim`, 1000-2000 samples x 30 steps)

| Invariant | Meaning | Result |
|---|---|---|
| `inv_AtMostOnceApplied` | no command applied twice | holds |
| `inv_DoneMeansApplied` | done -> applied | holds |
| `inv_FailedMeansNotApplied` | failed (not lapsed) -> not applied | holds |
| `inv_LapsedMeansNotApplied` | lapsed (shown failed) -> not applied | **violated**: documented tradeoff |
| `inv_NoFailedThenDone` | a command shown failed never later shows done | **violated**: documented tradeoff |
| `inv_TakenIsWorked` | a taken command is held by a process that can still finish it | **violated**: real, accepted via lease |
| `inv_AppliedByOwner` | only the thread's current owner applies it | **violated**: suspected cross-area bug |
| `inv_InOrder` | two commands for one thread apply in queue order | **violated**: real, low |

All 8 witnesses (Done, BothDone, TakeLost, RetriedTakeWon, FinishDropped,
Elsewhere, LapsedThenSettled, TwoProcs) are reached.

### Accepted tradeoffs (cited)
- Lapsed then applied/done: a runner asleep past 3 h still applies and its late
  finish settles the row (`commandMachine.ts:71, 75-77`: "its runner's late
  answer still settles it"; `docs/lifecycles.md:13`). The phone shows "failed"
  and later "done"; a message can arrive after Mike was told it failed.

### Suspected races (step sequences)

1. **Taken by the old process, lost in an update** (`inv_TakenIsWorked`). Queue c ->
   P1 hears it, heartbeat -> P1 `takeCommand` commits but its answer is lost
   (`command-intake.ts:135-147` -> retryTake) -> the update starts P2 and drains
   P1 (`main.ts:2441, 2716`) before P1's next heartbeat retries -> P2's
   subscription lists pending only (`convex/sync.ts:3550-3567`), so it never sees
   c -> the row sits taken. The phone shows c dimmed "on its way" with no Cancel
   that works (`phone.ts:950-967` lists taken; cancel needs pending) for 3 h, then
   "failed: its runner never said how it went"; never applied. A later command
   for the thread is applied meanwhile (order lost). Same on a crash.
   Classification: real, accepted by design through the lease; low (needs a lost
   take answer within ~60 s before an update). Fix idea: a stopping process
   hands its retryTake attempts to its successor only once it can no longer act
   on them (naively persisting the attempt would double-apply, the same fencing
   question as requests).
2. **Applied by the runner the thread just left** (`inv_AppliedByOwner`). S takes
   c (`takeCommand` only checks `threads.runnerId`, `convex/sync.ts:3606-3616`)
   after it packed the thread (`runner/src/moves.ts:596-619`) and before
   `moveClaim` switches the owner (`convex/moves.ts:429-441`). The send lands in
   S's frozen queue (`runner/src/runner.ts:2852`) after the bundle was made, the
   command finishes done, and at `done` S puts its copy away
   (`runner/src/runner/moves.ts:928-940`). The phone says delivered; T never
   gets it; it sits in `~/moved` for a week. `docs/protocol/moves.md:167-170`
   says queued messages "move with it", which holds only up to the pack.
   Classification: suspected real; medium if confirmed. The commands model only
   shows the ordering is allowed; a moves model (or a test sending during
   unpacking) should confirm.
3. **Order across an update** (`inv_InOrder`). P1 and P2 are both live during the
   handover; c1 is with P1 (slow photo download, or a lost take answer in
   retryTake), P2 takes and applies c2 first. The 13 Nov per-thread ordering
   (`hasEarlierRetryTake`, `inOrder`) is per process. Low.

### Not modelled, found by reading
- `relay:queueCommand` has no idempotency key (`convex/relay.ts:415-451`) and its
  runner caller turns a lost answer into "Couldn't reach X through Convex"
  (`runner/src/relay.ts:1745-1748`), an `other` error, not `notSent`. An agent
  that retries `send_message` after that error delivers the message twice. The
  request flow is safe here (a non-notSent create keeps the claim).
- A `takeCommand` refusal for good drops the command from intake while the row
  may still be pending; it waits for the next push.

## (b) Runner requests

### State and where it lives

| State | Where | Survives |
|---|---|---|
| `runnerRequests` row: `state` pending/claimed/allowed/denied/closed, `claim`, `result`, `closeWhenHandedBack` | Convex (`convex/requestMachine.ts`, `convex/schema.ts:1033-1063`); no timers on any state | yes; a claimed row is only pruned once 7 days old when that runner files another (`convex/relay.ts:634, 696-706`) |
| `requests.confirmStart` / release commands | Convex `commands` rows | yes |
| Asking runner's card (`waiting`/`authorized`, set of confirmed claims) | asking runner memory (`runner/src/runner/approvals.ts:342-376`) | no |
| `lostClaims` (claim whose `claimed` answer is unknown), `starting` (one answer per request) | main Mac runner memory (`runner/src/cross-runner.ts:167-170, 285-286`) | **no** |

### Transitions

| Step | Code | Model |
|---|---|---|
| Agent asks: `fileRequest` (pending), card for an hour | `runner/src/cross-runner.ts:211-232`; `convex/relay.ts:673-716` | `init` |
| Mike clicks Start it / Don't on the main Mac; `starting` guard | `cross-runner.ts:279-291` | `MainClickAllow`, `MainClickDeny` |
| Read row; reclaim iff claimed and `lostClaims` = row.claim | `cross-runner.ts:295-299` | `reclaimOf` |
| Don't with a reclaim hands back first; deny only from pending | `cross-runner.ts:322-337`; `requestMachine.ts:48` | `MainClickDeny`, `MainHandBack`, `MainDeny`, `MainDenyRespond` |
| Confirmation: `requests.confirmStart` command to the asking runner, answer within 30 s there, 30 s CALL_MS here | `cross-runner.ts:371-381`; `runner/src/relay.ts:1726-1790, 2295-2305`; `runner/src/sync.ts:6318-6326`; `approvals.ts:360-376` | `MainConfirmResult`, `AApplyConfirm` |
| Claim: `lostClaims.set`, `decideRequest claimed` with a confirmation < 60 s old naming this claim; pending -> claimed, or claimed with the same claim -> yes | `cross-runner.ts:382-393`; `convex/relay.ts:738, 756-783` (761-769 confirmation, 771-773 claim, 780-781); `requestMachine.ts:47, 55, 68` | `MainClaim` |
| Refused for good -> `lostClaims.delete` + release; network error -> kept; yes -> deleted | `cross-runner.ts:387-393`; `runner/src/sync.ts:1044-1048` | `MainClaim` |
| Create here or there; badParams/notSent -> hand back; anything else keeps the claim | `cross-runner.ts:394-415`; `main.ts:2099-2107`; `runner/src/relay.ts:2243-2256` | `MainCreate`, `LateCreate` |
| Allow: claimed with this claim -> allowed; then respond to the card (errors ignored) | `cross-runner.ts:416-420`; `requestMachine.ts:56` | `MainAllow`, `MainRespond` |
| Hand back: `decideRequest pending` with the claim, tried twice unless refused, then release; caller deletes `lostClaims` | `cross-runner.ts:302-315, 325, 333, 347, 376`; `requestMachine.ts:57, 77`; `relay.ts:782` (closes if `closeWhenHandedBack`) | `MainHandBack` |
| Card answered (respond command, phone, its own app): deny on a waiting card declines; otherwise `check()` reads the row | `approvals.ts:79-93`; `cross-runner.ts:225-231` | `AApplyRespondAllow/Deny`, `PhoneDeny` |
| Card's hour, Mike writing, Stop; an authorized card resolves as allow "Start was approved. The result is still pending." | `approvals.ts:28-35, 350, 436-439` | `CardExpire` |
| Asking side closes: `closeRequest` (pending -> closed), or after an authorization marks `closeWhenHandedBack` and closes a still-pending row 60 s later; then reads the row | `cross-runner.ts:233-243`; `convex/relay.ts:788-823` | `AskerClose`, `CloseTimerFires`, `AskerRead` |
| Main Mac process restarts/crashes (memory gone); asking process dies (card gone) | | `MainCrash`, `MainStart`, `ACrash` |

Timers: 1 tick = 30 s. CONFIRMATION_MS 60 s (`relay.ts:738`) = 2 ticks; the
asking runner's 30 s confirm window (`sync.ts:6325`) = 1 tick; close after
confirmation 60 s (`relay.ts:803`) = 2 ticks; the card's hour is untimed.

### Invariants and results (`requests --step=stepSim`, 1000-2000 x 30; targeted runs noted)

| Invariant | Result |
|---|---|
| `inv_AtMostOneStart` (one thread per request) | holds (incl. deny racing allow, double clicks, restarts) |
| `inv_AllowedHasThread` | holds |
| `inv_EndedNoThread` (denied/closed -> none started or still coming) | holds |
| `inv_ToldTruth` (what the asking agent is told is true) | holds |
| `inv_ClaimHasOwner` (claimed -> someone can still finish or hand back that claim; unknown creates excused) | **violated** (3 paths below) |
| `inv_ClaimHasOwnerStrict` | violated (also by the documented unknown create) |
| `inv_StartedIsRecorded` | **violated** (allow not recorded) |

All 7 witnesses reached (`witness_Started`, `witness_Reclaimed` with
`--step=stepNoFaults`; Denied, ClosedAfterConfirmation, LostClaim,
DocumentedStuck with the default step).

### Accepted tradeoffs (cited)
- An unknown create keeps the claim forever on purpose: the thread may exist
  (`cross-runner.ts:398-414`; `docs/protocol/runners.md:478-481`).
- Lost claim + restart (`docs/lifecycles.md:15`). Confirmed as
  `witness_DocumentedStuck`; but the doc's "stays claimed until the asking card
  expires (an hour)" is not what happens: nothing in Convex ends a claimed row
  (no timer in `requestMachine.ts`; `closeAfterConfirmation` closes pending only,
  `relay.ts:819-823`). What Mike sees: on the main Mac, Start it and Don't both
  say "That request is being started." (`cross-runner.ts:300`). On the asking
  side the card is authorized, so it stays until its hour (or Mike writes),
  then resolves as allowed with "Start was approved. The result is still
  pending." (`approvals.ts:436-439`), and the agent is told "Start was approved,
  but the result is still unknown. Check the other runner before asking again."
  (`cross-runner.ts:242`) though nothing started. The row stays claimed with
  `closeWhenHandedBack` set until pruned after 7 days.

### Suspected races (step sequences)

1. **Failed hand back orphans the claim, no restart needed** (`requestsNoCrash`).
   Claim yes -> create here refused badParams (or there not sent) -> hand back
   fails twice (`cross-runner.ts:302-315`) -> the caller's lostClaims is already
   gone (deleted at 393) or deleted after (325/333/347/376) -> same end state as
   the documented case, without a restart. Also from Don't on a reclaim. Real,
   undocumented; low-medium (two network failures in a row, a flaky burst).
2. **Reclaim refused as stale** (`requestsOnlyReclaim --step=stepClaimPath`).
   t0 Start it, confirm true, claim committed answer lost -> Start it again
   (reclaim), confirm queued t0' and answered -> a stall >= 30 s before the claim
   call reaches Convex (Mac sleep, a busy event loop) -> `decideRequest` refuses
   the stale confirmation (`relay.ts:767`, badArgs) -> `refused` -> lostClaims
   deleted and released (`cross-runner.ts:387-390`) though the row still holds
   that very claim. Orphaned as above. Real, low.
3. **Started but not recorded** (`inv_StartedIsRecorded`). Create made ->
   `decideRequest allowed` not sent (network) -> answer throws, respondThere
   skipped (`cross-runner.ts:416-420`). The thread runs, Mike sees an error,
   the row stays claimed; the asking card waits out its hour and the agent is
   told the result is unknown and never learns the thread id. With the allow
   committed but its answer lost, the agent just waits up to an hour and then
   learns correctly. Real, minor, undocumented (runners.md documents only the
   unknown create).

### Fix variants in the model
- `requestsPersistNaive` (lostClaims saved per claim, read at start):
  **double start**. From `initLostClaimNewProcess` (witness_LostClaim's end plus
  a new process starting while the old drains) with `--step=stepTwoMains`:
  both processes reclaim the same claim, both confirmations say yes, both
  `claimed` calls are accepted (same claim), both create -> 2 threads. So
  persisting lostClaims without fencing is unsafe.
- `requestsFixed`: reclaim refusal keeps the claim when the row still holds
  it; a failed hand back keeps it; nothing-made re-saves it until the hand
  back commits; the saved claim is adopted only when no other main Mac
  process is live (and only the one the row holds, read via `runnerRequest`,
  `relay.ts:718-728`). AtMostOneStart, ToldTruth, EndedNoThread,
  AllowedHasThread and ClaimHasOwner hold in simulation (2000 samples, and
  from `initLostClaimNewProcess`). The fence ("no other live process") is the
  load-bearing part; in the real runner it needs the old process to have
  stopped answering requests, e.g. the handover's drain.
  TLC (4 Dec, 77,399,154 states, 9,196,319 distinct) then broke ToldTruth at
  depth 15: Start it, claimed, nothing made, the hand back fails so claim 1
  is kept, but its release is queued anyway; Start it again reclaims claim 1,
  the card says yes, a thread starts, and only then does the old release take
  claim 1 off the card, which expires as unanswered, so the agent is told
  nothing started. That order can't happen: the asking runner runs a thread's
  commands in the order they were queued (`convex/sync.ts` pendingCommands by
  `createdAt`, runner `sync.ts` takeCommands and inOrder), and the release is
  awaited before the answer returns (`cross-runner.ts:313`), so it lands
  before the next Start it's confirmation. The model keeps one confirmation
  and one release per claim and can't tell which came first. A model
  artifact, not a hole in the fix: `requestsFixed` now has
  `MainClickAllowInOrder` (a Start it reusing a claim waits for that claim's
  queued release to apply) and `stepInOrder`/`stepInOrderSim`; check it with
  `--step=stepInOrder`. From the trace's prefix (`--init=initFailedHandBack`)
  `--step=stepAfterFailedHandBack` breaks ToldTruth and
  `stepAfterFailedHandBackInOrder` doesn't (2000 samples each), and
  `stepInOrder` and `stepInOrderSim` hold all five (2000 x 30). The same
  artifact is in `requests` without the fix: claim call not sent, then a
  failed confirmation releases the kept claim, then Start it reuses it
  (`cross-runner.ts:370, 378`), so the guard belongs in requestsCore's
  `MainClickAllow`. In the real runner the order breaks only if a release
  call times out here (15 s, `sync.ts:151`) yet commits in Convex after the
  next confirmation; the fix could close that too by not releasing a claim it
  keeps.

## Modelling choices and limits
- Convex mutations are atomic steps; each runner call is one step that commits
  or not, with its answer ok, lost or not sent.
- The confirmation's subscription/CALL_MS race is folded into
  `MainConfirmResult` (a result counts within one tick).
- Commands: 2 commands, 2 processes, attempt ids 1..4, one finish retry.
  Requests: 1 request, 2 main Mac processes, claims 1..3, clock 0..5.
- Not modelled: the missing-folder deny path (`cross-runner.ts:341-357`), the
  website and relay transports' own retries, clock skew between the asking
  runner's 30 s check and Convex's 60 s (both are measured from the command's
  `createdAt`, so a skewed asking Mac can refuse or accept differently), photos.
