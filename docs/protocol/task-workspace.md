# Tasks experiment

With the `taskWorkspace` experiment on, the existing project task store also
serves Tasks. It implies projectTasks. The new fields are optional. A task's
id is stable, its number is a display label scoped to its original project.
A string `projectId` is retained for legacy grouping, with `unfiled` for a
standalone task. `projectIds?: string[]` gives all current memberships when
present (including the primary if still associated). When absent, use
projectId except for unfiled. `tags?: string[]` are labels. Both allow up to
12 entries, tags up to 40 characters. Backlog and Up next are todo tasks
in lists named Backlog and Up next. Saving or commenting never starts work.

## Status, and whether it needs you

Every open task shows two separate things: a status (how far the work is)
and a yes or no, Needs you (whether it's the user's turn). Neither hides the
other, and neither is stored: both are worked out from the task and what its
linked threads are doing, the same way everywhere
(shared/cases/task-status.json).

The statuses are a fixed set in three groups, in this order:

| group | statuses |
|---|---|
| To do | `upNext` Up next, `todo` To do, `backlog` Backlog |
| In progress | `doing` In progress, `waiting` Waiting |
| Complete | `done` Done, `dropped` Dropped |

- `done` and `dropped` are the stored `state`.
- `doing`: the state is doing, or a linked thread is running.
- `waiting`: the state is waiting.
- A `todo` state is `backlog` or `upNext` when its `list` is named that
  (case and spaces round it ignored), else `todo`.

Needs you is on for an open task when a linked thread is waiting on the
user. Otherwise it's off while a linked thread runs, and else on for a
question, and for a task owned by the user that somebody else added (`by`
isn't `you`) whose status is `upNext`, `todo` or `waiting`: a job an agent
left them. A to-do the user wrote themselves only says who it's on, and one
put in the Backlog doesn't ask.

Picking a status writes `state` and, as Backlog and Up next are lists on the
wire, `list` with it: Backlog and Up next set `todo` and that list; To do,
In progress and Waiting set the state and clear the list when it's one of
those two (any other list stays); Done and Dropped leave the list alone.

- `tasks.list` also returns `workspace: true` when enabled. With no project
  filter it returns each row once. `tasks.updated` continues to replace one
  storage group, keyed by the original projectId.
- `tasks.create` also takes projectIds and tags. Omit projectId to use
  the first projectIds entry or unfiled. `tasks.update` also takes
  projectIds and tags (empty clears), or comment (a nonempty string, up
  to 2,000 characters). A user can removeThread by id to detach a match.
  The last 20 unlinkedThreadIds prevent automatic relinking until the user
  explicitly adds one back. It returns the task as before.
- `tasks.activity` takes taskId or threadId and returns `{items: TaskActivity[]}`
  oldest first. Each item has id, taskId, kind (created, updated or comment),
  body (plain text), by (you, agent or librarian), createdAt (ISO string),
  optional threadId (source thread), and on an agent's change optional
  provider and model (the model its turn ran on, as in `modelInUse`), so a
  timeline can name it. Older entries have neither. A timeline can include changes to
  subtasks. The desktop groups a thread's activity by reply. Historical
  changes keep their original wording and current status comes from tasks.list.
- API 141 adds optional projectIds and tags on projectTasks. Each entry in
  sync:putProjectTasks.tasks can also carry `activity?: TaskActivity[]`.
  Insert activity once alongside accepted changes, never on conflict.
  `sync:taskActivity` takes key, runnerId, taskId or threadId and returns
  `{items: TaskActivity[]}`. Local mode keeps history on disk.
- Phone and web use the signed-in backend directly when a runner has
  opted in, even when it sleeps. Older clients keep their project views.

The first page contains the newest 200 cloud activity records, ordered oldest
first. Pass the response's optional `before` string back for the previous
page. The runner also merges pending changes into the first page by id.
The runner advertises `taskWorkspace: true` from API 141 in its heartbeat.
A sleeping runner retains its last setting. `phone:runners` exposes the flag.
On the signed-in phone and website, `phone:allTasks` reads that runner's
tasks. `phone:createTask` with projectIds saves to Backlog, or the list it's
given; from API 153 its `autoFields` are filled in by the runner's model as
the Mac's New task box's are (projects.md, "Tasks").
`phone:taskActivity` takes runnerId, taskId and optional before.
`phone:commentTask` takes runnerId, taskId and body and writes an activity
without changing the task revision. From API 155 `phone:updateTask` changes
a task's state, list, priority, due date, projects, tags, title or details
as `tasks.update` would (projects.md, "Tasks"). These calls require the
phone token.

## Ready tasks (taskReady experiment, desktop)

With Tasks and Ready tasks on, the local runner can include
`ready: { id, why, inlineThreadId?, expiresAt }` on a task in `tasks.list`
and `tasks.updated`. The id names one suggestion. Only the owner's message
sets inlineThreadId. An agent report surfaces only in Tasks. These are
local display hints. They never change a task's list, revision, links or
state and never go through Convex. Ignore unknown fields and expired hints.
`tasks.update { taskId, dismissReady: id }` dismisses that suggestion alone,
returning the unchanged task. A stale id is refused. A dismissal survives
restarts. Editing the condition can make the task eligible again.

The librarian checks new owner messages and completed turns against open
todo tasks with a condition in their title. A model must confirm that the
condition holds. Plans and work already completed do not qualify. A chat
suggestion and its Tasks entry refer to one match. Opening an existing
thread or preparing a new draft does not send a message.

## Which threads are linked

`threadIds` are the threads working on a task: its status, Needs you and the
panel's card all follow them. An agent's update_tasks links its thread only
when it sets the task `doing`, `waiting` or `done`, or adds a subtask (a piece
of what it's on, which "Closing an agent's subtask" judges by its threads).
Adding a top-level to do, commenting, editing a field or dropping it leaves the thread unlinked; the
history entry's `threadId` still says where it came from, and the thread's
reply still shows what it changed. A thread the user picks or starts, and one
the librarian matches, is linked whatever the state. Until 23 Dec 2026 every
edit linked, so a thread that noted an errand for the user put its own
unrelated question on that errand; the runner's start unlinks the top-level to
dos that nothing has changed since an agent added them. With the workspace off
there is no history, so adding still links.

## Who adds what

The top level of the list is the user's. Agents work underneath it. With
the experiment on, update_tasks checks these rules, and that every task the
call names exists, before writing anything. It refuses the whole call with
a reason when:

- an added task starts done or dropped, or a task added in the call is
  edited to done or dropped in the same call. Finished work goes in the
  reply. The runner's own `tasks.create` is not limited.
- an agent adds a task with no parent, unless `asked` on that task quotes
  (ignoring case, spacing and punctuation, at least 8 characters) something
  the user said in the current turn. A message from a schedule or another
  thread never counts, nor anything in a thread that outside text started
  or reached, nor the brief of a thread the user didn't start. Otherwise
  the agent offers the task in `next`, where Save as task adds it with one
  click. The quote slows an agent down, it doesn't prove what the user
  meant. Said aloud counts too: see below.
- an edit drops a task the same call adds a subtask under.
- an agent adds a subtask without details. Details say in a line why the
  subtask matters to its parent.
- an agent edits a subtask to have no parent.
- an agent adds a question, or turns a task into one. Tasks aren't
  questions: one for the user to answer now goes on the thread's card, one
  that needs work to answer is a subtask for that work with the question
  in its details, and any other is kept as a comment on the task it is
  about or a note on the project. A question from before the experiment
  can still be answered and closed. For an answer, update_tasks requires
  one complete user message from this turn, trimmed at both ends. Only
  the user can clear an answer. This also applies with the workspace off.

The librarian adds no questions with the experiment on, though it still
closes open ones that a thread settles, and its stale cleanup skips any
task the user added themselves and every top-level task, whoever added
it: those close only by the user, or by an agent they asked. An agent's own check-back is a schedule.

## Said aloud

`runner/src/owner-said.ts` (19 Dec 2026: Mike asked his pendant for a task
and the thread its watcher started could add none, though he then typed
the request there himself). runner.json's `ownerVoiceSchedules` lists
schedule ids whose check hears the user's own voice. It is the user's to
write: no tool, request or setting changes it, and it is read from the
file each time. For a listed schedule:

- its check is given `THREADBEAR_CHECK_META`, a path of that run's own
  (`<home>/schedule-checks/<id>.<random>.meta.json`), and may write
  `{"ownerSaid": ["..."]}` there: the words it matched to the user's voice
  (the first 20 strings, 400 characters each). The runner reads it only
  when the check exits 0 before its time is up, only as a plain file of at
  most 64 KB (never a link, pipe or folder), and removes it however the
  run ends. Whether the schedule is listed is read as the check starts;
- the runner puts them under the check's output, after its closing fence,
  as `owner-said <schedule id> <ms> <output length> <HMAC-SHA256 hex> <JSON
  array>`, signed with the runner's token over the id, the time, a hash of
  that check output (the `length` characters above the line) and the
  array. Only the message travels (a handover, the
  backend's copy, what a check kept), so the line is signed, and since any
  agent can read and copy a real one it counts only where the runner put
  it: as the last line of that schedule's message, under the output it
  was signed with, in a message logged within an hour of the check. An
  older one (a run that waited behind a busy thread) is offered in `next`
  like any other;
- `asked` may quote those words in the turn that message starts or joins,
  and nothing else in the message. A line anywhere else (the schedule's
  own words, what the check printed, a typed or agent's message, another
  schedule's) counts for nothing;
- a thread that schedule started (`ThreadSummary.schedule.id`, set when the
  thread is made) counts what the user types in it, whichever threads made
  or changed the schedule. Outside content that reached the thread itself
  (`outsideAt`, which a schedule made by a thread still held back passes
  on) leaves it with nobody's words, typed or said. Memory's own taint
  (`threadTaint`) is unchanged.

No other schedule's check gets the variable. How sure the voice match is
belongs to the check: the runner vouches only that the listed schedule's
check said so. The list names a schedule, not what its check runs: a check
changed under a listed id (approved as any check is, on a card or from a
Full thread) is vouched for too, so take an id off the list before handing
its check to something else. The token is this runner's: a message moved
to another runner with its thread carries a line that runner can't verify,
so its words are offered in `next` there.

## Closing an agent's subtask

With the experiment on, the librarian's daily task pass treats a subtask
an agent added (`by: 'agent'`, a `parentId`, type task, open, with no open
subtasks of its own) apart from stale cleanup (`runner/src/task-proof.ts`).
It doesn't wait for the task to go stale. It is shown to a model only when
it has linked threads and every one has finished: archived, or idle with
its latest Done card needing nothing, no asks held behind jobs, no pending
approval and no snooze or wait. A linked thread that is private, outside
or gone keeps it out. The model gets the subtask, its parent, its recent
comments, its project's state (unless the project has a private folder)
and each thread's last report, and closes one only when that text says
the very work is done, naming the thread (or `comment`, `project`) that
shows it. A verdict naming a thread the subtask isn't linked to is
ignored. A closed one is set `done` by the librarian with the proof as its
comment ("Finished (thread 52886c4b): landed in ..."), and a line in the
librarian's log. Nothing else: no thread, inbox item or question. One kept
open isn't shown again until the task or one of its threads changes (a new
turn, an archive), or a week passes. With the experiment off, subtasks go
through stale cleanup as before. Agent subtasks no longer go through stale
cleanup with the experiment on: one with no proof sinks into the Tasks
page's quiet line after two weeks instead.

## No task offers

A top-level task an agent thinks worth keeping is an ordinary `next` row
(Follow-up suggestions), which Save as task adds. Until 18 Dec 2026 a row
starting `Track: ` was an offer the desktop drew in the Tasks strip and
added with one tick; that did what Save as task already does, so it was
retired. A `Track: ` row on an old card is now a follow-up like any other,
`tasks.create` ignores an `offer` field from an older app, an old
tasks.json's offers are read past, and no Quiet inbox rule holds a thread
for one.

## Closing on the done card

The user's tasks are theirs to close. With the experiment on, an agent's
`update_tasks` edit that sets `done` on a task the user added, or on any
top-level task, leaves its state alone: the rest of the edit goes through,
and the runner notes that the task waits on that thread's Done card. The
tool's answer says so, for the agent to pass on. A subtask an agent added
closes at once, as before, and so does anything the user or the librarian
closes. An agent's `dropped` on such a task leaves its state alone too, with
no note: dropping it is the user's, and the answer says that. So does its
`dropped` on any task with an open task the user added beneath it, which
the drop would take with it.

When the user asked for it closed or dropped ("tick those off"), the agent
does it at once: the edit carries `asked`, the user's own words this turn,
checked as a new top-level task's are (Who adds what). Words that aren't in
what they said this turn leave the task as above, and the tool's answer says
which it was. From 19 Dec 2026 for `done` and 20 Dec for `dropped`.

The note is local to the runner, like a ready hint: kept beside the task in
tasks.json and sent as `closing: { threadId, on }` on that task in
`tasks.list` and `tasks.updated`, never through Convex. The desktop draws
each one on that thread's Done card, under Tasks, as a Close row, unticked
("Agent says it's finished"). Ticking it calls
`tasks.update { taskId, closing: true }`, which sets the task `done` there
and then as the user's and keeps the note with `on: true` (and `was`, the
state it had), so the row stays, ticked ("Closed"). `closing: false` on a
ticked row puts the task back in that state and the row back to unticked;
either call on a row already that way changes nothing.

Any other state set on the task, by anyone, drops the note and so the row
(an agent's `done` on one already ticked leaves it). When the user archives
the thread the runner closes nothing: a ticked note goes, and an unticked
one stays as `{ threadId, on: false, shelved: true }`. A shelved note has no
row on the card, on any app, and holds no thread in the inbox; it is there
for the desktop, whose Tasks rows and project tables' Status column say
"Agent finished" (in Done's green) for any open task with an unticked note,
shelved or not, until the user closes the task or sets a state. Setting the state it already
has counts, and the desktop sends that for such a task: it is how they say
it isn't finished. Deleting the thread drops its notes, shelved ones too.
An archive by an agent, a schedule or Quiet inbox leaves the notes.

The note itself never reaches Convex's task rows. For the phone's and the
website's Tasks, from backend API 161 the runner's heartbeat carries
`agentFinished: [{ taskId, threadId }]` (project-tasks-store.ts
agentFinished): every open task with an unticked note, shelved or not, at
most 100, newest change first. Convex keeps it on the runners row only with
Tasks on and drops bad entries, never the heartbeat; phone:runners returns
it, and a change brings the heartbeat forward as the Tasks badge's does.
Both pages show "Agent finished" in Done's green on those rows: the website
at the row's right-hand end, the phone in place of the row's status word.
Ticking the task off closes it, and any new status settles it, through the
task row as always. On the phone, picking the status it already has (or "It
isn't finished" in the row's More) sends phone:update `taskClosing: {
taskId, on: false, settle: true }` on the thread named, and the runner
drops the note (settleClosing) as the desktop's same-state tasks.update
does. The website's page has no status menu, so there it's only the tick.
A tick that reaches the runner after the archive
took its row (they ticked, then archived at once) still closes the task;
the desktop sends one tick per task at a time.

While an unticked task waits on a finished thread, Quiet inbox keeps the
thread in the inbox by rule ("A task of his is finished here, for him to
tick off."), a helper thread doesn't archive itself, and a scheduled run
leaves the thread out of the archive.

Until 20 Dec 2026 this was "Closing with the thread": a row started ticked,
`on` meant "closes when the user archives the thread", the archive set the
ticked tasks `done` with a "Closed with this thread: …" note, and a tick
changed only `on`. Mike asked for closing not to depend on archiving. A
tick saved then on a task still open loads as an unticked row. An app from
before draws an unticked row as "Stays open" and a ticked one as "When you
archive"; its tick still closes the task and its untick still reopens it.

## On the phone and the website

From backend API 145 the runner puts the same strip on the thread's
Convex row, as `doneTasks: { closes: [{ taskId, number, title, on }] }`,
with the experiment on and only while the thread is idle, needs nothing
and isn't archived (the loose ends' test). `closes` are the tasks an agent
finished in this thread, unticked or ticked (closed by that tick); a row
with none has no strip. A row without
the field (Tasks off, an older runner) means there is nothing to close.
The hints themselves still never reach the tasks table. Until 18 Dec 2026
the strip also had `offers` (No task offers): the schema keeps it
optional, the backend drops one an older runner sends, and the apps read
past it, drawing every `next` row as a follow-up.

The phone and the website draw the strip as the Mac does, with its words,
between the loose ends and the follow-ups. A tick is `phone:update` with
`{ taskClosing: { taskId, on } }`, queued as an `update` command like an
archive, so one sent before an archive is applied first; the apps keep
Archive off while a tick is on its way, so it is. The tick closes the task
(and the untick reopens it) as on the Mac, and names the thread, which must
be the one the task waits on. The runner writes the row
again before it says done; the apps show the tick at once and put it back
with the reason if refused. An older app's `{ trackOffer: text }` is still
taken by the backend and refused by the runner, adding nothing. Any change
to the tasks marks the threads whose strip it can change, so a tick on the
Mac shows on the phone, and the other way round; switching Tasks on or off
marks every open done card. A row too big for the mirror loses its strip
before its loose ends and follow-ups. The Android app and another Mac's
relay of this runner's threads don't draw it yet.

## The Tasks badge

The Tasks button shows up to three count pills, red, amber and blue, each
counting a saved view (see "Saved views (desktop)"): the view whose `badge`
is that colour. A pill's count is the number of open tasks its view matches,
by the same matcher as the left bar (closed tasks never count, whatever the
view says), so a task in two badge views counts in both and the button
agrees with the left bar. A colour no view holds, or a count of 0, shows
nothing. The pills stack down from the icon's top right corner in that order
(only the non-zero ones, packed from the top), drawn over the button without
moving its icon or label.

The phones and the website don't read every task for this: from backend API
164 the runner counts each badge for them (runner/src/task-badge.ts
`taskBadges`) over its open tasks, from the synced `userPrefs.taskViews`,
each task's status and Needs you as the list shows them (worked out from
its threads, as the Mac's), on this machine's local date, and sends
`taskBadges: [{ color: "red" | "amber" | "blue", count, view }]` on its
heartbeat, `view` the view's name (up to 40 characters), in red, amber, blue
order, only the colours with a count above 0. It is sent as `[]` when the
list has badge views but none counts anything, or no view has a badge any
more, so an app shows no pills rather than the old count. It is left off
when Tasks is off, when the runner hasn't heard the synced list, and while
the list still holds a `builtin: "pressing"` view and no view has a `badge`
(a Mac not moved onto views yet, whose own button still counts by its old
rules). A colour a runner doesn't know, and a second view holding a colour,
are ignored. Convex keeps it on the runners row only with Tasks on (at most
three entries of distinct colours, counts whole numbers of 1 to 1,000,000,
`view` cut to 40 characters; anything else is dropped, never refusing the
heartbeat), and phone:runners returns it beside `taskBadge`. The apps show
the pills of the runner their Tasks opens on (the main Mac, else the first),
so they match the list; the tooltip or accessibility value names each
count's view ("2 in Overdue, 5 in Needs you"). With no `taskBadges` (an
older runner or backend) they show the old single badge.

On the website a right-click on the Tasks button picks the view each colour
counts (web/src/tasks-button.tsx), once the synced list and `taskBadges` have
come; it saves the whole list as the page's own edits do. A colour moved
there hides its pill until the runner's count is of the new view. Android's
Tasks button (kit `TasksButton`) is in the Inbox's bar and opens its own
Tasks page; it shows only when a runner has Tasks on.

That old badge, `taskBadge: { count, tone: "amber" | "red" }` (API 148),
stays on the heartbeat as it was for older apps: open tasks overdue, due
today or urgent, each once, red when any is overdue and amber otherwise,
left off when none is or Tasks is off. Convex drops a count that isn't a
positive whole number, or comes without Tasks on.

A task change, a thread whose status a task shows moving (needs you,
running, idle), or a new synced views list brings the next heartbeat forward
(two seconds later) when it moves a count; midnight can take up to a
heartbeat (a minute), and a sleeping Mac's counts stay as it last sent. An
older backend refuses the new field, so the runner sends `taskBadges` only
from 164.

## Task management by agents

With the experiment enabled, agents can pass a task id to list_tasks for
recent activity, choose project "unfiled", and use projectIds and tags on
add or edit and comment on edit in update_tasks. An edit links the current
thread only when it takes the work up or adds a subtask (Which threads are linked).
update_tasks' `due` asks agents to set it when the user gives a deadline
("by Friday"), so the desktop Tasks badge counts it once it's due.

With no project, both tools use the thread's project, or Unfiled when it's
in none, and list_tasks' first line says so. Task numbers are per project,
so update_tasks refuses a bare `#N` with no project when that default isn't
where the thread last read numbers (its last list_tasks, or an update_tasks
naming a project), naming the task under that number in each, and changes
nothing. 19 Dec 2026: a thread listed Unfiled, the librarian put it in
Threadbear, and its edits of #4, #19 and #23 landed on Threadbear's.

The librarian skips unstarted Backlog and Up next tasks in stale cleanup.
Its automatic closures have the librarian as author and include the reason
as a comment. A task removed from its original project is never judged
against that project's later history.

## Asking the librarian about a task

**Ask librarian** in a task's panel, beside Mark complete on the Mac, opens a
small box under the bar. It answers questions about the open task ("isn't
this a duplicate?") and changes it when told to ("move this back until the
video is out"), without a thread. It can change tasks and nothing else.

- `tasks.askWarm {}` answers `{}`: the box has opened, so the model's
  process can start while the question is typed.
- `tasks.ask { taskId, text, turns? }`: `text` is 1 to 1,000 characters;
  `turns` is the conversation so far, `{ asked, said }[]`, of which the last 6
  are read. Answers `{ say?, undo?, offers?, reason? }`.
  - `say`: the answer, plain text, other tasks in it as
    `[#31 Title](task:t_…)` with the title's brackets escaped.
  - `undo`: a clear change to this task has been made; these changes put it
    back.
  - `offers`: up to 3 buttons, `{ label, done, changes }`, for anything to
    decide first: merging, dropping, or changing another task. `done` is what
    to say once `changes` has been applied.
  - `reason`: there's no answer, and why, in words to show.
- `tasks.apply { changes, undo?: true }` makes a button's changes, or an
  Undo's, and answers `{ tasks, undo }`. All are made or none.

A change is `{ taskId, set, was, comment? }`. `was` is what each field in
`set` held when it was offered, and a change is refused with "changed
meanwhile" when one of them no longer does. Other edits to the task in
between don't matter. Nothing is kept between calls, so buttons still work
after a runner handover. The three answer -32601 while the Tasks experiment
is off.

Merging gives the kept task the other's details, tags, projects, links,
threads and open subtasks, and its due date, priority and kind where it has
none. The other is dropped with a comment saying where it went.

Changes made this way are the librarian's in Activity, ending "Asked by
you"; an Undo is yours. Questions and answers aren't kept in Activity or
anywhere else. A task in a project with a private folder isn't asked about,
and other private tasks aren't shown to the model or named.

The box closes with its ✕, Esc or its button again, and by itself after a
minute with nothing happening in it. It stays while an answer is coming,
words are half typed, a button waits to be pressed, the pointer is over it
or the app isn't in front (`closes_itself` in
desktop/core/src/task_librarian.rs).

### Asking from the phone and the website

The iPhone's open task and the website's task panel have the same button and
box, with the same words, buttons and Undo. The runner still does it, so
from backend API 177 they ask it through Convex:

- `phone:askTask({ token, runnerId, taskId, text, turns? })` queues an
  `askTask` command for that runner, for no thread, and returns its
  `commandId`. The limits are `tasks.ask`'s, but `turns` over 6 is refused
  rather than cut. `phone:command`'s `result` is the `tasks.ask` reply as it
  is. A change it made reaches the apps as any task change does.
- `phone:applyTaskChanges({ token, runnerId, changes, undo? })` queues the
  same kind of command for a button's `changes` or an `undo`, as they came
  (at most 60, and 128 KB as JSON). `result` is `{ undo }`. Refused by the
  runner ("changed since"), it's `failed`, with `note` in plain words.
- Anything malformed is refused with `badArgs`, an unknown runner (or a box)
  with `notFound`, and a runner that hasn't said it answers these with
  `badArgs`. A runner says so with `askTask: true` on its heartbeat (only
  with `taskWorkspace`, never a box), which `phone:runners` returns.
- The box asks only a runner with the flag that's online (as the website's
  views in words, below); otherwise it says the Mac needs updating, or
  needs to be online, and sends nothing. One the runner hasn't started after
  45 seconds is taken back with `phone:cancel` and the box says the Mac
  isn't answering and nothing was changed. If the cancel answers false the
  runner has started it, so the box waits on: 2 and a half minutes in all.
  The runner never starts one over 60 seconds old.
- They run in a line of their own, so one waiting on the model holds up no
  message or new thread from the phone.

Until its answer has been read, the question sits in that command's row, and
the answer in its `result` until old commands are cleared. The box itself
keeps nothing: closed, what was said in it is gone. It closes by itself as the
Mac's does (the pointer over it counts only on the website).

## Follow-up suggestions

An optional idea goes in the Done card's existing `next` list. It has no
task id and doesn't count as open work. On desktop, Save as task opens the
editable capture form. Only Save calls `tasks.create` with list Backlog,
the chosen projectIds and tags. The source thread stays unassigned so its
activity cannot start the saved task. Long suggestions keep their original
text in details. No message is sent.
The iPhone and the website have the same Save as task on each follow-up
row, with the runner's Tasks on and a backend of API 147 or later:
`phone:createTask` with the title (the row's link words, cut at a word to
fit), the whole row as `details`, the thread's project or none as
projectIds, and `threadId`, which only marks the created activity, so the
thread stays unassigned there too. The row then says "Saved as #N" while
the card is open.
For an existing task agents record outcomes in its history, and link to it by
taking it up.
New subtasks are for milestones and research under a task the user has.
Keep routine steps and current Needs you requests in the thread.

## Saved views (desktop)

The Tasks page's left bar holds views the user makes: a name and a filter,
optionally a sort and grouping of its own. All tasks is fixed at the top and
is not a view. A view is made by saying what to show ("high priority with no
due date"); the runner's model turns the sentence into the filter once
(`tasks.parseView`), and the app filters the list itself from then on, with
no model. Projects stay a section of their own below the views. There is no
Tags section: a tag is shown by a view.

```ts
type TaskView = {
  id: string;             // "v_" and 6 to 20 of a-z0-9, made by the app
  name: string;           // 1 to 40 characters
  prompt?: string;        // the sentence it was made from, up to 500
  builtin?: 'pressing';   // retired: only in lists from before badges came from views
  filter: Filter;
  sort?: 'added' | 'oldest' | 'changed' | 'priority' | 'due';
  group?: 'none' | 'status' | 'project' | 'priority';
  layout?: 'list' | 'columns' | 'calendar';  // the Mac's; unset is the app's own
  badge?: 'red' | 'amber' | 'blue';  // the Tasks badge this view counts for
  inbox?: true;           // its open tasks show in the Inbox
  icon?: string;          // the Mac's: a Lucide icon's name ("coffee"); unset is automatic
};
type Filter =
  | { all: (Clause | AnyGroup)[] }     // "and": every entry holds; up to 12
  | { any: (Clause | AllGroup)[] };    // "or": one entry is enough; up to 12
type Clause =
  | { field: Field; op: 'is' | 'isNot'; values: string[] }   // 1 to 20 values, each up to 200
  | { field: 'due'; op: DateOp; values: [string] }           // one day, "YYYY-MM-DD"
  | { field: 'due'; op: 'between'; values: [string, string] };  // first and last day
type DateOp = 'on' | 'before' | 'after' | 'onOrBefore' | 'onOrAfter';
type AnyGroup = { any: Clause[] };     // holds when one of its 2 to 6 clauses does
type AllGroup = { all: Clause[] };     // holds when all of its 2 to 6 clauses do
```

`icon` is picked by hand in the desktop's left bar (Change icon). Unset, not
a string or a name the app has no drawing of, the view shows its automatic
icon: a starter's own, or its first clause's field's. A copy takes it along,
changing the view in words leaves it, and the website and iPhone, which draw
no icon for a view, keep it as it came.

A clause with `is` holds when the task matches any of its values, one with
`isNot` when it matches none. Text values compare without case.

The date ops (22 Dec 2026) compare the task's due day, on this machine's
clock as for `due`'s values, with days that stay put: `on` that day,
`before` and `after` it (the day itself doesn't hold), `onOrBefore` and
`onOrAfter` (it does), and `between` from the first day to the last, both
included. `between` is written earliest first and read in either order, and
its two days may be the same. A task with no due date, or one that can't be
read, holds for none of them. Only `due` takes them, with exactly one value
(`between` exactly two), each a real day written `YYYY-MM-DD` and nothing
else; anything off (another field, a time, "today", 31 February, a value too
many) makes the clause one the reader doesn't know: kept as it is and
ignored. That is also what a reader from before them does with the op, so an
older app shows more tasks rather than hiding some, which a day as a value
of `is` would do.

The filter joins its entries one way, and a group joins its clauses the
other way. With `all` (and), a group joins with "or": "due today or
overdue, or urgent" is `all: [{ any: [due is [overdue, today], priority is
[urgent]] }]`, and "only the weekend ones" adds `tag is [weekend]` beside
it. With `any` (or), a group joins with "and": "tagged weekday, or urgent
and high on my list" is `any: [tag is [weekday], { all: [priority is
[urgent], list is [Up next]] }]`. Groups don't nest. The 12 counts entries,
a group as one. A group of one clause is saved as that clause, and an empty
one is dropped. An empty filter shows everything, whichever way it joins.

`all` is the filter as it was before or-joined filters (Mac 21 Dec 2026),
and a writer uses it unless the filter joins with "or". An "or" filter is
written as `{ any: [...] }` with no `all`, so a reader from before it, which
takes a missing `all` as empty, shows every task rather than hiding some.
A reader takes a non-empty `any` list as the filter whatever `all` holds
(an older writer can leave `"all": []` beside it), and `all` otherwise.
Matching treats a group of either kind the same way wherever it is (a
group joining the same way as the filter holds as its clauses would on
their own), so readers needn't refuse one; only the apps' own editing keeps
groups the other way.

The Mac and the website name the ops by field, as Notion does. A field
with a value list offers Is and Is not (`tag` and `project`, which a task
can have several of, say Contains and Does not contain); fields a task can
leave unset offer Is empty and Is not empty too, which are `is [none]` and
`isNot [none]` (`due` and `threads` write Is not empty as `is [any]`, and
read both). There is no wire op for those two. `due` also offers the date
ops, between the two pairs: Is, Is not; Is on, Is before, Is after, Is on or
before, Is on or after, Is between; Is empty, Is not empty. A clause with `none`
beside other values (`priority is [high, none]`) is read as it always was
and shown as its values. `status`, `addedBy`, `added` and `changed` are
never empty, so they offer Is and Is not only, and `threads` offers only
the two empty ones.

| field | values | matches |
|---|---|---|
| `status` | `todo`, `plainTodo`, `backlog`, `upNext`, `doing`, `waiting`, `done`, `dropped`, `needsYou` | the status the list shows ("Status, and whether it needs you", above). `todo` is the whole To do group, as it was before Backlog and Up next were statuses; `plainTodo` is To do itself. `needsYou` isn't a status: it matches a task that needs the user, whatever its status |
| `list` | a list's name (`Backlog`, `Up next`, `Ideas`, or the user's own), `none` | the task's list |
| `priority` | `urgent`, `high`, `medium`, `low`, `none` | |
| `due` | `overdue`, `today`, `tomorrow`, `thisWeek`, `next7Days`, `thisMonth`, `any`, `none` | the due day on this machine's clock: `overdue` is before today, `thisWeek` Monday to Sunday of this week, `next7Days` today and the six days after, `any` has a date, `none` has none |
| `project` | a project id, `none` | any of the task's projects; `none` is in no project |
| `tag` | a tag, `none` | |
| `kind` | `feature`, `bug`, `chore`, `none` | |
| `owner` | `you`, `agent`, `none` | |
| `addedBy` | `you`, `agent`, `librarian` | a task with no `by` is the user's |
| `threads` | `any`, `none` | whether a thread is linked |
| `title` | text | the title contains it |
| `added`, `changed` | `today`, `last7Days`, `last30Days` | when it was added, or last changed |

Needs you is written as a `status` value because that's how it was before it
was split from the status: a field of its own would be ignored by an app
from before, which would then show every task. The apps show a `status`
clause of just `[needsYou]` as its own condition, Needs you, Yes (`is`) or
No (`isNot`), and offer it beside Status, never in Status's menu. A clause
mixing it with statuses matches either, as it always did, and its menu shows
Needs you only so it can be unticked.

Status's menu lists the statuses under their groups. A group's own line
ticks or unticks all of it, and shows a dash when some are ticked. The whole
To do group is written `todo` (some of it as `upNext`, `plainTodo` and
`backlog`), and a chip names a whole group once: "To do (all)", "In progress
(all)", "Complete". An app from before these values matches nothing by
`plainTodo`, `backlog` and `upNext`.

A clause whose field or op a reader doesn't know is kept as it is when the
view is saved and ignored when matching; an unknown value matches nothing.
In a group such a clause is kept too and ignored: in an `any` group it
never holds, in an `all` group it doesn't stop the others holding. A group
whose clauses are all unknown, and a group inside a group, are ignored as an
unknown clause is, and so is an "or" filter whose entries are all ignored
(it shows everything, as an empty filter does).
The filter menu's switches still apply to a view, with two exceptions so a
view never comes up empty by a switch: done and dropped tasks show in a view
whose `status` clause with `is` names `done` or `dropped`, and tasks an agent
or the librarian added show in one whose `addedBy` clause with `is` names
them, a clause in a group as well. A view's `sort`, `group` and `layout` are used while it is open, and
changing one from the page's top saves it on that view; `group: 'status'` is
a heading per group (In progress, To do, Complete), a row naming its status
when it isn't the one its group is named after, and the columns are one per
status under their group's heading (To do, In progress, Complete); All tasks and the
project rows keep the app's own (`layout` unset is the app's too). A
`layout` the Mac doesn't know is kept on save and read as unset; the phones
and the website ignore the field.

On the Mac every change to a view saves at once: a chip changed, added
(＋, Or…) or removed, the line's joiner switched, a rename (click the name at the top of the page), the
sort, grouping or layout, a change in words, or a view made. There is no
draft and no Save. Undo, at the end of the chips, puts the list and the
pick back to how they were before the last change, one level; it goes once
used, once another list is picked, and when a list from another device
arrives. A new view's sentence (New view's dialog) makes the view at once
with the model's name and picks it; Pick filters by hand makes an empty one
called "New view" and starts renaming it. Edit, beside the chips, opens the
same dialog to change the open view: the app sends `tasks.parseView` the
sentence with the view as `current` (without the clauses it can't read,
which it puts back after the answer), uses the whole view that comes back,
and shows what couldn't be used as one amber line under the chips. An
answer with no view, or one without `changed: true` (a runner from before
changes in words), keeps the dialog up with the reason.

Editing by hand (the Mac and the website): a chip's op (the word after
the field, with ▾) opens the field's ops; picking Is empty or Is not empty
sets the values to that one; picking Is or Is not from either of those
shows the chip with that op, nothing ticked and its values open, and the
filter keeps the empty op until a value is ticked (closing the menu with
none ticked leaves the chip as it was), as a clause needs a value. ＋ then a field puts a dashed chip for
it on the line with its values open and nothing ticked; its op can be
changed first, and it is saved (added to the filter) when a value is ticked
or an empty op picked, and goes when its menu closes with neither.

A date op's value is a day picked from a month calendar, opened where the
values menu would be: quick picks beside it (each with its date, as the day
is kept, not the words) for one day, and for `between` two clicks, the first
day then the last, in either order. The pick saves and closes it. The chip
shows the days as "25 Dec", each with its year when that isn't this one, and
`between` as "25 Dec – 3 Jan 2027" (one day when both are the same). Moving
between two one-day ops keeps the day and saves at once, and so does
`between` to a one-day op, which keeps the first day. Any other move to or
from a date op (Is, Is not or an empty op to a date op, a date op to Is or
Is not, a day to `between`) holds the new op on the chip with its picker
open, as from an empty op: the saved filter doesn't change until a value
or day is picked (both, for `between`), and closing first leaves the chip as
it was. A day going to `between` is shown as the first of the two. The
calendar has the chip's Or… (And…) at its foot, as the values menu does.

Between the line's entries is the joiner word, "and" or "or"; with two or more
saved entries the first is a menu (And, Or) switching how the whole line
joins, and the rest follow it. A line of fewer than two saved entries is
"and" (an "or" view cut down to one is written and read as `all`). A
group keeps how it joins, so after a switch it joins the same way as the
line and is spread into it (its clauses become entries), which holds as
it did; the switch is greyed out when that would make more than 12. ＋'s menu ends with Group: an outlined box joined the other
way, with a ＋ of its own; it is only saved once it holds two conditions
(one is just a chip), so until then it's on that app alone, like a dashed
chip. A chip's Or… (And… on an "or" line) adds a choice beside it as a
group, as before.

A view's `badge` gives the Tasks button a count pill in that colour (The
Tasks badge, above). At most one view holds each colour and a view holds at
most one: setting a colour on a view takes it off whichever view had it, and
a copy of a view (Duplicate) has none. A value a reader doesn't know is kept
on save and read as no badge. On the Mac, right-clicking a view in the left
bar offers Tasks badge, a submenu of Red, Amber and Blue (each with its
coloured dot; the one this view holds ticked; a colour another view holds
with that view's name dimmed beside it), then None. Right-clicking the Tasks
button offers the three colours, each a submenu of the views to give it to
(the one holding it ticked) and None, which takes that badge away. A badge
view's count in the left bar is a pill in its colour, as on the button;
other views' counts stay grey numbers. Deleting a view that holds a badge
asks first: `Delete "<name>"?`, "The <colour> Tasks badge counts this view.
Delete it and that badge goes until you give another view its colour.",
Cancel or Delete.

### Tasks in the Inbox

A view with `inbox: true` puts its open tasks in the Inbox, over the threads,
in the desktop app, the iPhone app and the website (Android keeps the field and
doesn't show them yet). Any number of views can have it, and it's left out
rather than `false`. Only the desktop app sets it; the other two follow the
synced list. A task that several of them show is listed once, and one that's
the most pressing open task of a thread in the Inbox isn't listed, as that
thread's row stands for it, unless an agent says it finished it there. The most
pressing come first: urgent, overdue or due today, then high, then due within
three days, then medium, then the rest, and within each the sooner due, the
higher priority and the lower number. A copy of a view has none. The three
copies of these rules (`desktop/core/src/inbox_tasks.rs`, the kit's
`InboxTasks.swift`, `web/src/inbox-tasks.ts`) run `shared/cases/inbox-tasks.json`.
The phone and the website show the tasks of the runner their Tasks page opens
on, and read none until a view is on.

Until the user changes them the views are the starters, made once the first
task list has arrived: Needs you (`status is needsYou`, `badge: 'blue'`),
Pressing (`all: [{ any: [due is [overdue, today], priority is [urgent]] }]`,
`badge: 'amber'`), Up next (`status is todo`, `list is Up next`), Backlog
(`status is todo`, `list is Backlog`), No project (`project is none`), and
one view per tag on an open task (`tag is <tag>`). Each is an ordinary view:
it can be renamed, changed, reordered or deleted. Up to 50 views. `taskViewStarters`
beside `taskViews` records that they were made, so deleting them all doesn't
bring them back; a list saved without that mark which holds only views made
from sentences never got its starters, and gets them ahead of those views.

`builtin: 'pressing'` is retired: it was a view matching what the Mac's
old badge rules counted, with no filter of its own. Readers still take it
(open tasks overdue, due today or urgent) in an older list. The Mac moves
such a list on, once it knows whether a synced list is coming (as for the
starters): the `builtin` view is rewritten in place, keeping its id, name,
sort, group and layout, as an ordinary view whose filter is that Mac's
saved badge rules (`desktop-settings.json` `taskBadge`, unset being overdue,
due today and urgent): overdue and due today join into one `due` clause,
urgent is `priority is [urgent]`, needs you `status is [needsYou]` and all
open `status is [todo, doing, needsYou, waiting]`; more than one field
makes one `{ any: [...] }` group, one stays a clause, and no rules is an
empty filter. It gets `badge: 'amber'`, and the list is saved and goes up
like any change. Not when any view in the list already has a `badge`, so
it never fights a list another device has already moved on. `taskBadge` is
read for this alone and no longer written.

Where they're kept: the Mac app's `desktop-settings.json` (`taskViews`, with
`taskViewStarters`), and, when the runner is connected to a backend of API
158 or later, the user's synced preferences, `userPrefs.taskViews`
(docs/protocol/connection.md, `userPrefs.get`), the one list for every
device. The iPhone reads that same field and never writes it; the website
also changes it (Saved views on the website, below). Only the Mac makes
starters, and `taskViewStarters` stays on each Mac.
With the field present (an empty list too), the iPhone's chips are All,
then each view in the list's order, then Project, and the website's filter
offers All tasks, each view, then the projects, in place of their own fixed
entries (No project, the tags, the iPhone's Needs you to No project chips);
with no field they stay as they were. A view's `sort` and `group`, and the
two switch exceptions above, apply there as on the Mac. A remembered choice
is a view's `id`: one that has gone falls back to All, as does a fixed entry
the list replaced, but for the iPhone's Pressing, which becomes the view
with `builtin: 'pressing'` when there is one.

- The whole list is one value: every change on the Mac saves all of it
  (`userPrefs.set`), and the newest revision wins. One that comes in from
  another device replaces the Mac's list; a view that was open and has gone
  leaves All tasks. A change the backend refuses goes back to the list before
  it, with the error.
- As with every `userPrefs` field, only the owner key writes: a Mac on
  another runner adopts the list, and its own changes stay on it (the
  runner answers `synced: false`) until the next list arrives.
- The Mac makes no starters while it can't yet tell whether a synced list
  exists: while `userPrefs.get` says `pending`, or hasn't answered, for up to
  30 seconds. Then, with `taskViews` in the runner's `fields`, a synced list
  is adopted (and counts as having had the starters); with none, the Mac's
  own list, or the starters it makes, goes up with `onlyIfUnset`, so it never
  replaces one another device saved first. The runner also seeds an existing
  list from `desktop-settings.json` that way, once `taskViewStarters` is set
  there: a list from before the starters is the app's to send, with them.
  Views changed on the Mac before that (while it's still asking, or kept
  on the Mac after the 30 seconds) are merged with the synced list by view
  id against the list as it was before the first change: a view changed on
  one side keeps that change (on both, the Mac's), one deleted on one side
  goes unless the other changed it, and new ones from both stay. The merge
  goes up once synced (with `onlyIfUnset` where the backend has none). The
  base is kept in `desktop-settings.json` (`taskViewsBase`), so a quit before
  sync doesn't lose the changes.
  Without `taskViews` in `fields`
  (sync off, an older runner or backend) the list stays on the Mac, as before.
- Limits, checked by the backend and the runner (runner/src/task-view-limits.ts):
  at most 50 views, each an object with an `id` and a `name` as above, at most
  16 KB as JSON, and 256 KB for the list. A list over any of them is refused
  whole with the reason, never trimmed. Nothing else in a view is checked, so
  keys, clauses and groups a newer app writes (a view's `layout`, say) are
  kept as they came.

| Request | Params | Result |
|---|---|---|
| `tasks.parseView` | `{ text: string, current?: { name, filter, sort?, group? } }` (text 1 to 500 characters) | `{ view?: { name, filter, sort?, group? }, unused: string[], reason?: string, changed?: true }` |

`tasks.parseView` asks the runner's model (as the New task box's fields are
filled, runner/src/task-autofill.ts) to read the sentence, given the
projects, the tags and list names in use and a few task titles for each tag.
Every clause is checked against the table: one with an unknown field or op is
dropped, values not allowed for its field are dropped, a project value must
be a live project's id, a date op is kept only as the table above has it (its
two days put in order), and a clause left with no values is dropped; a group
is kept to 6 clauses that hold up, and one left with a single clause becomes
it; a group joining the same way as the filter is spread into it when that
keeps it to 12 entries (else it stays a group, which matches the same). "Or"
between conditions on different fields makes an `any` group; "or" between
values of one field stays one clause; the rest is joined by "and". A
sentence that is mostly "or" ("tagged weekday, or urgent and on Up next")
makes an `any` filter with `all` groups. The model is told today's date, so
"due before Christmas" and "due in January" become date ops; a stretch that
moves with today and that no `due` value names ("in the next two weeks") is
left in `unused`, as a fixed day would go stale. `name`
is a few words for the left bar. `unused` are the parts of the sentence no
clause covers, in the user's words, for the app to show ("Couldn't use:
…"). `view` is left out, with `reason` in plain words, when no model can
be reached, its answer can't be read, or nothing in it holds up (no clause,
sort or grouping left); the app then lets the user add
conditions by hand. It changes nothing on the runner, starts no thread and
is refused with `-32602` for empty or overlong text. With the taskWorkspace
experiment off it answers `-32601`.

With `current`, the open view (unknown clauses left out by the app), the
sentence changes that view rather than making one: the model is given the
view as JSON and returns the whole view after the change. "Also X" adds a
choice (another value, or a group with the matching clause), "only X" and
"not X" add a clause, "drop X" takes one out, "sort by" and "group by" set
those, and the name stays unless the sentence renames it. A project, list
or tag `current` names is kept even if no longer in use. `current` is
checked against the table and limits above and refused with `-32602` if
anything in it is off (a value, a repeat, a group not of 2 to 6), never
trimmed. The answer is checked as above; an empty filter is a view here.
`view` is left out, with `reason`, when nothing holds up or the view comes
back as it was. Every reply to a request with `current` has `changed:
true`, read or not; a reply without it is from a runner before this, and
the app must not use its view.

### Saved views on the website

The website makes and changes views as the Mac does, and saves the whole
list with `phone:setUserPrefs({ token, patch: { taskViews } })`, checked by
the same limits; the Mac adopts a list saved there as one from any other
device. An open view's More menu (also on a right-click of its name at the
page's top, as the website has no left bar of views) has Tasks badge, the
Mac's submenu: Red, Amber and Blue (the one this view has ticked, a colour
another view holds with that view's name beside it) and None; picking one
saves the list with the colour moved onto this view. Deleting a view that
holds a badge asks first, in the Mac's words; deleting one that doesn't
still goes at once, with Undo. A copy (Duplicate) never takes the badge.
Reading a sentence needs a runner's model, so from backend API 159
the website asks one through Convex:

- `phone:parseView({ token, runnerId, text, current? })` queues a
  `parseView` command for that runner, for no thread, and returns its
  `commandId`. `text` is 1 to 500 characters (not blank); `current`, the
  view to change, is an object of at most 16 KB as JSON. Anything else is
  refused with `badArgs`, an unknown runner (or a box) with `notFound`, and
  a runner that hasn't said it reads views with `badArgs` ("That Mac's
  Threadbear needs updating to read views in words."). It counts against
  the phone's send limits as any command does.
- The website watches `phone:command({ token, commandId })`. Done: `result`
  is the runner's `tasks.parseView` reply as it is, `{ view?, unused,
  reason?, changed? }`, read as the Mac reads it (a reply to a request with
  `current` but without `changed: true` isn't used). Failed: `note` says why
  in plain words, such as a `current` the runner's strict reading refused.
  The website stops waiting after 60 seconds and says so; the runner then
  never reads it, as it fails a `parseView` command over 2 minutes old
  without asking the model.
- The runner answers through the very function `tasks.parseView` uses
  (runner/src/project-tasks-store.ts `answerParseView`), with the same checks,
  the same strict `current` and the same privacy: a project in a private
  folder, and its tasks' titles, are left out of what the model is told
  (task-views.ts `viewContext`). With Tasks off it fails the command. It
  runs these in a line of their own, so one waiting on the model holds up
  no new thread from the phone.

Which runner, and whether it can: a runner says it reads views with
`parseView: true` on its heartbeat (only with `taskWorkspace`, never a box,
and only to a backend of 159 or later), and `phone:runners` returns that
`parseView` beside `taskWorkspace`. The website sends `parseView` to the
runner whose tasks the Tasks page is showing (the one picked, else the
one marked `main`, else the first with `taskWorkspace`): its projects,
lists and tags are the ones the view's values name. It offers reading in
words when that runner has `parseView: true` and is online (`lastSeenAt`
within 3 minutes and not `draining`); without the flag, "Your Mac's
Threadbear needs updating to read that"; offline, that the Mac needs to be
online. Changes by hand need no runner.
