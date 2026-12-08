# Runner protocol: Hibernating

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Hibernate in words

Besides the presets and a picked time, Mike can say when a thread should
come back in his own words: "tomorrow morning", "Friday 9am", "at the
weekend", "in a few weeks", "next time I talk about woodworking". Plain
time expressions (relative durations like "2h" or "in 2 weeks", times of
day, "tomorrow", "tonight", "at the weekend", weekdays, calendar dates
and ISO timestamps) are worked out locally right away (`parseWakeTime` in
`wake-when.ts`), with no model call, so they still work when every login
is out of room or models are off. Topics, events and fuzzy phrases
hibernate the thread straight away (`snoozedUntil` 9999-12-31,
`wakeWhen: { said, pending: true }`), then ask the pool's strong model
(job `decide`: Opus on Claude first, spilling over to other small-job
providers in the pool if Claude is out of room; feature `wake-when`) with
the local time and time zone, the thread's title, first message and
brief, and his words. It answers with a time, a topic, or both:

- **A time** becomes `snoozedUntil`, and the thread wakes as any snooze
  does.
- **A topic** ("woodworking") waits for the librarian. While any thread is
  waiting on one, every look lists them, and its answer's `wake` names the
  ones Mike's own messages in the looked-at thread are about. One wakes only
  if a second opinion on the strong model, shown that wait and the thread
  as the look saw it, says yes (`Librarian.checkWakes`). Each wakes,
  unread, with a `system.note` saying where ("Woke up: you talked about
  woodworking in "Router table jig"."). A topic with no time has the far-off
  `snoozedUntil`; with one, whichever comes first wakes it.

The thread's own agent can ask the same in end_turn's snooze ("until the
new release ships"). Then the model is told it's an agent
waiting for something to happen, and a topic is that thing said as done
("the new release has shipped"). The runner keeps who asked
(`by: 'agent'`, never in a `ThreadSummary`), the librarian's look lists
those separately and wakes one only when the looked-at thread shows it has
happened, not when it's planned or talked about, and the thread wakes
("Woke up: to check whether …, from "GPUI Port Coordinator".") with a
runner message giving the agent a turn to check for itself and snooze again
with the same words if it hasn't. That message names the other thread's id
only when send_message would let it without a card.

**A check is quiet.** Both wakes that give the agent a turn to check (the
librarian's, above, and one at a wait's latest time, below) go through
`Runner.wakeToCheck`. The wake doesn't mark the thread unread (no `woke`
on its summary, no notification or push): on 20 Nov 2026 a wrong guess by
the librarian woke a thread for 26 seconds and pinged Mike's phone. How
the check's turn ends says whether he's needed. Back to sleep (a snooze,
`waitFor`, an archive): nothing. Anything else leaves it in the inbox,
unread and with its "Woke up", whatever `needs` it ended with, as the
thing has happened or the agent wants him; so does a snooze that doesn't
take, and a turn that ends with the check still owed (it failed, or was
stopped as it finished). Not while the runner is about to carry the turn
on (a full login, a lost network), nor after a turn Mike's own message
was in, and a helper thread that archives itself (A quiet inbox) is marked
only if it stays. A mark left from before the thread slept is cleared as
the check wakes it. A check that can't start (behind a queued message or a move, or
held for Mike because the thread has more access than when it wrote its
words, `runner/src/runner/ceiling.ts`) is unread at once, as any wake is. Until the check's
turn completes, the record keeps why it woke as a line for the agent
(`wakeNews`, with `check`: the check's message id), which goes in front of
any other message: one that runs ahead of a check still queued is told the
check comes next, and one after a check that never reached the agent (its
folder gone, a restart while it was queued, Stop) is told to do the check
then.

**The latest time passing.** A wait in words with a time as well wakes at
that time if nothing else woke it first (`Runner.wakeAtTime`; the words
and numbers are in `wake-when.ts`):

- **Mike's own** comes back as it always has, in the inbox with no turn,
  but its `system.note` says why ("Woke up after 2 days: you haven't
  talked about woodworking, and this was the latest it would wait
  (Saturday 31 October, 9 am).").
- **Its agent's** gets a turn to check for itself, as when the librarian
  thinks it has happened: a note ("Woke up after 18 hours: still no sign
  that …, and this was the latest it would wait (…). Its agent is checking
  for itself.") and a runner message (`wakeReason` "The latest it would
  wait passed") that says the time ran out with nothing seen, to check the
  work itself, to snooze again with the same words if it hasn't happened,
  or to end the turn with no snooze and `needs: "you"` if it never will or
  Mike should chase it. It's quiet, as above. No check starts while the runner is still
  starting, handing its threads over or waiting to restart: the thread
  sleeps on, its time passed, and the next runner (or this one, a minute
  on) gives it. The record counts these (`lateChecks: { n, waitedMs,
  since, backOff? }`, never in a `ThreadSummary`) until Mike next writes to
  the thread, whatever words the agent snoozes with. A snooze in words at
  the end of the check's own turn (or of one the runner carried it on
  with) has a latest time at least twice as far off as the last sleep was
  meant to be, a week at most (the model's own when that is later). While
  checks are counted a wait in words always has a latest time, even when
  the model gives none, and a snooze that doesn't take leaves the thread
  unread. After three checks in a row the next latest time runs no turn:
  the thread lands in the inbox, its note adding how long it has waited
  and that it's Mike's to decide.
- A wake at a latest time that ran no turn is kept as a line for the agent
  (`wakeNews`, "Note from Threadbear: this thread woke by itself on …"),
  which goes in front of the thread's next message as news of a button
  press does, is told again if that turn doesn't complete or the thread
  moves to a fresh session within three days, and is dropped when the
  thread next sleeps. A check keeps one too until its turn completes, so a
  check that never reached the agent (its folder gone, a restart while it
  was queued, Stop) is said with the next message, which asks for the
  check then; a message that runs ahead of a check still queued is told
  the check comes next.

A thread archived while it slept ends its sleep quietly, as before. A
runner that was down at the latest time gives the check once it's
listening. A time alone (a preset, "2h", words read as only a time) wakes
as before.

The thread gets a `system.note` saying what was worked out ("Hibernating
until Saturday 31 October, 9 am. You said "at the weekend"."). A model
that can't say (no pool room, an answer that isn't a time or a topic)
puts the thread back and fails the call. A private folder's thread is
asked about with his words alone. Any other snooze, a wake or a message
clears `wakeWhen`, and a runner that restarts while one is pending wakes
the thread, as the answer is lost.

## Or if inbox empties

Mike asked on 3 Dec 2026 to put a thread off till a time, but have it back
as soon as he's cleared everything else. `threads.update` with an ISO
`snoozedUntil` and `wakeOnEmptyInbox: true` hibernates it until that time
or until the Inbox empties, whichever comes first. The record keeps
`wakeOnEmptyInbox: true` beside `snoozedUntil` (place.ts, a time sleep's
`orInboxEmpty`) and the summary carries it. It's Mike's alone: from an
agent (`byAgent`), with `"restart"` or `"release"`, or in words it's
ignored. Any other snooze, a wait, a wake or a message clears it, as with
every sleep. The line in the thread ends "… or your Inbox empties.", and
waking says "Woke up after …: your Inbox emptied."

The runner looks at the Inbox after every save of summaries and every
change to the other runners' rows (`runner/src/inbox-empty.ts`,
`checkInboxEmpty`):

- **The Inbox** is every thread whose wait state is drawn there (`card`,
  `review`, `needsYou`, `limit`, `done`, or one it doesn't know), on this
  runner and on other online runners (their `threadIndex` rows; a row from
  a runner before API 99 counts when it's unread or wants Mike and isn't
  hibernating). Starred, archived and hidden helper threads don't count.
  Until the schedules are in, or the other runners' rows have been heard,
  it can't tell, and nothing wakes.
- **Armed:** a waiting thread wakes only after the Inbox has been seen with
  something in it while it slept, so hibernating the last Inbox thread, or
  one put away while the Inbox was empty, waits for the Inbox to fill and
  empty again. This is kept in memory: after a restart that starts over,
  which can only make it later.
- **Settled:** the Inbox has to stay empty for 10 seconds (`SETTLE_MS`),
  past an archive undone with ⌘Z or a thread between turns.
- **One at a time:** the one put away longest ago (`snoozedAt`) wakes, and
  as it's in the Inbox the rest wait for the Inbox to empty again.
  Each runner picks from its own threads, so with armed threads on two
  Macs both can wake as the Inbox empties: there's no shared claim, and
  for a rare case that only brings one back a little early, none is kept.
- A look while summaries wait to be saved is skipped (their wait states
  are stale); the save looks again. Deleting a thread looks too. A wake
  that fails (its log can't be written) keeps it armed and tries again in
  a minute.

Through another runner (relay.ts) it's refused as unsupported: the
backend's snooze command has no field for it yet, so the app offers it
only for its own runner's threads.
