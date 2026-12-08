# Quint models of Threadbear's distributed core

These are executable models of the protocols where several runners, Convex, timers and
restarts meet. Each one models what the code does now, not what the docs say, with the
faults that really happen:

- lost answers;
- retries with the same attempt;
- crashes between a write and its save;
- stale subscriptions;
- late timers;
- two processes during an update's handover.

Each model has a notes file in `notes/` with the full protocol, every invariant and why
it matters, every trace with `file:line`, and the fixes.

Written 4 Dec 2026, against main at 78cbf0b3e. Line numbers in the notes are from that
commit.

## The models

| Protocol | File | Notes | Main modules |
|---|---|---|---|
| Schedules: claim lease, `scheduleRan`, `saveSchedule`, edits from other runners | `schedule-leasing.qnt` | [notes](notes/schedule-leasing.md) | `main_cron`, `main_oneoff`, `*_editor`, `main_disk`, `*_fixed`, `*_small` (TLC) |
| Cross-runner commands: `takeCommand`, `attempt`, the 3-hour lapse, handover | `commands.qnt` | [notes](notes/commands-requests.md) | `commands` |
| Runner requests: claim, confirm, create, hand back | `runner-requests*.qnt` | same | `requests`, `requestsNoCrash`, `requestsOnlyReclaim`, `requestsPersistNaive`, `requestsFixed` |
| Moving a thread between runners | `thread-moves.qnt` | [notes](notes/thread-moves.md) | `threadMovesMain`, `threadMovesSmall` (TLC), `threadMovesHappy`, `threadMovesCrash`, `threadMovesFixed` |
| Worktree slots, spares, borrow, fresh-worktree patch trust (THREADBEAR-3P) | `worktree-trust.qnt` | [notes](notes/worktree-trust.md) | `worktreeTrust`, `worktreeTrustOwnRepo`, `worktreeTrustNoAgents`, `worktreeTrustFixed` |
| Login pools: failover, limit blocks, rechecks; shared logins (sealing, share commands) | `login-pools.qnt` | [notes](notes/login-pools.md) | `failover`, `failoverNoRestart`, `failoverFixed`, `share`, `shareFixed` |
| Hibernate, wake-ups, or-if-inbox-empties sleepers | `hibernate-wake.qnt` | [notes](notes/hibernate-wake.md) | `main1`, `main1_planned`, `main1_disk`, `main1_starred`, `main2`, `tlc1` (TLC) |
| Shared memory sync: the main Mac's put, followers' pull and reconcile | `memory-sync.qnt` | [notes](notes/memory-sync.md) | `put_*`, `pull_*`, `reconcile_*` |

A `*Fixed` module turns on the fixes the notes propose, so a fix can be checked before
it's built. Some of those fixes are now in the code (below); the rest are proposals.

## Running them

Model checkers are heavy, so never run `quint verify` (TLC or Apalache) on Mike's M5.
Typechecks and small random runs are fine there:

```sh
taskpolicy -b quint typecheck spec/thread-moves.qnt
taskpolicy -b quint run spec/thread-moves.qnt --main=threadMovesHappy \
  --max-samples=200 --max-steps=25 --invariants inv_NoLostMessage
```

Everything else goes to a check host through `run-checks.sh`. It runs jobs one at a
time with a time limit, behind Tinker Desk's `heavy` queue, and logs to `logs/`:

```sh
rsync -a --exclude logs spec/ tinker-desk:/Volumes/TinkerSSD/agent-work/threadbear-spec/
ssh tinker-desk 'cd /Volumes/TinkerSSD/agent-work/threadbear-spec && ~/.local/bin/heavy ./run-checks.sh \
  "tlc memory-sync.qnt put_fixed 1800 inv_OwnerInSync inv_SeqUnique" \
  "APA_SECS=900 apa thread-moves.qnt threadMovesFixed 16 inv_NoLostMessage" \
  "sim thread-moves.qnt threadMovesHappy 20000 40 inv_NoLostMessage"'
```

- Quint 0.35.0. Apalache 0.61.0, the last that runs on Java 17. TLC goes through
  Apalache's TLA+ export.
- Apalache refuses a JSON IR over 20 MB, and Quint's IR carries every module in the
  file, whatever `--main` says. So `run-checks.sh` checks a copy holding only the main
  module and what it imports, made by `slim.mjs`.
- TLC evaluates both sides of an `or` and the untaken branch of some `if`s. So every
  map in these models has every key it can be read at from init: "none" keys such as
  `0` or `""` included.
- Both backends go through an Apalache server on port 8822. A second batch running at
  the same time needs its own (`APA_PORT=8823`): on a shared port a run either queues
  behind the other batch's run or fails to start its server. A run its time
  limit stops leaves its server running, so `run-checks.sh` stops the one this folder
  started before and after each run.
- Over ssh, start a long batch with `nohup ... > logs/<name>.out 2>&1 &`. When the
  ssh connection drops, `heavy` gives up its place in the queue, and a running batch
  stops at its next line of output.
- The `quint run` Rust backend manages about 2,000 traces a second on these models, so
  sims of 100,000 or more are cheap.

## Results

Run on Tinker Desk on 4 Dec 2026. TLC is exhaustive over the module's bounds. Apalache
checks every trace up to the given number of steps. A "sim" is random traces from
`quint run`.

"Expected" violations are the findings: a check that should fail on the code as it
was, and does. Sims on the M5 were capped at about 2,000 samples. The notes list
every local run.

The queue on Tinker Desk was long that evening, so the last runs were capped at 5 to 8
minutes. A "time limit" result means no violation in the states it reached, not a full
proof.

| Model | Module | Check | Invariants | Result |
|---|---|---|---|---|
| memory sync | `put_main` | TLC | OwnerInSync | violated at depth 6, 1,183 states: finding A (fixed) |
| | `put_fixed` | TLC | OwnerInSync, SeqUnique | holds: 568,578 states, 79,074 distinct, depth 32 |
| | `put_fixedGen` | TLC | OwnerInSync, SeqUnique | holds: 145,127,218 states, 16,902,504 distinct |
| | `put_fixedLate` | TLC | OwnerInSync | violated at depth 10: late commit (open) |
| | `pull_main` | TLC | CursorSound, CaughtUpMeansSame, NoRegression | holds: 3,270,853 states, 490,338 distinct, depth 22 |
| | `reconcile_main` | TLC | 5 (no loss, pre-existing left alone, only main's texts, owner only, no rollback) | holds: 134,576,794 states, 18,889,122 distinct, depth 71 |
| | `reconcile_noCrash` | TLC | SyncWrittenNeverAdopted | holds: 17,004,515 states, 3,233,084 distinct, depth 82 |
| | `reconcile_keepReleased` | TLC | SyncWrittenNeverKept + 3 | holds with fix B: 16,037,360 states, 3,047,844 distinct, depth 69 (the first version of the fix failed at depth 17) |
| commands | `commands` | TLC, 30 min | AtMostOnceApplied, DoneMeansApplied, FailedMeansNotApplied | no violation in 428,771,520 states, 32,811,411 distinct, to depth 19 (stopped at the time limit) |
| | `commands` | TLC | AppliedByOwner | violated, 4,441 states: moves F1 seen from the commands side (fixed) |
| | `commands` | TLC | TakenIsWorked | violated at depth 6: a command taken by a process the update drains (open finding 6, the 3-hour lease covers it) |
| runner requests | `requests` | TLC | AtMostOneStart, AllowedHasThread, EndedNoThread, ToldTruth | ToldTruth violated at depth 15 (71,616,981 states, 8,470,338 distinct): a modelling artifact. The model keeps one confirmation and one release per claim, so an old release can land after a newer yes; the asking runner runs a thread's commands in order, so it can't. The other three held up to there |
| | `requests` | TLC | ClaimHasOwner | violated at depth 6: a claim nobody can finish (open finding 6) |
| | `requestsFixed` | TLC | the 5 above | the same artifact at depth 15 (77,399,154 states); with `--step=stepInOrder`, which keeps that order, no violation in 81,498,775 states, 9,636,138 distinct, to depth 16 (time limit) |
| thread moves | `threadMovesHappy` | sim 20,000 x 40 | AcceptedReachHolder; ConvexOwnerIsHolder | violated: F1 (fixed); F2 (open) |
| | `threadMovesHappy` | sim 20,000 x 60 | 7 more (split brain, two copies, adopt order...) | hold |
| | `threadMovesCrash` | sim 5,000 x 40, restart race | NoSplitBrainTurns | violated: F3 (open) |
| | `threadMovesFixed` | sims 20,000 x 40 and 100,000 x 40 | all 10 | hold |
| | `threadMovesSmall` | TLC, 7 min | ConvexOwnerIsHolder, AcceptedReachHolder | no violation in 92,966,589 states, 914,704 distinct, to depth 11 (time limit). F1 and F2 need longer traces, which the sims reach |
| | `threadMovesFixed` | Apalache, 8 min | all 10 | holds for every trace up to 5 steps; stopped at the time limit in step 6 |
| worktrees | `worktreeTrust` | Apalache, 16 steps | NoWrongSetupSkip | violated at step 9: F2 (fixed) |
| | `worktreeTrust` | sim 2,000 x 30 | NoUntrustedImport and 5 more | violated: F1, F3, F4, F5 (open) |
| | `worktreeTrustFixed` | Apalache, 8 min | NoWrongSetupSkip, NoUntrustedImport, OneMaker, RecordsDisjoint, WorksOnlyInOwnSlot | holds for every trace up to 8 steps; stopped at the time limit in step 9 |
| | `worktreeTrustFixed` | sim 100,000 x 30 | NoWrongSetupSkip | violated through the F2 residual: the look finds no window, so it doesn't wait; a window then opens within the slack after git's writes and covers them, and the folder is held. Left as it is (see the review section) |
| | `worktreeTrustFixed` | sim 100,000 x 30 | NoUntrustedImport, OneMaker, RecordsDisjoint, WorksOnlyInOwnSlot | hold |
| login pools | `failover`, `failoverNoRestart` | sim 1,000 x 30 | ClaudeBlockHasEnd, ClaudeBackAfterToldEnd | violated: F1 (fixed) |
| | `failoverNoRestart` | sim 10,000 x 30 | ClaudeBlockHasEnd | violated: F1 (fixed). Apalache 0.61 fails on this model with an internal error (`key not found: $C$349`), so the login models were checked by sims and TLC |
| | `failoverFixed`, `failoverFixedPooled` | sims 200,000 x 30 and 20,000 x 30 | 7 | no violation |
| | `share` | TLC | OffClearsRunner | violated at depth 10, 1,134,736 states: F5 (fixed) |
| | `shareFixed` | TLC, 7 min | OffClearsRunner, NoStaleTokenWhenSettled, SettledShareMatches | no violation in 166,873,066 states, 32,397,275 distinct, to depth 16 (time limit) |
| hibernate | `main1` | sim 5,000 x 30, app restarts | WakeMatchesSleep | violated: B3 (open) |
| | `main1*`, `main2` | sims up to 20,000 x 40 | inv_Core and the B findings | as the notes' table: B1 to B6 violated where expected, core holds |
| | `tlc1` | TLC, 7 and 5 min | inv_Core | no violation (time limit): waits, 6,419,688 states, 125,417 distinct, to depth 13; topics, 3,939,325 states, 102,062 distinct, to depth 14 |
| | `main1_planned` | Apalache, 8 min | inv_Core | holds for every trace up to 4 steps; stopped at the time limit in step 5 |
| schedules | `main_cron_editor_small` | TLC | inv_Core | violated at depth 10, 17,366,393 states, 81,352 distinct: A (open) |
| | `main_oneoff_editor_small` | TLC | inv_Core | violated at depth 10, 16,917,385 states, 78,441 distinct: B (open) |
| | `main_cron` | Apalache, 5 steps | NoResurrect | violated: C (open) |
| | `main_cron_small` | TLC, 7 min | inv_Core | no violation in 48,467,647 states, 282,836 distinct, to depth 13 (time limit) |
| | `main_cron_fixed_small`, `main_oneoff_fixed_small` | TLC, 7 min each | inv_All | no violation, to depth 12 (time limit), past A and B's depth 10: 67,033,318 states, 298,629 distinct (cron); 65,529,729 states, 291,310 distinct (one-off) |
| | `main_cron` | Apalache, 5 min | inv_Core | holds for every trace up to 8 steps; stopped at the time limit in step 9 |

## Bugs found and fixed

Each fix has a unit test that reproduces the counterexample and fails without the fix.

1. **A message sent once a moving thread is packed was lost** (moves F1; medium-high,
   because the loss is silent and on a common path).
   - Trace: S packs the thread. A phone command still reaches S, since Convex's
     `threads.runnerId` is S until the claim. `send` queues it on the frozen thread.
     T adopts the bundle without it, and S puts its copy, message and all, in `moved/`.
   - Fix: `send` refuses with `busy` from packing on (`movingPacked`, runner/src/moves.ts).
     The command now finishes failed, with a note to send it again.
   - Model: `threadMovesHappy`, `inv_AcceptedReachHolder`.
   - Test: move-runner.test.ts, "a message for a thread packed to move is refused...".
   - Commit: "Moves: a message sent once the thread is packed is refused, not lost".
2. **A Claude block could last for good** (logins F1; medium).
   - Trace: a rejection whose window the runner can't read (`overage`, or no
     `utilization`) recorded `blocked` with no end. `markRanDry` then returned early.
     Claude has no recheck, so nothing lifted the block: pools skipped the login, and a
     pinned thread waited 30 minutes, again and again.
   - Fix: the block ends at the reset the CLI named. With no reset named, it ends 30
     minutes on, on a login no recheck reads. A shared block with no end lapses 30
     minutes after its reading.
   - Model: `failover`, `inv_ClaudeBlockHasEnd` and `inv_ClaudeBackAfterToldEnd`.
   - Tests: accounts-usage, runner-pools (2) and usage-shared.
   - Commit: "Claude logins: a block always ends, even when its rejection names no window".
3. **A stale share brought Mike's Claude logins back after he switched sharing off**
   (logins F5 and F5b; medium-high, security).
   - Trace: R takes share #3 and the answer is lost. The main Mac sends off-share #4,
     which R applies, and the main Mac deletes its row. R's heartbeat then retries #3
     with the same attempt, and Convex says yes. #3 is under 5 minutes old, so R adds
     the tokens back. Nothing will ever send again.
   - Fix: R refuses a share older than the newest one it applied
     (`.shared-newest.json`, login-share.ts).
   - Model: `share`, `inv_OffClearsRunner`; `shareFixed` holds.
   - Tests: login-share and sync.
   - Commit: "Shared logins: a share older than the newest applied is refused".
4. **Shared memory: a lost put answer left other runners with a version the main Mac no
   longer had** (memory sync A; low-medium).
   - Trace: Convex commits a put, and its answer is lost (a timeout, a dropped
     connection, a handover's stop). The manifest keeps the old hash, then the file is
     deleted or edited back. Nothing differs any more, so nothing is sent again.
   - Fix: each path is marked `sent`, and saved, before the put goes.
   - Model: `put_main`, `inv_OwnerInSync`; `put_fixed` holds.
   - Tests: memory-sync (3).
   - Same commit: **an edited file at a path the main Mac deleted and made again was
     kept for good** (memory sync B). Loop 2 forgot sync's record when the path went, so
     the file looked like one that was there first. The record now stays until the file
     is gone. The delete loop also leaves a file that changed between the pass's look
     and the delete: TLC found that hole in the first version of the fix.
   - Model: `reconcile_noCrash` and `reconcile_keepReleased`, `inv_SyncWrittenNeverKept`.
     Tests: memory-sync (2).
   - Commit: "Shared memory: a put whose answer was lost goes again, and an edit at a
     deleted path stays sync's".
5. **The THREADBEAR-3P fix couldn't clear a hold its own reset caused** (worktrees F2;
   medium, fails closed).
   - Trace: a spare reset to a main whose patch folder changed rewrites that folder
     milliseconds before `asGitFrom` looks, and the look is dated 2 s back. With another
     thread's edit window open, the folder was held at once, and the thread started
     without its setup.
   - Fix: when a window could cover git's own writes, the look waits until they're
     older than the slack.
   - Remaining gap: a window that first opens in the 2 s after git's writes still holds
     the folder, as before.
   - Model: `worktreeTrust`, `inv_NoWrongSetupSkip`.
   - Test: worktrees-spares, "a spare whose reset rewrites its patch folder while
     another thread's edit window is open...".
   - Commit: "Worktrees: a spare's setup runs when another thread's edit window caught
     its reset".
6. **Below-Full git patch-trust escape and patch import TOCTOU** (worktrees F1 + F4;
   high security).
   - F1 fix: `gateFresh` holds any new worktree whose `.threadbear` failed `asGitFrom`
     (corrupted git objects, even on `always`-trusted repos) or whose unvouched `main`
     changed `.threadbear` relative to vouched fingerprints (`vouchedFps`) and the clean
     main checkout. Normal unvouched commits/pulls that don't touch `.threadbear` pass
     with zero extra prompts.
   - F4 fix: `PatchTrust.check`/`checkAlways` return per-file SHA-256 `digests`, and
     `patch-imports.ts`'s `load` hook verifies every loaded module's raw bytes against
     those digests before execution (both in-process and in `patch-child.ts`).
   - Tests: `worktrees-spares.test.ts` (F1a + F1b), `patch-trust-205-209-210.test.ts` (F4).
7. **Thread moves owner takeover race, restart split-brain, unlisted moves, put-away retry**
   (moves F2 + F3 + F4 + F5 + F6).
   - F2 fix: `convex/sync.ts` `upsertThreads` skips an owner transfer when the thread's
     latest switched move transferred it from the writer to the row's current runner.
   - F3 fix: `setMoving` persists `rec.moving` synchronously while frozen, restored on
     `start`/`adopt` and stripped on `packForMove`/`sanitizeMoved`.
   - F4/F5/F6 fix: `moves:moves` keeps active (`GOING`) moves listed past 24 h;
     `moves:move` (API 127) looks up unlisted moves by id so a restarted/long-asleep
     runner finishes put-away or unfreezes; `Moves.step` retries failed `putAway` and
     unfreezes S once `moveFailed` succeeds.
   - Tests: `moves-backend.test.ts` (F2, F4), `move-runner.test.ts` (F3), `moves.test.ts` (F4/F5, F6).
8. **Schedule edits rolling back run state, pausing one-offs mid-run, and delete resurrection**
   (schedules A + B + C).
   - Fix (API 127): `saveSchedule` preserves server-owned `lastRun`/`runs`, keeps
     `nextRunAt`/`finishedAt` unless timing changed, keeps finished one-offs finished on
     pause/resume, and refuses to insert when `mustExist: true`; `scheduleRan` records
     `finishedAt` for a one-off whose `at` (`expectAt`) is unchanged even if edited/paused
     mid-run.
   - Tests: `runner-keys-backend.test.ts` (Schedules A, B, C).
9. **Revoked shared logins keeping live CLI sessions alive** (login pools F4).
   - Fix: `rescanAccounts`/`renewTokens` immediately release idle sessions and mark
     running ones `leave` when an account disappears; `canSteer` and `deliver` drop any
     live session whose account is gone before sending another turn.
   - Tests: `runner-pools.test.ts` (2).
10. **App-restart watch waking a thread hibernating for something else** (hibernate B3).
    - Fix: `AppRestarts.tell` logs a note without waking when
      `runner.isHibernatingForOtherThanApp(threadId)` is true; threads hibernating for
      the app restart itself (`forApp`) still wake.
    - Tests: `app-restarts.test.ts` (2).

### What the cross-lab review found

Gemini and Grok each tried to break the five fixes. Codex was stopped by OpenAI's
filter, as happened on other security reviews. What held up, now fixed:

- Moves: an answer to a design review, or an edit of an earlier message, on a packed
  thread was still queued into the copy that's put away. Both are now refused like a
  message.
- Logins:
  - a turn running dry cut a longer end the store already had (a named reset, hours
    off) to its own 30 minutes;
  - on a pinned thread, a later rejection naming no reset did the same;
  - a block an older runner saved with no end stayed for good. It now ends 30 minutes
    after the update.
- Shared memory:
  - a batch the backend turned down stayed marked sent, which could wedge a path the
    deployed backend refuses;
  - a file unreadable at delete time lost sync's record.
- Worktrees: the wait for git's writes was a wall-clock loop that a clock stepped back
  could stretch. It is now bounded by the monotonic clock.

A second round on those fixes (Gemini and Grok again) found four more, now fixed
("final review round" commit):

- Logins: once a turn ran dry, a Claude login stayed out until a reset days off even
  after its own CLI said it was allowed again (extra usage switched on, a limit lifted
  early). Nothing rechecks a Claude login, so an allowed reading now lifts the block.
  Grok keeps its block, since its CLI can show room while billing refuses.
- Logins: the 30-minute end given on load to a block saved with none wasn't saved, so
  each restart started it again. It is saved now.
- Moves: an edit that started while the move was still in its ready step could rewind
  the thread as it was being packed. Edits are now refused for the whole move.
- Worktrees: one timer can fire a few ms early (Node times it from the loop's cached
  clock), leaving git's writes inside the slack. The wait loops on the wall clock
  again, with the monotonic clock as its bound.

Left as they are, with reasons:

- Moves: messages the runner makes itself still join a packed thread's queue, through
  `sendTo` (an email, a child thread's report, a wake message), and are put away with
  S's copy. Closing that needs each of those callers to handle a refusal. A restart
  mid-move is moves F3 (open).
- Logins:
  - a Codex block with no end waits for a recheck reading to lift it, as before;
  - two shares made in the same millisecond, or a share before the runner first wrote
    `.shared-newest.json` (an upgrade inside the 5-minute window), aren't ordered. Both
    need a lost answer as well.
- Shared memory:
  - a put that commits late, after a newer one, is open finding 5;
  - a put the backend refuses as `forbidden`, or an older backend's validator error,
    reaches sync as a plain error (`sync.ts` rewrites them), so the batch stays marked
    sent and goes again each pass. That's a retry, not a loss.
- Worktrees: a window that first opens within 2 s after git's writes still holds the
  folder. On Linux, where a below-Full session is one long window, that includes the
  thread's own session. Closing it means waiting about 2 s after every checkout whose
  `.threadbear` changed.

## Open findings (deferred by Mike, 5 Dec 2026)

Items 1–4, Login pools F4, Hibernate B3, and Worktrees F4 from the initial triage are now
fixed above. The remaining low-risk / rare edge cases were intentionally left as-is:

1. **Shared memory: a put that commits late, after a newer one** (low).
   - Across a handover, a put the old runner gave up on can still commit after a later
     one, leaving the older version in Convex.
   - Fix: a put generation, checked by `putMemoryFiles`. That is an API change.
     `put_fixedGen` holds, and `put_fixedLate` shows the gap.
   - Also found by reading: a transient read error on the main Mac sends `gone`; one
     refused batch stalls every batch after it; a lost manifest turns synced files into
     "there first".
2. **Commands and runner requests** ([notes](notes/commands-requests.md)).
   - A request claim can stay claimed for 7 days, until the prune, after a failed hand
     back or a stale reclaim. `docs/lifecycles.md` said it ended with the asking
     card's hour; it now says what happens.
   - Persisting claims naively double-starts. `requestsFixed` shows a fenced version.
   - A command taken by a process that the update then drains sits taken for 3 hours,
     and order is lost across that handover.
   - `relay:queueCommand` has no idempotency key, so a retried `send_message` after a
     lost answer is delivered twice.
3. **Login pools F2** (low).
   - F2: a restart forgets `ranDry`, so one turn is wasted on a login still out.
4. **Hibernate B1, B2, B4, B6** (low; [notes](notes/hibernate-wake.md)).
   - B4: a stale words answer applies to a newer ask.
   - B1: a turn can start on a sleep whose time passed before its timer fired.
   - B2: one thread that can't save stops every or-if-inbox-empties wake.
   - B6: "one at a time" lets the next sleeper wake when the first isn't in the Inbox.
5. **Worktrees F3 and F5** (low, each needs a hard crash).
   - F3: an unarchive during cleanup, then a crash, leaves a thread working in a spare.
   - F5: a crash between checkout and the `made` save leaks a slot.

## Accepted tradeoffs, confirmed unchanged

The models reach each of these, and each is the documented behaviour:

- Commands: a runner asleep past the 3-hour lapse still applies the command, and its
  late answer settles it, so the phone shows failed, then done.
- Runner requests: an unknown create keeps its claim for good, since the thread may
  exist.
- Schedules D: a run file that can't be written, plus a lost record, plus a restart,
  sends a slot twice.
- Schedules: missed slots collapse to one late run, and saves aren't retried.
- Hibernate:
  - two Macs' or-if-inbox-empties sleepers both wake;
  - the armed set is lost on a restart;
  - the relay refuses or-if-inbox-empties;
  - B5: a crash between a wake and its save wakes it again.
- Moves:
  - a cancel only works up to packing;
  - a claimed move has no timer;
  - a lost reply before the switch fails the move, safely.
- Login pools:
  - a turn starts where it is when the pool has nothing better;
  - a 30-minute retry when no reset is known;
  - cross-provider moves are handoffs.
- Shared memory:
  - followers trust what they pull from Convex;
  - a batch split across calls shows part of a pass until the next page.
- Worktrees:
  - holds fail closed;
  - the 2 s back-dating;
  - an unvouched main keeps an existing hold;
  - the scanner gaps Mike chose to keep (patch JavaScript may start programs).
