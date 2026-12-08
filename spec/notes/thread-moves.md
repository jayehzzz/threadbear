# Moving a thread between runners: model notes

Model: `spec/thread-moves.qnt` (Quint 0.35.0). Code as of commit 78cbf0b3e (4 Dec 2026); line
numbers are that commit's. The F1 fix (uncommitted) adds 4 lines to runner/src/moves.ts after
line 340 and 5 to runner/src/runner.ts after line 2648.
Paths: `convex/` is the backend, `runner/src/` the runner. "S" is the runner the thread
starts on, "T" the one it moves to, "owner" the main Mac's runner (the owner key).

## 1. The protocol as implemented

### State: what survives a restart

| Where | What | Persisted? |
|---|---|---|
| Convex `threadMoves` | state machine row: state, from/to, info, doneAsked, timers, updatedAt, chunks | yes |
| Convex `threads` | `runnerId`: where commands go, who may write the thread's rows | yes |
| Convex `threadClears` | clearing → awaitingOwner after a takeover that didn't fit one mutation (`convex/clearMachine.ts`) | yes |
| Convex `commands` | phone/web command queued for a `runnerId` (`convex/phone.ts:934-944, 1676-1685`) | yes |
| Runner disk | `threads/<id>/` (thread.json incl. `rec.queue`, events), `moves/<id>/placed.json` (T's staged copy), `moved/` (S's put-away copy, a week) | yes |
| Runner memory | `Moves.rows/working/again/done/ended/placed/retries` (`runner/src/moves.ts:401-422`), `rt.moving` (`runner.ts:515`), `MovePreviews` vouches (main.ts:2176) | **no** |

Nothing on S's disk records that a thread was packed (`packForMove`,
`runner/src/runner/moves.ts:885-925`, only saves thread.json and reads the tree).

### Backend transitions (`convex/moveMachine.ts:57-122`, `convex/moves.ts`)

| From | Event (caller) | To | Guard / effect | Code |
|---|---|---|---|---|
| none | START (owner, `startMove`) | asking | T online (183), no move of the thread going (184-186), thread not already on T (171) | moves.ts:154-195 |
| asking | DESCRIBE (S, `moveInfo`) | asking | info set, ask timer restarts | moves.ts:270-282; machine 65 |
| asking | READY (T, `moveReady`) | ready | guard `described` | moves.ts:287-302; machine 66 |
| ready | FREEZE (S, `moveFrozen`) | packing | S's thread idle (checked by S) | moves.ts:305-316; machine 76 |
| packing | PACK (S, `movePacked`) | unpacking | chunks recorded | moves.ts:343-373; machine 87 |
| unpacking | CLAIM (T, `moveClaim`) | claimed | guard `stillOnSource` (threads.runnerId == from), effect `switchThread`: runnerId := T, rehome job | moves.ts:429-463; machine 97-100 |
| unpacking | CLAIM | failed (sourceLost) | thread not on S | machine 101 |
| claimed | DONE (T, `moveDone`) | claimed | doneAsked := true | moves.ts:471-483; machine 108 |
| claimed | REHOMED (rehomeRows) | done / handedOver | done if doneAsked | moves.ts:612-706; machine 109-112 |
| handedOver | DONE (T) | done | | machine 117 |
| asking/ready/packing | CANCEL (owner) | cancelled | not from unpacking on | moves.ts:198-208 |
| asking..unpacking | FAIL (`moveFailed`) | failed | null on failed/cancelled, conflict once claimed | moves.ts:486-498 |
| asking | NO_ANSWER timer | failed | MOVE_ASK_MS | machine 63, 69 |
| ready | WAITED_TOO_LONG timer | failed | MOVE_READY_MS | machine 74, 80 |
| ready | SOURCE_GONE (expireMoves) | failed | S unseen MOVE_READY_OFFLINE_MS | moves.ts:723-734 |
| packing/unpacking | TOO_SLOW timer | failed | MOVE_FROZEN_MS from freeze | machine 85, 90, 95, 102 |
| claimed+doneAsked | expireMoves | (same) | rows re-sent if stuck REHOME_STUCK_MS | moves.ts:740-744 |

### Runner steps (`runner/src/moves.ts`)

`update()` (471-478) drops non-ended rows of moves in `ended`, then calls
`void this.step(r)` for every row, oldest first (`moves:moves` sorts by createdAt,
convex/moves.ts:231). `step()` (480-539): key `moveId:state` once only; ENDED rows add to
`ended`; on error a `claimed` row or an `unpacking` row already placed is retried
(518-521); otherwise the move is added to `ended`, `moveFailed` is sent with its result
ignored (523-531), and the key is done.

- S asking (579-586): describe, setMoving(asking), `moveInfo`.
- S ready (587-595): setMoving(ready); if not idle (`moveIdle`, runner/moves.ts:822-828), Waiting and look again; else `moveFrozen`.
- S packing (596-620): setMoving(packing), `host.pack` (releases the CLI, reads thread.json), upload chunks, `movePacked`.
- S unpacking/claimed (621-624): setMoving only (synchronous, inside `update()`).
- S done (625-629): if the thread is here and this is its latest switched move, `putAwayMoved` (runner/moves.ts:930-943) moves the folder to `moved/`.
- S failed/cancelled (630-646): setMoving(failed/cancelled) unless another move of the thread is going; cleared after FAILED_SHOWN_MS (1 min, moves.ts:399).
- T asking (653-661): plan, check the owner's vouch (729-736), `moveReady`.
- T unpacking (662-708): place (runner/moves.ts:1059-1206) unless placed already (`movePlaced` 1219-1230), then `moveClaim`.
- T claimed (711-714): `adoptMoved` (runner/moves.ts:1233-1316, which keeps an existing live copy if `dest` exists, 1274-1287), then `moveDone`.
- T failed/cancelled (715-718): `discardMove` (runner/moves.ts:1318-1331).

### Freezing, queueing, routing

- `rt.moving` freezes a thread unless none/failed/cancelled (`movingFreezes`). `runner.send` queues while frozen and never refuses (runner.ts:2851-2864). setMoving kicks the queue on unfreeze (runner/moves.ts:811-818).
- Schedules: `frozenForMove` holds runs from ready to done; `refusePacked` refuses new schedules from packing on (schedules.ts:1156-1169). Nothing like `refusePacked` exists for messages.
- Phone and web commands are queued for `threads.runnerId`; `takeCommand` fails them THREAD_ELSEWHERE when the row names another runner (convex/sync.ts:3598-3616), else the runner applies `send` (runner/src/sync.ts:6177-6189) and the command finishes done.
- The desktop composer locks while a thread moves (features/remote-threads.feature, around 299-307); iOS and web have no lock.
- Ownership: the owner key's `upsertThreads` treats a row naming another runner as a transfer: `clearThread(…, 'moving')` wipes the mirrored rows and the row becomes the writer's (convex/sync.ts:1218-1227). The only guard is the runner's `movedAway` filter (runner/src/sync.ts:4534, 4552; main.ts:1265 → `Moves.gone`, moves.ts:450-453), which depends on S having heard the claimed/done row.

### Timers

| Name | Value | Where | Model |
|---|---|---|---|
| MOVE_ASK_MS | 10 min | moveStates.ts:13 | ASK_T = 2 ticks |
| MOVE_FROZEN_MS | 30 min | moveStates.ts:14 | FROZEN_T = 6 |
| MOVE_READY_MS | 12 h | moveStates.ts:15 | READY_T (scaled, > FROZEN_T) |
| MOVE_READY_OFFLINE_MS | 10 min | moves.ts:42 | OFFLINE_T = 2 |
| REHOME_STUCK_MS | 10 min | moves.ts:65 | STUCK_T = 2 |
| MOVE_LISTED_MS | 24 h | moves.ts:43, 218 | `Unlist` (any time once nothing refreshes the row) |
| FAILED_SHOWN_MS | 1 min | runner moves.ts:399 | folded: failed/cancelled unfreeze at once |
| CLEANUP_WAIT_MS | 10 min | handovers.ts:28 | put-away is a separate, late step |
| Moves look-again | 30 s | main.ts:2242 | steps are separate actions, any delay |

1 tick = 5 minutes; the clock stops at MAX_T.

## 2. The model

- One thread; runners S and T; owner key S, T or a third Mac O (picked at init); up to two moves (the second from wherever the first left it, so moving back is covered); NMSG messages.
- Convex mutations are atomic; each runner call has an outcome `ok`, `lost` (committed, answer lost) or `notSent`. `moveFailed`'s outcome is ignored as in the code.
- `Hear(r)` delivers a whole `moves:moves` snapshot and runs the synchronous part of S's steps (unpacking/claimed/failed/cancelled set `moving` before any await), oldest move first. Other steps are separate actions with any delay.
- Faults: lost/unsent calls, failed place or put-away, crash/restart (memory lost, disk kept), lagging subscriptions, late timers, rows dropping out of the day's list (`Unlist`), user cancel/send at any time, owner sync writes at any time. `MAX_FAULTS` caps crashes plus bad outcomes per run.
- Simulation aids: `stepFocus`, `stepRestartRace`, `stepAsleep`, `stepLongAway`. Each takes only actions `step` takes, with extra guards, so their traces are real model traces.
- `FIX` variants (modules `threadMovesFixed*`): (1) refuse messages from packing on, as built (runner.send, `movingPacked`); (1b, proposed for F3) S keeps `rt.moving` on disk, so a restarted runner has it from load; (2) the backend refuses an owner takeover of a thread whose latest switched move took it from the writer; (3) a failing step marks the move ended, and S unfreezes, only once moveFailed was accepted; (4) a runner still holding a moving thread asks for its move by id, not only from the day's list.

## 3. Invariants

| Name | Says | Why it should hold |
|---|---|---|
| inv_NoSplitBrainTurns | never a turn on S and T at once | the moves protocol doc says exactly one runner has it at a time |
| inv_NoTurnOffHolder | a turn runs only on the rightful holder, never on S once packed | work done after the pack can't reach T |
| inv_NoTwoActiveCopies | never two live, unfrozen copies | either could start a turn |
| inv_NoLostMessage | no accepted message is put away with S's copy | the phone shows it delivered |
| inv_AcceptedReachHolder | every accepted message is in the holder's copy or the bundle it staged | moves.md:169 "go in its queue, which moves with it" |
| inv_ConvexOwnerIsHolder | threads.runnerId is the rightful holder | commands and writes route by it |
| inv_MirrorIntact | no takeover cleared a moved thread's rows | the mirror is what the phone and web read |
| inv_AdoptOnlySwitched / inv_DoneOnlyAfterAdopt | T adopts only after the switch; done only after T adopted | |
| inv_HolderHasThread | the rightful holder has the thread, live or staged | |
| inv_NotFrozenForGood | no live thread frozen with no move going and nothing left to hear or step | |
| inv_NoStaleAdopt | adopt never keeps an older live copy over the moved one | |

Witnesses (`witness_*`) check reachability: every phase, done, moved back, expired,
source gone, too slow after place, cancelled, done/claim retried, handed over, a message
moved, source restart mid-move, a second move.

## 4. Results (local, small)

Typecheck clean. Before the coordinator's limit, up to 2000 samples × 60-80 steps; after it, 200 × 25.

- `threadMovesHappy` (no faults): AcceptedReachHolder, ConvexOwnerIsHolder and MirrorIntact are violated. With `stepFocus`, NoLostMessage is violated too. Every other invariant holds. Ready, Packing, Unpacking, Claimed, Done, Expired, HandedOver and MessageMoved are reached.
- `threadMovesCrash`:
  - With `step`: AcceptedReachHolder is violated; Done and SourceRestartMidMove are reached.
  - With `stepRestartRace`: NoTwoActiveCopies, NoTurnOffHolder and NoSplitBrainTurns are violated.
- `threadMovesFixedCrash` with `stepRestartRace`: all of the above hold, and so do NoLostMessage, AcceptedReachHolder, HolderHasThread and NotFrozenForGood.
- `threadMovesLossy`: every invariant checked holds. DoneRetried is reached with `stepFocus`. ClaimRetried was not reached locally.
- `threadMovesAway`: Cancelled and SecondMove are reached. With `stepAsleep`, NotFrozenForGood is violated; `threadMovesFixed` with `stepAsleep` holds.
- `threadMovesMain` with `stepLongAway`: NoTwoActiveCopies and ConvexOwnerIsHolder are violated. `threadMovesFixed` with `stepLongAway` holds.
- An artifact was found and removed. Early versions ran S's failed/cancelled step as a separate, delayable action. That let an old failed move unfreeze S after a later move's done. In the code that step runs inside `update()` (it has no await), so it now runs inside `Hear`.

## 5. Findings

**F1. A message accepted after the pack is lost (real; medium-high: silent loss, common path).**
This is the same path another agent found from the commands side.

Trace (`threadMovesHappy`, `stepFocus`):
1. StartMove, then the asking and ready steps.
2. S_Packing commits PACK with bundle {2} (`movePacked`, convex/moves.ts:343-373; S read thread.json in `packForMove`).
3. PhoneSend(1), then TakeCommand(S, 1). `threads.runnerId` is still S, so `takeCommand` passes (convex/sync.ts:3604-3616). `send` queues because the thread is frozen (runner.ts:2851), and the command finishes done.
4. T_Place and T_Claim (`switchThread`, moves.ts:446-463). RehomeRun, then T_Adopt with bundle {2}.
5. S_Done: `putAwayMoved` moves S's folder, message 1 in it, to `moved/` (runner/moves.ts:930-943).

Messages from S's own app, an agent's `send_message`, or another runner's relay go the same way.

Contradicts:
- moves.md:169;
- the move_thread error (threadbear-mcp.ts:2978): "Send the message after: it waits and moves with the thread".

The scheduler already guards this case (schedules.ts:1156-1169).

**Fixed (b), 4 Dec 2026, uncommitted.** `runner.send` throws `busy` once `rt.moving` is packing, unpacking, claimed or done (`movingPacked`, runner/src/moves.ts; the check is in runner/src/runner.ts `send`, after the draining check). The test is `move-runner.test.ts`, "a message for a thread packed to move is refused, not queued where the bundle has gone without it". A phone command now finishes failed with the note instead of vanishing. The protocol doc's "Freezing" paragraph says so.

The boundary: S sets `packing` before `host.pack` reads thread.json (moves.ts:597-599), and a pack is never redone within a step. A failed pack fails the move, which unfreezes S. After a restart in packing, the step packs again and reads the queue again. So a message is either in the queue the pack reads, or refused, never neither. Messages sent between `setMoving(packing)` and the read (while `rt.closing` settles) are refused although they would have fit: safe, and a matter of seconds.

Paths covered by the one check in `send`:
- phone and web commands (runner/src/sync.ts:6178-6186, host.send → handover.ts:1243 → runner.send);
- the app's `threads.send`;
- agents' `send_message` and relays from other runners;
- `sendScheduled` (runner.ts:2638): already held by `frozenForMove`, and a race into packing now comes back `busy`, which the scheduler retries (schedules.ts:2386-2389);
- buttons, plan go-ahead, mail, PR watch, stuck jobs, app restarts, restart resume.

Not covered: the runner's own notes through `sendTo` (network carry-on, hibernation wakes, nested reports, lapsed cards, CI runs, stopped work, unread shells). They could still queue on a packed thread and be lost as before. Most need a turn or a wait that `moveIdle` rules out before the freeze. `kickQueue` adds nothing: it only starts what's queued, and does nothing while frozen.

Still open, as polish: add (a) so phone messages don't fail:
- `takeCommand` leaves a thread's commands pending while its move is packing, unpacking, claimed or handedOver;
- `switchThread` repoints them to T;
- T must still hold them until it has adopted. Before that, `send` throws "no thread" and the command fails.

(c), forwarding at done, is the most fragile. S may be gone, the order against T's own queue is unclear, and duplicates are possible.

The model's FIX (1) is (b); with it, NoLostMessage and AcceptedReachHolder hold.

**F2. The owner key's sync takes a moved thread back (real; high impact, narrow window).**
This needs S to be the main Mac.

Trace (`threadMovesHappy`):
1. T_Claim: runnerId := T.
2. S's sync flushes the thread. S hasn't heard `claimed` yet, so `gone()` is false and the `movedAway` filter (runner/src/sync.ts:4552) lets the write through.
3. `upsertThreads` sees a transfer (convex/sync.ts:1218-1227). `clearThread` wipes the mirrored rows and the row goes back to S, or `threadClears` goes clearing → awaitingOwner.
4. `rehomeRows` sees the thread isn't T's and sends REHOMED (moves.ts:628-631). The move ends done, and S puts its copy away.

Result: the row says S, which no longer has the thread. Phone commands fail. T's writes are forbidden (mayWrite) and dropped one row at a time (runner/src/sync.ts:3343-3369).

What widens the window:
- a stale WebSocket while HTTP posts work;
- a lost `movePacked` reply, which puts the move in S's `ended`, so `update()` filters out the claimed row and `gone()` stays false until done;
- F3 and F4.

Fix (FIX 2): the backend refuses an owner transfer when the thread's latest switched move went from the writer to the row's runner.

**F3. The window after S restarts (real; medium: split-brain and lost work).**
`rt.moving` and `Moves` are memory only. After a restart S's copy is live and unfrozen until the first `moves:moves` snapshot. `scheduler.start()` (main.ts:840) and the commands subscription don't wait for `moves.start()` (main.ts:2475).

Trace (`stepRestartRace`):
1. S packs, then crashes and restarts.
2. TakeCommand(S, 2) starts a turn on S (runnerId is still S); the queued message 1 runs too.
3. T places, claims and adopts, then kicks its queue, so message 1 runs on T as well.

That gives NoSplitBrainTurns, NoTurnOffHolder and NoTwoActiveCopies. After the claim, schedules (`frozenForMove` reads `rt.moving`) and the owner's first sync flush (F2) hit the same window.

Fix: S keeps `rt.moving` on disk, so a restarted runner has it from load (section 8; FIX 1b in the model).

**F4. S away for more than a day once packed (real; low-medium).**
The rows drop out of `moves:moves` after MOVE_LISTED_MS (convex/moves.ts:218).

Trace (`stepLongAway`):
1. S packs and goes down.
2. T claims, adopts and finishes.
3. The row is unlisted, then S restarts.
4. S never hears `done`. Its copy stays live and unfrozen (NoTwoActiveCopies). If S is the owner, its flush takes the row back (ConvexOwnerIsHolder; F2 with no race at all).

The same unlisting leaves T, down for a day after its claim, never adopting. The move never ends, since claimed has no timer.

Fix (FIX 4): S records "packed for move X" on disk. A runner holding a moving thread asks for that move by id. `moves:moves` lists unended moves whatever their age.

**F5. Frozen for good after missing a move's end (real; low, a restart clears it).**
Trace (`stepAsleep`):
1. S described or froze the thread, then its Mac slept.
2. The move failed (NO_ANSWER or SOURCE_GONE) and its row was unlisted before S woke.
3. S's `rt.moving` stays asking or ready.

The same happens via `lookAgain`, where `moveFrozen` hits a failed move and the error path never unfreezes. Messages and schedules wait until the next runner restart.

Fix: FIX 4, plus FIX 3 (unfreeze when `moveFailed` is answered null or ok).

**F6. A put-away that throws leaves a stale live copy (by reading; low).**
The model can express it (S_Done with `putAwayOk` false, inv_NoStaleAdopt), but no local simulation hit it.

`putAwayMoved`'s rename failing (e.g. EBUSY on Windows) is caught and the key is marked done (moves.ts:523-531). The folder stays in `threads/` and loads again at restart: unfrozen, and S's sync can take the row (F2).

If the thread is later moved back to S, `adoptMoved` finds `dest` and keeps it (runner/moves.ts:1274-1287, a branch meant for a crash after adopt). The bundle from T is dropped, losing T's work.

Fix: S's done step retries the put-away rather than giving up. `adoptMoved` replaces a `dest` that isn't this move's own placing.

## 6. Accepted tradeoffs (by design, cited)

- An owner-key T that restarts between start and take fails the move: vouches are memory only (moves.md:157-158; main.ts:2176).
- A lost reply before the switch fails the move. That's safe: the thread stays on S (moves.ts:523-531).
- A cancel only works up to packing (machine 67, 77, 88). From unpacking on, only TOO_SLOW ends a move.
- A claimed move has no timer: T retries adopt/done forever rather than fail after the switch (moves.ts:507-521).

## 7. Concerns ruled out

- **Cancel racing claim.** CANCEL isn't accepted in unpacking or later.
- **A retried moveDone after a fail.** A claimed move can't fail.
- **expireMoves failing an adopted move.** SOURCE_GONE applies to ready only. TOO_SLOW timers end when the move leaves unpacking.
- **A second move during the rehome.** `startMove` refuses while one is going, and handedOver counts as going.

A second move during S's late put-away is F6.
