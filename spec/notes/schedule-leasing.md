# Schedule leasing across runners: extracted protocol and findings

Model: `spec/schedule-leasing.qnt` (Quint 0.35). Code as of commit `78cbf0b3e`
(4 Dec 2026). Every line number below is from that tree.

## 1. Who can run a schedule

- A schedule row names one `runnerId`; only that runner sends it
  (`Scheduler.mine`, `runner/src/schedules.ts:1053-1055`). An update never
  changes `runnerId` (`UpdateScheduleParams` has none, `schedules.ts:188-232`);
  a thread move deletes the old runner's copy and the target makes its own
  (`forMove`/`dropMoved`, `schedules.ts:1172-1192`). So two *different* runners
  never compete for one row, and clock skew between machines never meets inside
  one lease.
- `claimSchedule` only lets a caller claim as itself (`actAs`, `row.runnerId !==
  runnerId` → false, `convex/sync.ts:3116-3118`).
- So the lease arbitrates only between **processes of one runnerId**: the
  draining old release and the new one in a handover, or a dead process and its
  restart. One runner per data dir is enforced by a pid lock
  (`runner/src/lock.ts:15-48`); the handover stops the scheduler
  (`main.ts:2686`) before releasing the lock (`main.ts:2786`); an exit holds it
  until the process is gone (`main.ts:229`). A copy of real data never starts the
  scheduler (`main.ts:840`). So at most one *live* scheduler exists per runnerId;
  the other side can only be a stopped process finishing in-flight awaits.
- `adoptSchedules` never touches an existing owned row (`sync.ts:3072`, `if
  (await scheduleRow(ctx, s.id)) continue`), so it cannot move ownership mid-run.

## 2. State

| State | Where | Notes |
|---|---|---|
| `schedules` row: `nextRunAt`, `paused`, `finishedAt`, `updatedAt`, `lastRun{at,outcome,threadId,note}`, `runs`, `runRequested*`, `updatedMs`, `claim{holder,until}` | Convex (`convex/schema.ts:1297-1342`) | `claim` hidden from both list queries (`sync.ts:2932`, `2964`) |
| `scheduleGone` (id, runnerId, at), kept a day | Convex (`schema.ts:1360`) | blocks *other* runners' keys from reusing an id (`sync.ts:2908-2918`) |
| `items` (the runner's view: subscription rows, overlaid, mutated in place by `plan`/`finish`) | runner memory; copy in `schedules.json` v2 | `onRows` replaces every object (`schedules.ts:950-962`) |
| `holds` (kind, expect, lost, timer) | runner memory | `schedules.ts:339`, `1680-1702` |
| `unrecorded` (HeldRun: run + `tries`/`warned`/`acked`) | runner memory | `schedules.ts:334` |
| run files `schedule-runs/<sha256(runKey)>.json` (UnrecordedRun, no `acked`) | runner data dir, shared by both processes of a handover | written before `scheduleRan` (`schedules.ts:1586-1590`, `1761-1771`) |
| `ticking`, `dispatching`, `sending`, `checkingNow`, `deleted` | runner memory | serialise one process's ticks (`schedules.ts:1869-1873`) |
| holder string `${runnerId}:${pid}:${startedAt}` | per process | `runner/src/sync.ts:5687` |

## 3. Timers, leases, clocks

| What | Value | Clock |
|---|---|---|
| Claim lease `until` | 120 s (`CLAIM_MS`, `sync.ts:2832`) | Convex `Date.now()` at the claim (`sync.ts:3119-3124`) |
| Hold renewal | every 45 s (`CLAIM_RENEW_MS`, `schedules.ts:121`) | runner `setTimeout` (relative) |
| Tick | ≤ 30 s, or at the next due time (`TICK_MS`, `schedules.ts:236`) | runner |
| Due check | `Date.parse(nextRunAt) > now` → not due (`schedules.ts:1899`) | runner wall clock |
| Next time | `plan()` from `clock.now()` and `rec.timezone ?? this.zone()` (`schedules.ts:2445-2454`) | **the clock and zone of whichever runner replans**, the editor's for an edit of another runner's schedule |
| `lastRun.at` | `iso()` at send (`schedules.ts:2297`, `2587-2589`) | runner wall clock; compared as strings at Convex for `older` (`sync.ts:3174`) |
| Check | 60 s default, up to 300 s (`schedule-check.ts:38-39`) | runner |
| Model probe before a new thread | ≤ 25 s (`MODEL_LIST_TIMEOUT_MS`, `adapters/types.ts:368`) | runner |
| Stop grace after SIGTERM | 20 s (`launch.mjs:252`) | |
| Unrecorded warning | 30 min (`schedules.ts:128`) | |
| Follow margin | 5 s (`schedule-follow.ts:7`) | Convex `updatedMs` |

The lease is judged only on Convex's clock and renewed by relative timers, so
skew doesn't weaken it. Clocks matter elsewhere: see §8.

## 4. Transitions (all mutations are single serialisable Convex transactions)

**Convex**
- `claimSchedule(due, expect)` `sync.ts:3103-3127`: false unless the row exists, is
  this runner's, has no live claim of another holder (`claim.until > now &&
  holder !== holder`), isn't paused and `nextRunAt === expect`; else
  `claim = {holder, until: now + 120 s}`. The same holder may always re-take it.
- `releaseSchedule` `sync.ts:3131-3142`: clears the claim if `claim.holder ===
  holder` (lapsed or not).
- `scheduleRan` `sync.ts:3147-3207`: no row → returns null (the runner reads
  success). `older = lastRun.at < had.at`; `seen = older || same (at, outcome,
  threadId)`; not seen → `lastRun`, `runs+1` (if sent). `timing =
  row.updatedAt === expectUpdatedAt && !older`; only with timing does it write
  `nextRunAt`/`finishedAt`; it clears the claim only if it's the caller's and
  (timing or a request). **It never changes `updatedAt`** and doesn't check the claim.
- `saveSchedule` `sync.ts:2992-3033`: replaces the whole row with the caller's
  document (including `nextRunAt`, `finishedAt`, `lastRun`, `runs`:
  `runner/src/sync.ts:1825-1854`); keeps the claim only if `nextRunAt` is unchanged
  (`3028`); with no row it **inserts** (`3014-3016`) unless `expectedAuthority`
  was given (`3004`). Authority binds `updatedAt`, `paused`, text, check, … but
  not `nextRunAt`, `finishedAt`, `lastRun`, `runs` (`schedule-authority.ts:3`).
- `deleteSchedule` `sync.ts:3036-3050`: deletes the row (and claim), writes `scheduleGone`.

**Runner (one process)**: `backendTick` `schedules.ts:1864-1993`, serial per process:
1. record pending runs first (`1889`, `recordRuns` `1595-1624`, oldest first, stop at
   the first failure; a heard answer marks `acked` only if `expectUpdatedAt` didn't
   change meanwhile, `1609`);
2. due by the view (`1899`), not frozen or activating (`1900`), not `slotRan` and not
   `ranElsewhere` (a run file for that slot, taken into `unrecorded`, `1901`,
   `1732-1740`);
3. `claim` (a thrown error reads as false, `1903-1907`; stopped → no hold), `hold`
   (`1908`), `stillDue` (`1912`, releases un-awaited if not);
4. the check (`1919`); stopped → drop without release (`1920`); `stillDue` (`1921`);
   `'later'` → release (`1924-1926`);
5. `confirmed()` (`1931`, `1719-1727`): no hold → false without release; claim again;
   yes and still the same hold → true; else release (awaited);
6. `stillDue` on the view (`1934`), frozen/check-changed → release (`1937-1950`);
7. `send` (`1966`, `2292-2400`): new thread via `createAfterModelProbe`
   (`runner.ts:1363-1374`: synchronous create, or a ≤25 s probe and then a
   `wasScheduleDeleted` check); to a thread via `sendScheduled`, which dedupes by run
   id (`runner.ts:2617-2636`); a draining runner refuses new threads
   (`runner/src/runner/new-threads.ts:322`) → `'retry'` → release (`1967-1970`);
8. `finish`/`plan` on the record object (`1971-1972`), `recordRun` → `saveRun` to
   disk **before** `scheduleRan` (`1573-1590`).
- `hold` renews every 45 s while live; a heard "no" ends it; an error keeps it
  (`1680-1702`). It is never released after a successful record; it ends when a
  renewal finds the slot moved on.
- `onRows` (`948-979`): replaces items, then `overlayUnrecorded` (`1634-1666`): a
  run is forgotten (and its file deleted) when the row is gone, has a later
  `lastRun`, or shows it recorded/acked and **not still due at its slot**
  (`stale = row.nextRunAt === run.slot && !paused`); a stale row edited meanwhile
  gives the run the new `updatedAt` so it is told again; the run's next time is laid
  over the row while `updatedAt` matches.
- `stop()` (`839-857`): `stopped`, every hold let go (not released). `start()`
  reads every run file into `unrecorded` (`802`).
- `updateNow` (`1348-1462`): clones the process's own item, edits, `plan()` if timing
  or `paused` changed, `put` → `saveSchedule` → `setItem` (a new object).

## 5. Faults modelled, and why each is real

- Lost answers: every claim, release and record is a Convex call from the runner
  (`runner/src/sync.ts:5722-5727`); a timeout can follow a commit. Modelled as `ok | lostCommitted | lostBefore` per call.
- Subscription lag: `onRows` fires whenever (websocket; the main Mac sleeps; the
  follow query re-subscribes).
- Late timers: the Mac sleeps; time advances with no renewal.
- Handover (old process draining, new one starting) and exit (signal or restart),
  and crashes: `main.ts:2560-2799`.
- `saveRun` write failure (`DISK_FAULTS`): it logs and carries on
  (`schedules.ts:1767-1770`); the cloud box's disk did fill (THREADBEAR-1R,
  `schedules.ts:2483-2486`).
- Not modelled, with reason: two live schedulers for one runnerId (lock); a release
  that commits after the caller gave up (only its own holder's claim is cleared and
  no second live sender exists); `requestScheduleRun` runs and Run now (separate
  paths; see §8); checks' kept output.

## 6. Invariants

| Invariant | Meaning |
|---|---|
| `inv_NoDoubleSend` | each due occurrence starts at most one new thread |
| `inv_SentSlotGuarded` | while the row says an already-sent slot is due, a live process or a run file still knows it ran (early warning for the above) |
| `inv_NoResurrect` | a deleted schedule doesn't come back by itself |
| `inv_NoLostSlot` | a runner's record never moves the row off a due slot nobody sent |
| `inv_SendUnderLiveClaim` | every send happens while its process holds a live claim (informational) |

Witnesses (`witness_*`) for: a send, a second slot sent, a send by the new process,
a claim lapsing mid-hold, a restart mid-hold, a run file adopted, a lost
`scheduleRan` answer, a timing-refused record, a re-told run, a stale save, a delete.
All are reached (random walk or scripted replay).

## 7. Results

Local runs only (Quint 0.35 simulator, `taskpolicy -b`, one at a time); no
`quint verify` here. Typecheck clean.

Random walks, `--max-samples=1000 --max-steps=30` (`step`, the full relation):

| Module | NoDoubleSend | SentSlotGuarded | NoLostSlot | NoResurrect | SendUnderLiveClaim |
|---|---|---|---|---|---|
| `main_cron` | ok | ok | ok | **violated** (C) | violated (benign) |
| `main_oneoff` | ok | ok | ok | **violated** (C) | violated (benign) |
| `main_cron_editor` | ok | ok | ok | **violated** (C) | violated (benign) |
| `main_oneoff_editor` | ok | ok | ok | **violated** (C) | violated (benign) |
| `main_disk` | ok | **violated** (D) | ok | **violated** (C) | violated (benign) |
| `main_cron_small` | ok | ok | ok | **violated** (C) | violated (benign) |
| `main_oneoff_editor_small` | ok | **violated** (B) | ok | **violated** (C) | violated (benign) |
| `main_cron_fixed` | ok | ok | ok | ok | violated (benign) |
| `main_oneoff_fixed` | ok | ok | ok | ok | violated (benign) |

Narrower walks, 2000 × 30, `--step=step_lease` and `--step=step_ownEdits` on
`main_cron` and `main_oneoff`: NoDoubleSend, SentSlotGuarded, NoLostSlot all ok.

Witnesses (a "violation" means reached): Sent, SentByNewProcess,
ClaimLapsedMidHold, RestartMidHold, AdoptedFromDisk, LostAnswer, TimingRefused,
Deleted reached on `main_cron` at random; StaleSave on `main_cron_editor`;
SecondSlotSent and AdoptedFromDisk by `script_restartAfterLostRecord`; Retold by
`script_renameMidRecord`.

Scripted replays (`--step=script_* --max-samples=1`), the counterexamples below:

| Replay | Module | Invariant | Result | Steps |
|---|---|---|---|---|
| `script_staleRename` | `main_cron_editor`, `_small` | NoDoubleSend, SentSlotGuarded | violated (A) | 13 |
| `script_staleRename` | `main_cron_fixed` | NoDoubleSend | ok | |
| `script_oneoffOwnPauseResume` | `main_oneoff` | NoDoubleSend | violated (B) | 13 |
| `script_oneoffOwnPauseResume` | `main_oneoff_fixed` | NoDoubleSend | ok | |
| `script_oneoffEditorPauseResume` | `main_oneoff_editor`, `_small` | NoDoubleSend | violated (B) | 15 |
| `script_oneoffEditorPauseResume` | `main_oneoff_fixed` | NoDoubleSend | ok | |
| `script_diskFault` | `main_disk` | NoDoubleSend | violated (D) | 16 |
| `script_resurrect` | `main_cron` | NoResurrect | violated (C) | 3 |
| `script_resurrect` | `main_cron_fixed` | NoResurrect | ok | |
| `script_restartAfterLostRecord` | `main_cron` | NoDoubleSend, SentSlotGuarded | ok | |
| `script_renameMidRecord` | `main_cron` | NoDoubleSend | ok | |

So the THREADBEAR-15 protection works in the model (record lost, handover, the new
process adopts the run file, records it, no second send), as does the re-tell
after an edit. Random walks rarely line up A and B's interleavings, so the
`NoDoubleSend` "ok" rows above for `main_oneoff` and the editor variants are
sampling luck, not proof: §10 says what an exhaustive run should find.

### Finding A: an edit saved from a lagging view rolls a schedule back to a slot that already ran (real bug)

`script_staleRename`, `main_cron_editor` (13 steps):
1. runner P1 claims, checks, confirms and sends slot 1 (`schedules.ts:1903-1966`),
   writes the run file and `scheduleRan` lands: row `nextRunAt` = slot 2,
   `lastRun` = R1 (`sync.ts:3185-3194`);
2. P1's `onRows` shows R1 recorded, not stale: run forgotten, file deleted
   (`schedules.ts:1641-1645`, `1747-1755`);
3. the main Mac, whose subscription hasn't delivered that write, renames the
   schedule: `updateNow` clones its own item (`schedules.ts:1350`), `put` sends the
   whole doc with the old `nextRunAt` and `lastRun` (`schedules.ts:1067`,
   `runner/src/sync.ts:1825-1854`), and `saveSchedule` replaces the row
   (`sync.ts:3031`). `expectedAuthority` wouldn't stop it: `scheduleRan` never
   changes `updatedAt`, and authority doesn't cover `nextRunAt`/`lastRun`;
4. P1's `onRows`: slot 1 due again, no `unrecorded` run, no file → claims (row
   `nextRunAt` matches, claim was dropped by the save, `sync.ts:3028`), sends slot 1
   a second time.

Who: any edit of a runner's schedule saved by another runner (the main Mac's app,
tb, or a thread's `update_schedule` there) from a view older than the runner's last
`scheduleRan`. Same mechanism resurrects a one-off's `finishedAt`, rolls back
`lastRun`/`runs`, and undoes a pause made elsewhere (the app passes no authority).
New-thread schedules start a duplicate thread; thread schedules are saved by the
run-id dedupe (`runner.ts:2617-2636`). Severity: medium-low (needs the editor's view
to lag the run: normally sub-second, minutes after the main Mac wakes or reconnects).

### Finding B: a one-off's finish is lost when an edit lands between its send and its record; resuming re-runs it (real bug)

`script_oneoffOwnPauseResume` (`main_oneoff`, own runner only) and
`script_oneoffEditorPauseResume` (`main_oneoff_editor`, the main Mac with a *fresh*
view and `expectedAuthority`):
1. the one-off is sent; `finish()` sets `finishedAt` on the record object
   (`schedules.ts:1971`, `2456-2461`);
2. before `scheduleRan` lands, it's paused: either by another runner (its view can't
   have `finishedAt` yet: the row doesn't) or on its own runner while the new thread
   waits on the model probe (`put` replaced the item, `schedules.ts:1071`, so
   `finish()` only reached the old object). The save writes `paused`, no
   `finishedAt`, new `updatedAt`;
3. `scheduleRan` arrives with the old `updatedAt`: `timing` false, so `finishedAt`
   isn't written (`sync.ts:3185`, `3192-3195`); `lastRun` and `runs` are;
4. `overlayUnrecorded`: recorded and not stale (paused), so forgotten
   (`schedules.ts:1642-1645`);
5. Resume: `plan()` gives an unfinished one-off its `at` again (`schedules.ts:2448-2451`)
   → due → claimed → sent again. For a one-off to a thread the run id includes `runs`
   (`schedules.ts:2295`), which step 3 bumped, so the thread doesn't dedupe it either.

Severity: medium-low; pause-then-resume of a one-off that just fired (or whose
record is stuck behind a network outage on its runner, which widens the window to
minutes).

### Finding C: a delete loses to a concurrent edit (real, low)

`script_resurrect` (and every random run of `inv_NoResurrect`): deleted elsewhere,
then saved by a runner whose subscription hasn't delivered the delete →
`saveSchedule` inserts it again (`sync.ts:3014-3016`; `scheduleIdTaken` only bars
*other* runners, `sync.ts:2908-2918`, and returns false for the owner). Thread edits
carry `expectedAuthority` and are refused (`sync.ts:3004`); the app and tb don't
(`schedules.ts:2671-2673`). The resurrected row runs on schedule.

### Finding D: run file can't be written + record lost + restart → sent twice (accepted double fault)

`script_diskFault` (`main_disk`): `saveRun` fails (only logged: "Still held here, so
this process won't send it again", `schedules.ts:1767`), `scheduleRan` doesn't get
through, the process exits; the next one sees the slot still due with no file and
claims it once the old claim lapses (≤ 2 min). The comment shows the in-process-only
guarantee is understood; needs disk full and a network drop together.

### `inv_SendUnderLiveClaim` violations (benign)

A send can happen after the confirmed claim lapsed (the ≤25 s probe, or the Mac
sleeping between confirm and create) or after the row was deleted but before this
process heard. No second live sender can exist then (§1), and a deleted schedule's
in-flight send goes ahead unless the process has heard of the delete (`runner.ts:1370`).
The model over-approximates the gap (unbounded).

### Accepted trade-offs found in docs and code
- Edits/pauses/deletes don't recall messages already accepted into a thread's
  queue (`docs/protocol/projects.md:596-597`), nor a check already running
  ("a delete mid-run doesn't stop it", `schedules.ts:1091-1094`); a new thread
  re-checks a delete it has heard of after the model probe (`runner.ts:1370`).
- Missed slots collapse to one late run: `projects.md:545-549`.
- Saves aren't retried; a lost reply may follow a commit: `projects.md:595-596`.
- A run file that can't be written protects only this process
  (`schedules.ts:1767`).
- A record refused for timing keeps the claim until it lapses (≤ 2 min), so a
  handover's other process can't re-claim the slot that just ran
  (`sync.ts:3189-3191`): the next slot can wait up to 2 min.

## 8. Suspected by reading (not modelled)

1. **Sync turned off and on again re-runs a slot and undoes local changes.** With
   sync off, the v2 copy becomes the runner's own file and runs locally
   (`schedules.ts:770-787`); the backend rows are left as they were (`bye` only marks
   the runner offline, `sync.ts:1898-1910`). Turning sync on: `moveUp` → `adopt`
   (`schedules.ts:905-927`), but `adoptSchedules` skips ids that already have a row
   (`sync.ts:3072`), and `onRows` then replaces the file's state with the stale rows:
   the old `nextRunAt` (already run locally) fires at once, and local edits and
   deletes made meanwhile are lost.
2. **Backward wall-clock step.** `older` compares `lastRun.at` strings
   (`sync.ts:3174`); a run stamped earlier than the last one (clock stepped back by
   more than the time since that run) is treated as older: its next time is dropped,
   the overlay forgets it (`schedules.ts:1637`), the slot stays due, and the same
   holder may re-claim it (claim not cleared, holder matches) → sent again. Needs a
   jump larger than the cron period.
3. **Replans use the editor's clock and zone.** Resume or a cron change from the
   main Mac computes `nextRunAt` with its clock and, for a schedule without its own
   `timezone` (create stores one only if given, `schedules.ts:1236`), its zone
   (`schedules.ts:2452`); the owner plans later slots in its own zone.
4. Requests (`schedules.run` from another runner) take a claim of kind `request`;
   recording one clears the claim even when timing is false (`sync.ts:3191`), which
   is harmless with one live scheduler. A save drops a pending request unless its
   authority still matches (`sync.ts:3021-3027`): a rename cancels it (by design).

## 9. Proposed fixes (modelled as `FIX`)

- `saveSchedule`: keep the row's run state (`lastRun`, `runs`, `finishedAt`, and
  `nextRunAt` unless the save changes timing: `at`, `cron`, `timezone`, `paused`),
  keep a one-off finished; an update (not a create) never inserts a missing row, for
  the owner too (or have runners send `expectedAuthority` always, and bump
  `updatedAt`/a run version in `scheduleRan`).
- `scheduleRan`: record `finishedAt` for a one-off whose `at` is unchanged even when
  `updatedAt` moved (or treat "row not finished, same `at`" as stale in
  `overlayUnrecorded` so the run is told again).
With `FIX`, every replay above passes and random runs find no double send or
resurrection (`main_cron_fixed`, `main_oneoff_fixed`).
`FIX` doesn't address finding D (the fixed variants have no disk faults).

## 10. Checks to run on a bigger host

`inv_Core` = NoDoubleSend ∧ SentSlotGuarded ∧ NoLostSlot. `inv_All` adds
NoResurrect, which finding C breaks in 3 steps in every non-fixed variant, so use
`inv_Core` there. Every module has a `Done` stutter at `MAX_T`, so TLC sees no
deadlock. Apalache bounds: the replays are 13-16 steps; `--max-steps=18` covers
them with room.

Apalache (default backend), `F=spec/schedule-leasing.qnt`:

| # | Command | Expect |
|---|---|---|
| 1 | `quint verify $F --main=main_cron --invariant=inv_Core --max-steps=18` | holds (a trace here would be new) |
| 2 | `quint verify $F --main=main_cron --step=step_lease --invariant=inv_Core --max-steps=22` | holds |
| 3 | `quint verify $F --main=main_oneoff --invariant=inv_Core --max-steps=16` | violated, finding B (own-runner pause during send), ≤ 13 steps |
| 4 | `quint verify $F --main=main_cron_editor --invariant=inv_Core --max-steps=16` | violated, finding A, ≤ 13 steps |
| 5 | `quint verify $F --main=main_oneoff_editor --invariant=inv_Core --max-steps=16` | violated, A or B, ≤ 15 steps |
| 6 | `quint verify $F --main=main_disk --invariant=inv_Core --max-steps=18` | violated, finding D (SentSlotGuarded first), ≤ 16 steps |
| 7 | `quint verify $F --main=main_cron --invariant=inv_NoResurrect --max-steps=5` | violated, finding C, 3 steps |
| 8 | `quint verify $F --main=main_cron_fixed --invariant=inv_All --max-steps=18` | holds |
| 9 | `quint verify $F --main=main_oneoff_fixed --invariant=inv_All --max-steps=18` | holds |

TLC (`--backend=tlc`): the `*_small` modules (5 ticks, 2 runs, 2 saves) only;
`main_*` at 10/3/3 is very likely too big (two process records with views, a run
table, disk and a 13-field ghost).

| # | Command | Expect |
|---|---|---|
| 10 | `quint verify $F --backend=tlc --main=main_cron_small --invariant=inv_Core` | holds |
| 11 | `quint verify $F --backend=tlc --main=main_cron_editor_small --invariant=inv_Core` | violated, A |
| 12 | `quint verify $F --backend=tlc --main=main_oneoff_editor_small --invariant=inv_Core` | violated, B |
| 13 | `quint verify $F --backend=tlc --main=main_cron_fixed_small --invariant=inv_All` | holds |
| 14 | `quint verify $F --backend=tlc --main=main_oneoff_fixed_small --invariant=inv_All` | holds |

Bigger random walks are worth it too (they found nothing new here at 1000 × 30):
`quint run $F --main=<m> --invariant=inv_Core --max-samples=100000 --max-steps=40`
for `main_cron`, `main_oneoff`, `main_cron_fixed`, `main_oneoff_fixed`.

Triage: a trace's actions map to code through the ACTION -> CODE table in the
spec's header. A violation of rows 1, 2, 8-10, 13 or 14 is either a new finding or
a model artifact; check first whether it needs two live schedulers for one runnerId
(impossible, §1) or a send with no row (`SendFinish`'s `gone` guard).
