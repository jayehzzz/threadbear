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
  can still be answered and closed.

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
An archive by an agent, a schedule or Quiet inbox leaves the notes. The
phone's and the website's Tasks pages don't show the mark: the note never
reaches Convex. A tick that reaches the runner after the archive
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

The desktop's Tasks button counts open tasks by rules each Mac picks
(desktop/core/src/task_badge.rs, saved in that Mac's desktop-settings.json).
The phone and the website show the default rules' count: open tasks
overdue, due today or urgent, each once, red when any is overdue and amber
otherwise. Reading every task for that would cost a phone a full task read
on every change, so from backend API 148 the runner counts it
(runner/src/task-badge.ts) with its own local date and sends
`taskBadge: { count, tone: "amber" | "red" }` on its heartbeat, left off when
nothing is pressing or Tasks is off. Convex keeps it on the runners row and
phone:runners returns it beside `taskWorkspace`; the apps show the count of
the runner their Tasks opens on (the main Mac, else the first), so it
matches the list. A task change that moves the count brings the next
heartbeat forward (two seconds later); midnight can take up to a heartbeat
(a minute), and a sleeping Mac's count stays as it last sent. Convex drops
a count that isn't a positive whole number, or comes without Tasks on. An
older backend refuses the field, so the runner sends it only from 148.

## Task management by agents

With the experiment enabled, agents can pass a task id to list_tasks for
recent activity, choose project "unfiled", and use projectIds and tags on
add or edit and comment on edit in update_tasks. Edits link the current thread.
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
For an existing task agents link to it and record outcomes in its history.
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
  builtin?: 'pressing';   // matches what the Tasks badge counts; filter unused
  filter: { all: (Clause | Group)[] };  // every entry holds; up to 12
  sort?: 'added' | 'oldest' | 'changed' | 'priority' | 'due';
  group?: 'none' | 'status' | 'project' | 'priority';
};
type Clause = { field: Field; op: 'is' | 'isNot'; values: string[] };  // 1 to 20 values, each up to 200
type Group = { any: Clause[] };        // holds when one of its 2 to 6 clauses does
```

A clause with `is` holds when the task matches any of its values, one with
`isNot` when it matches none. Text values compare without case.

A group joins clauses on different fields with "or": "due today or overdue,
or urgent" is `all: [{ any: [due is [overdue, today], priority is [urgent]] }]`,
and "only the weekend ones" adds `tag is [weekend]` beside it. Groups don't
nest. The 12 counts entries of `all`, a group as one. A group of one clause
is saved as that clause, and an empty one is dropped.

| field | values | matches |
|---|---|---|
| `status` | `todo`, `doing`, `needsYou`, `waiting`, `done`, `dropped` | the status the list shows, worked out from its threads |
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

A clause whose field or op a reader doesn't know is kept as it is when the
view is saved and ignored when matching; an unknown value matches nothing.
In a group such a clause is kept too and never holds, and a group whose
clauses are all unknown is ignored, as an unknown clause is.
The filter menu's switches still apply to a view, with two exceptions so a
view never comes up empty by a switch: done and dropped tasks show in a view
whose `status` clause with `is` names `done` or `dropped`, and tasks an agent
or the librarian added show in one whose `addedBy` clause with `is` names
them, a clause in a group as well. A view's `sort` and `group` are used while it is open, and changing
either from the list's menus saves it on that view; All tasks and the
project rows keep the app's own.

Until the user changes them the views are the starters, made once the first
task list has arrived: Needs you (`status is needsYou`), Pressing
(`builtin`), Up next (`status is todo`, `list is Up next`), Backlog (`status
is todo`, `list is Backlog`), No project (`project is none`), and one view
per tag on an open task (`tag is <tag>`). Each is an ordinary view: it can be
renamed, changed, reordered or deleted. Up to 50 views. `taskViewStarters`
beside `taskViews` records that they were made, so deleting them all doesn't
bring them back; a list saved without that mark which holds only views made
from sentences never got its starters, and gets them ahead of those views.

Where they're kept: the Mac app's `desktop-settings.json` (`taskViews`, with
`taskViewStarters`), and, when the runner is connected to a backend of API
158 or later, the user's synced preferences, `userPrefs.taskViews`
(docs/protocol/connection.md, `userPrefs.get`), the one list for every
device. The phones and the website read that same field and never write
it; only the Mac makes starters, and `taskViewStarters` stays on each Mac.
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
| `tasks.parseView` | `{ text: string }` (1 to 500 characters) | `{ view?: { name, filter, sort?, group? }, unused: string[], reason?: string }` |

`tasks.parseView` asks the runner's model (as the New task box's fields are
filled, runner/src/task-autofill.ts) to read the sentence, given the
projects, the tags and list names in use and a few task titles for each tag.
Every clause is checked against the table: one with an unknown field or op is
dropped, values not allowed for its field are dropped, a project value must
be a live project's id, and a clause left with no values is dropped; a group
is kept to 6 clauses that hold up, and one left with a single clause becomes
it. "Or" between conditions on different fields makes a group; "or" between
values of one field stays one clause; the rest is joined by "and". `name`
is a few words for the left bar. `unused` are the parts of the sentence no
clause covers, in the user's words, for the app to show ("Couldn't use:
…"). `view` is left out, with `reason` in plain words, when no model can
be reached, its answer can't be read, or nothing in it holds up (no clause,
sort or grouping left); the app then lets the user add
conditions by hand. It changes nothing on the runner, starts no thread and
is refused with `-32602` for empty or overlong text. With the taskWorkspace
experiment off it answers `-32601`.
