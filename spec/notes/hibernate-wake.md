# Hibernation and wake-ups: a Quint model

Model: `spec/hibernate-wake.qnt`. Code as of commit 78cbf0b3e (4 Dec 2026).
Paths are under `runner/src/` unless said. "hb" is `runner/hibernation.ts`.

The question: can a hibernating thread wake the wrong way (archived, the
wrong thread, twice, never, while a turn runs), or race a turn, a message,
an archive or a restart into a bad state?

## 1. What is modelled

N threads on R runner processes (`OWNER`). Each runner holds its threads'
records in memory and saves them to thread.json at its flush. A thread is
parked (place.ts) in the inbox, snoozed with a sleep, or archived, and a
sleep can go on inside the archive.

| Model sleep | Code (place.ts `SleepFor`) | Set by |
|---|---|---|
| `time` | `time` | Mike's snooze (runner.ts:5491-5515) |
| `timeOrEmpty` | `time` + `orInboxEmpty` | Mike's snooze with `wakeOnEmptyInbox` (hb:978-981) |
| `agentTime` | `time`, `by: 'agent'` | end_turn snooze (runner.ts:4682-4713) |
| `restart` | `restart` | Mike or end_turn "restart" |
| `wordsPending` | `words`, `pending: true` | hibernateWhen before the model answers (hb:90) |
| `words` | `words` (topic and/or time) | the answer (hb:135) or a local parse (hb:64-79) |
| `threads` | `threads` (waitingOn) | end_turn waitFor (hb:279-324), one day by default (hb:40) |
| `app` | `app` | wait_for_app_restart then needs nothing (runner.ts:4387, 4536-4540) |

## 2. State

Persisted (survives a restart, lost back to the last save by a crash):

- thread.json: `snoozedUntil`, `snoozedAt`, `wakeOnEmptyInbox`, `wakeWhen`
  (`said`, `pending`, `topic`, `by`), `waitingOn` (with `done`),
  `snoozedByAgent`, `archivedAt`, `queue`, `finished`, `forceUnread`,
  `wakeNews` (with `check`), `lateChecks`, `status`. Saved at the deferred
  flush (runner.ts:6536-6609); a failed save stays dirty and retries every
  `SAVE_RETRY_MS` = 5 s (timings.ts:33).
- The event log: appended synchronously (store.ts `append`), so "Woke up"
  notes and messages are on disk before the record that explains them.
- app-restart.json: the threads waiting to hear the app restarted
  (app-restarts.ts:54). Outlives every sleep.

Memory only (lost by any restart):

- `inboxWatch` (armed set, `emptySince`) and `inboxTimer` (runner.ts:1038; hb:938-974).
- `snoozeTimer` (hb:899-933), the running turn (`rt.turn`), the in-flight
  hibernateWhen model call (hb:97-100), the dirty sets, `holdWaits` (main.ts:692 to 2538).
- `schedulesFor` (main.ts:842) and `inboxElsewhere` (main.ts:1277-1284):
  until both are set, the Inbox count is undefined (hb:986-998).

The model mirrors this split: `th[t].rec` (memory) and `disk[t]`; `procs[r]`
(phase, schedulesIn, armed, emptySince, inboxTimerAt, dirty, seenElsewhere);
`appWatch` (a file); turns and `inflight` calls are memory.

## 3. Transitions

| Action | Code | What it does |
|---|---|---|
| Tick | | Time passes (1 tick = 5 s for the settle). Disabled while a flush is pending or a due timer is more than LATE ticks overdue. |
| Flush(r) | runner.ts:6560-6609 | Saves dirty records; a failing one stays dirty (6584-6593); then checkInboxEmpty (6608). |
| checkIE (helper) | hb:938-974, inbox-empty.ts:51-74 | Cancels the settle timer (946-947); no sleepers: reset (949-952); anything dirty: return (955); count undefined: nothing; count > 0: arm all; 0: settle 10 s, then wake the oldest armed. |
| InboxTimerFires(r) | hb:972 | The settle recheck. |
| Mirror(r) | main.ts:1249-1253 | Other runners' rows change; look again. |
| SchedulesLoad, Listen | main.ts:842, 2538-2542 | Startup: schedules in; `holdWaits` off, reconcileWaits, armSnoozeTimer. |
| Restart(r, crash) | runner.ts:1206-1277, 1740-1798 | Crash: memory back to disk. Planned: saved first. Turns cut (`stopped`); a queue kept only by a sleeping or archived thread (1772); `restart` sleeps and pending words wake (1254-1260, place.ts:250-261); watch and timers start empty. |
| TimerFires(t) | hb:899-933, 1024-1082, 1090-1139 | Plain wake; Mike's words at their latest time wake with the note; its agent's get a check (wakeToCheck, hb:226-268). Held while starting for checks (914) and agent snoozes (918). |
| MikeSnooze / MikeUnsnooze | runner.ts:5491-5515, 5577-5582; place.ts:270-280 | Snooze (stops a running turn); unsnooze, then kick the queue if in the inbox. |
| MikeArchive / MikeUnarchive | runner.ts:5520-5553, 5577; place.ts:334-346 | The sleep goes on inside the archive; waits reconciled. |
| MikeWords(t) | hb:52-101 | Local parse, or hibernate at once with words pending and ask the model. |
| MikeMessage / OtherMessage | runner.ts:2669-2880 | Clears `finished`, ends any sleep or archive (2766), steers (2843), queues (2852) or starts (2878). |
| TurnEnds(t, end) | runner.ts:4369-4416, 4470-4540, 4568-4588, 4682-4771, 4868-4891 | `away` = completed, needs nothing, nothing queued. Archive, waitFor, snooze (time, restart, words), forApp; markFinished (4477) then reconcileWaits; a check that ends awake is unread. |
| WordsAnswer(t, c) | hb:101-142, runner.ts:4696-4726 | The model answers. Line 105 refuses it unless a pending ask with the same `said` is there; an error parks wordsFailed (109-117). The agent's failure says "Not hibernated" (4698). |
| LibrarianHears(t) | hb:164-206 | Mike's topic wakes it (173); its agent's gets a check (180-205). |
| AppTells(t) | app-restarts.ts:239-337 | Off the list; archived: note only (321-330); else a runner message (332), which ends any sleep. |
| SaveFault(t) | | A thread.json save starts or stops failing. |
| reconcile (helper) | hb:520-555, 697-747 | A sleeping waiter whose thread here finished (548) or was archived (549) is woken (739) and sent the replies (745). |

## 4. Timers

| Timer | Value | Code |
|---|---|---|
| Inbox settle | `SETTLE_MS` 10 s | inbox-empty.ts:33, hb:972 |
| Failed inbox-empty wake retry | 60 s | hb:969 |
| Snooze timer | to the next time, at most 1 h | hb:931 |
| Held check / held agent snooze | 60 s | hb:914, 918 |
| Failed wakeAtTime | 1 h | hb:926 |
| Failed save retry | 5 s | timings.ts:33, runner.ts:6606 |
| waitFor default latest | 1 day | hb:40 |
| App watch carries on | 1 day, then note only | app-restarts.ts:57, 323 |
| Late checks in a row | 3 | wake-when.ts:404 |

The model: SETTLE = 2 ticks, snooze times are abstract later ticks, and a
due timer fires within LATE = 1 tick.

## 5. Faults

- Crash: memory lost, disk as last flushed (`CRASHES`, main1, tlc1).
- Planned restart: saves first, then the same start (all variants, at most 2).
- Failing saves (`SAVE_FAULTS`, main1_disk).
- Late timers (LATE), messages and model answers at any point, turns ending
  any way (`ENDS`), two runners hearing each other late (main2).

## 6. Invariants

Hold everywhere (`inv_Core`):

- **inv_ArchivedWakeQuiet**: a sleep ending in the archive leaves it there,
  starts no turn, sets no unread mark (hb:1099-1104), except a message,
  which brings it back by design.
- **inv_NoTurnStartAway**: a turn starts only on a thread in the inbox by
  `placeBucket`. Holds because every kickQueue caller checks the bucket
  (runner.ts:2932, 4889, 5577, 6208) and a message parks first (2766).
- **inv_AgentSleepHidesNoMikeMessage**: an agent's own sleep never holds a
  message of Mike's in the queue: `away` needs an empty queue (4369), and a
  message ends the sleep.
- **inv_NoMissedWaitWake**: a waiter whose thread here finished or was
  archived is never left asleep on a listening runner. Holds because
  markFinished, archive, unarchive, waitOn itself and Listen all reconcile.
- **inv_NoOrphanWordsPending**: words pending with no model call after them
  only on a runner that hasn't finished starting (start wakes them,
  place.ts:250-261).
- **inv_CheckNotSilent**: a quiet check never leaves the thread with nothing
  to show (no turn, nothing queued, not unread, not stopped), unless Mike
  has acted on it since.
- **inv_TimedSleepEnds**: a due sleep ends within LATE ticks of its time,
  or of the runner listening when a start held it.

Findings (expected to fail, see section 7): inv_WakeMatchesSleep,
inv_NoDoubleWake, inv_NoTurnStartBeforeWake, inv_NoStaleWordsAnswer,
inv_NoMisleadingNote, inv_IEWakesWhenEmpty (main1_disk),
inv_IEWakesWhenEmptyAcrossRestarts, inv_OneIEWakePerRunner,
inv_OneIEWakeGlobal (main2).

Witnesses, all reached: InboxEmptyWake, WaitsWake, TopicCheck, LateCheck,
RestartWake, MessageWakesSleeper, AppRestartWake, ArchivedQuietWake,
WordsAnswered, CheckTurn, TwoInboxEmptyWoken, Crash, StaleErrorWakes.

## 7. Findings

### B3. An app-restart watch cuts a later sleep short (real, low to medium)

The watch in app-restart.json is dropped only by `tell`, a new `watch` or
a hello for a thread that's gone (app-restarts.ts:135, 292, 311). Nothing
drops it when the thread wakes some other way or sleeps for something else,
and `tell` sends a runner message (332), which ends any sleep
(runner.ts:2766). The common path: an agent ends with needs "you" asking
Mike to restart the app, which sets a watch (threadbear-mcp.ts:2062-2063).
Mike hibernates the thread until tomorrow. The desktop app restarts onto a
newer build (it follows main by itself), and the thread wakes and starts a
turn hours early.

Trace (main1, `--step=stepApp`, inv_WakeMatchesSleep): MikeMessage(0);
TurnEnds(0, "app") (watch set, `app` sleep); Flush; MikeSnooze(0, time,
8); Flush; AppTells(0): wake cause appRestart ends Mike's `time` sleep,
turn starts.

Fix: drop or hold the watch when the thread takes another sleep (Mike's
snooze, a waitFor, words); or in `tell`, note only when the thread
hibernates for something other than `app`, as it does for archived ones.

### B4. A stale words answer applies to a newer ask (real, low)

hb:105 refuses an answer only if no ask is pending with the same `said`.
It doesn't know which call asked. An agent that snoozes in words, is woken
by a message and snoozes again with the same words (as a late check tells
it to) has two calls out. The first answer applies to the second ask; the
second is then refused, and the agent's catch writes "Not hibernated, as
the agent was asked to: The thread was woken or put away again while this
was worked out" (runner.ts:4698) on a thread that is hibernating. Worse,
if the first call fails (no pool room), hb:109-117 parks `wordsFailed`
and ends the second ask's sleep: the thread lands in the inbox, quietly
(unread only after a check), and the second answer is refused too. The
same check ignores `by`, so a call of Mike's can turn an agent's wait into
his own (no check at its latest time), or the other way round.

Trace (main1, `--step=stepWords`): MikeMessage(0); TurnEnds(0, words)
(call 0); Flush; MikeMessage(0) (wakes it); TurnEnds(0, words) (call 1);
WordsAnswer(call 0) applies to ask 1 (inv_NoStaleWordsAnswer); then
WordsAnswer(call 1) is refused and the note is written
(inv_NoMisleadingNote). With an error first: witness_StaleErrorWakes.

Fix: give the ask an id (`wakeWhen.askId`) and compare it, not `said`.

### B1. A turn starts on a sleep whose time passed before its timer fired (real, low)

kickQueue doesn't look at the place (runner.ts:6230-6300); its callers
check `placeBucket`, which counts a sleep whose time has passed as inbox
(place.ts:239-243). In the gap before the timer fires (a busy or sleeping
Mac, or up to minutes while a start holds a check, hb:910-918) an unarchive,
an unsnooze of another kind, a turn ending (4889) or a start (1272) can
start what's queued while the place is still snoozed. The timer then wakes
it mid-turn (hb:1028): "Woke up" and an unread mark on a running thread,
and for its agent's wait the check is skipped.

Trace (main1_planned, `--step=stepEarly`, inv_NoTurnStartBeforeWake):
MikeMessage(0); OtherMessage(0) (queued); MikeSnooze(0, time, 1) mid-turn;
TurnEnds (interrupted, queue kept); Flush; Tick to 1; MikeArchive(0);
Flush; MikeUnarchive(0): turn starts with the place `snoozed/time`.

Fix: wake (wakeAtTime) a thread whose time has passed before kicking it,
or have kickQueue's callers use the place.

### B2. One thread that can't save stops every inbox-empty wake (real, low)

flush keeps a failed record dirty (runner.ts:6584-6593), and
checkInboxEmpty returns while anything is dirty (hb:955), after cancelling
the settle timer (946). So while one thread.json keeps failing (THREADBEAR-9
was one), no or-inbox-empty sleeper on that runner wakes on the Inbox
emptying; they wait for their time. Sentry hears the save error once.

Trace (main1_disk, `--step=stepIEDisk`, inv_IEWakesWhenEmpty): MikeSnooze(0,
timeOrEmpty, 8); Flush (armed); MikeArchive(1); SaveFault(2);
MikeArchive(2); Flush (2 stays dirty); Ticks; Flush, Flush: no settle
timer while 2 can't save.

Fix: skip the look only for records still waiting for their first try
(not `rt.saveRetry` ones), or count from fresh summaries.

### B6. "One at a time" lets the next wake when the first isn't in the Inbox (by design, low)

inboxStep assumes the woken thread lands in the Inbox (inbox-empty.ts:24-25,
64). A starred one (its own section, hb:993) or one that starts a queued
message ('working') doesn't, so the next armed sleeper wakes 10 s later,
and so on.

Traces: main1_starred `--step=stepIETwo`, and main1 `--step=stepIEQueue`
(a schedule's message queued behind Mike's turn, Mike hibernates it
mid-turn, the queue is kept, runner.ts:4888, and the wake starts it), both
on inv_OneIEWakePerRunner.

### B5. A crash between a wake and its save wakes it again (accepted, low)

The "Woke up" note is appended at once; the record that says it woke is
saved at the deferred flush (runner.ts:6542). A crash in that gap leaves
it snoozed on disk with its time passed, and the next start wakes it again:
a second note, a second check turn, or a second deliverWaits message.
Planned restarts flush first. Trace (main1, `--step=stepCrash`,
inv_NoDoubleWake): MikeSnooze(0, time, 1); Flush; Tick; TimerFires(0);
Crash; SchedulesLoad; TimerFires(0) again.

## 8. Accepted tradeoffs (by the docs)

- The armed set is memory only: a restart inside the 10 s settle (or with
  the Inbox already empty) leaves the sleeper waiting for the Inbox to fill
  and empty again, or its time (inbox-empty.ts:28-29; hibernation.md:146-150).
  inv_IEWakesWhenEmptyAcrossRestarts fails this way (main1,
  `--step=stepIERestart`).
- Two Macs both wake a thread as the Inbox empties: no shared claim
  (hibernation.md:155-157). inv_OneIEWakeGlobal (main2, `--step=stepTwoMacs`).
- Or-if-inbox-empties is refused through another runner (relay.ts:2027;
  hibernation.md:163-165). Not modelled.
- A check due while starting, draining or refusing waits (hb:905-918;
  hibernation.md:84-87). inv_TimedSleepEnds counts from listening.
- A restart wakes a thread whose words were still pending (place.ts:250-261;
  hibernation.md:119-120).
- Re-snoozing an armed sleeper keeps it armed (the set is by id,
  inbox-empty.ts:54), so its new sleep can wake without the Inbox filling.
  Seen in the witness trace; the doc's rule is about threads put away from
  the Inbox, so this reads as intended.

## 9. Left out

One wait per waiter, on a thread of the same runner; a queue as two flags
(Mike's, automatic) and a kick that takes all of it as one turn; lab
reviews, pools, limits, ceilings and withholding (`underCeiling`), quiet
wakes for schedules (`quietWake`), late-check counting (`lateChecks`,
LATE_CHECKS_MAX), the librarian's `wakeChecked` dedupe and its async
`shown` check, moves and handovers (`draining`, `refusing`, `adopted`),
`release` sleeps, `waitingForRoom`, coordinators, and the resume of a turn
cut by a restart (restart.ts; the model treats `stopped` as showing).
`convex/wakes.ts` is a display row for scheduled runs on the website and
decides no wakes.

## 10. Simulation log

All with `taskpolicy -b`, `--n-threads=4`, Quint 0.35.0, rust backend.

| Main | Step | Checked | Samples x steps | Result |
|---|---|---|---|---|
| main1_planned | step | inv_Core + NoDoubleWake | 100 x 30 | ok (5:43) |
| main1 | step | inv_Core | 50 x 30 | ok (2:00) |
| main1_planned | stepWaits, stepTopic, stepLate | inv_Core + WakeMatchesSleep, NoDoubleWake, NoTurnStartBeforeWake | 1000 x 25 | ok |
| main1 | stepWaits, stepApp, stepCrash, stepIE, stepLate, stepEarly, stepWords | inv_Core | 1000 x 25 | ok |
| main1_disk | stepIE | inv_Core | 1000 x 25 | ok |
| main2 | stepTwoMacs | inv_Core, inv_IEWakesWhenEmpty | 1000 x 25 | ok |
| tlc1 | stepWaits, stepTopic | inv_Core | 1000 x 25 | ok |
| main1 | stepIE | inv_IEWakesWhenEmpty | 1000 x 25 | ok |
| main1 | stepWords | inv_NoStaleWordsAnswer, inv_NoMisleadingNote, witness_StaleErrorWakes | | violated (B4) |
| main1 | stepApp | inv_WakeMatchesSleep | | violated (B3) |
| main1 | stepCrash, stepWaits | inv_NoDoubleWake | | violated (B5) |
| main1_planned | stepEarly | inv_NoTurnStartBeforeWake | | violated (B1) |
| main1_disk | stepIEDisk | inv_IEWakesWhenEmpty | | violated (B2) |
| main1 | stepIERestart | inv_IEWakesWhenEmptyAcrossRestarts | | violated (accepted) |
| main1 / main1_starred | stepIEQueue / stepIETwo | inv_OneIEWakePerRunner | | violated (B6) |
| main2 | stepTwoMacs | inv_OneIEWakeGlobal | | violated (accepted) |

Artifacts found and fixed in the model on the way: the settle-time count
read live state instead of the cached waitState (now by place);
inv_TimedSleepEnds counted a held check from its time rather than from
listening (`listenedAt`); a turn already running counted as one started by
an archived wake (`postTurn`); inv_CheckNotSilent fired after Mike himself
acted on the thread (`mikeTouched`).

## 11. Checks to run elsewhere

Not on Mike's Mac. `Q=quint`, file `spec/hibernate-wake.qnt`. CORE is
`inv_ArchivedWakeQuiet inv_NoTurnStartAway inv_AgentSleepHidesNoMikeMessage
inv_NoMissedWaitWake inv_NoOrphanWordsPending inv_CheckNotSilent
inv_TimedSleepEnds` (the same as `inv_Core`).

Expected to hold (a violation here is new, send the trace):

| # | Command | Expect |
|---|---|---|
| H1 | `quint run --main=main1 --invariants CORE --max-samples=2000 --max-steps=40` | ok |
| H2 | the same with `--main=main1_planned`, `main1_disk`, `main1_starred`, `main2`, `tlc1` | ok |
| H3 | `quint run --main=main1_planned --invariants CORE inv_NoDoubleWake inv_WakeMatchesSleep --step=S --max-samples=20000 --max-steps=40` for S in stepWaits stepTopic stepLate stepIE stepIEQueue | ok |
| H4 | `quint run --main=main2 --step=stepTwoMacs --invariants CORE inv_IEWakesWhenEmpty --max-samples=20000 --max-steps=40` | ok |
| H5 | `quint run --main=main1 --step=stepIE --invariant=inv_IEWakesWhenEmpty --max-samples=20000 --max-steps=40` | ok |
| A1 | `quint verify --main=main1_planned --invariant=inv_Core --max-steps=10` | ok (Apalache) |
| A2 | `quint verify --main=main1 --invariant=inv_Core --max-steps=10` | ok |
| A3 | `quint verify --main=main2 --invariant=inv_Core --max-steps=8` | ok |
| A4 | `quint verify --main=main1 --step=S --invariant=inv_Core --max-steps=16` for S in stepWaits stepTopic stepLate stepEarly stepIEQueue | ok |
| T1 | `quint verify --main=tlc1 --step=stepWaits --invariant=inv_Core --backend=tlc`, then `--step=stepTopic`, then the full step | ok; the full step may be tens of millions of states |

Expected to fail (the findings; a pass would mean the model lost them):

| # | Command | Expect |
|---|---|---|
| F1 | `--main=main1 --step=stepApp --invariant=inv_WakeMatchesSleep` | violated, cause appRestart ending a `time` sleep (B3) |
| F2 | `--main=main1 --step=stepWords --invariant=inv_NoStaleWordsAnswer`, then `inv_NoMisleadingNote`, then `witness_StaleErrorWakes` | violated (B4) |
| F3 | `--main=main1_planned --step=stepEarly --invariant=inv_NoTurnStartBeforeWake` | violated (B1) |
| F4 | `--main=main1_disk --step=stepIEDisk --invariant=inv_IEWakesWhenEmpty` | violated (B2) |
| F5 | `--main=main1_starred --step=stepIETwo --invariant=inv_OneIEWakePerRunner`; `--main=main1 --step=stepIEQueue` likewise | violated (B6) |
| F6 | `--main=main1 --step=stepCrash --invariant=inv_NoDoubleWake` | violated (B5, crash) |
| F7 | `--main=main1 --step=stepIERestart --invariant=inv_IEWakesWhenEmptyAcrossRestarts` | violated (accepted) |
| F8 | `--main=main2 --step=stepTwoMacs --invariant=inv_OneIEWakeGlobal` | violated (accepted) |
| W | every `witness_*` with the step named in section 10 | violated (reachable) |

Apalache: `evs` is rebuilt each step from set comprehensions over records,
so 10 steps of the full step will be slow; the focused steps go further.
TLC: tlc1 is finite (clock <= 5, fresh <= 3, restarts <= 2) but wide (nondet
`u` over 1..6, ten turn endings, four answers per call): start focused.
