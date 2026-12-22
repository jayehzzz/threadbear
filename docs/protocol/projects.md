# Runner protocol: Projects and schedules

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Projects

A project groups threads above folders: it can have several folders, a
thread can be in several projects, and it keeps `goals`, `state` and
`notes` that carry forward from thread to thread. Nobody has to make one:
the librarian and the agents do. Kept in `projects.json` in the data dir;
which projects a thread is in is kept with the thread.

Projects don't nest. A `parentId` that an older runner saved, or an older
app sends to `projects.create` or `projects.update`, is dropped: projects
nested inside another until 28 Nov 2026 load as projects of their own.

**Patches.** A thread loads patches from, in this order: `~/.threadbear/`,
each folder of each of its projects (the built-in ones and the patch
files found walking up from it, each folder once), then its own folder
as before. Anything from a project folder has `folder` and `projectId`
set and runs in that folder; a hook from one only runs after a turn that
edited a file inside it, matched against its `edited` glob relative to
it. Two items that would share an id get the folder's name in front, the
later one only (`poddle:convex.dashboard`). A thread in a git worktree
reads a project folder in that repo's main checkout from the worktree's
copy of it instead, and skips it when its own folder already covers it:
the main checkout is the same repo on another branch, so loading both
gave every chip twice.

**The brief.** A session is told about its thread's projects once each.
A fresh session (a new thread, a move or account change that starts a new
native session) gets the brief as instructions: each project's title,
folders, goals and state, at most about 2,000 characters in all, and that
`read_project` has the notes. Claude gets it appended to the system
prompt, Codex as developer instructions. A live or resumed session (Claude
Code ignores new instructions on a resume) hears about a project it hasn't
been told about at the start of its next message, in a line beginning
`[Threadbear project]`; a session from before projects existed gets the
whole brief that way. An agent that joined a project itself isn't told.

**Brief ceilings.** A brief keeps a ceiling, as words held for later do
(`runner/src/projects.ts`, "Brief ceilings"; Daybreak finding 219, 1 Dec
2026): the least access of the agents that changed its title, folders,
goals, state or notes. An `update_project` or `create_project` from a thread on Ask or
Auto lowers it to that thread's mode, or, when Mike allowed the change on a
card, to the access the card was shown for. The librarian's state,
folders, title and new projects come from the thread it looked at, so they
lower it to that thread's saved mode as the look began, or the least it was
ever raised from (`lowestMode`, any raise through `threads.update`), and of any other thread whose
words are in its prompt (threads waiting on it or on a topic, the threads
of open questions it's shown that aren't Mike's), never
refused; its prompt leaves project links out, and
the projects in that look's prompt are as a thread with that mode is told
them; its shortening of notes keeps the ceiling the brief had as it began. Taking folders off, and nothing
else, never lowers it. A project with none is Full: every
one from before, and every one only Mike and Full threads change. A thread
with more access than the ceiling (raised since, or put in the project
since) isn't told the brief as it stands: a fresh session's brief, a
`[Threadbear project]` line give it the brief as
it last stood at that thread's level, ending with a line saying a thread
with less access has changed it since and `read_project` has the newer one. end_turn's project note
says the title and state as the thread is told them (whose answer, to a thread above the ceiling, starts by saying parts were written by a thread with less access);
with none kept at that level (a project an Auto thread made), only the
project's id and that `read_project` has it. A change a writer at a kept
level makes (a Full thread's, one Mike allowed on a card, or Mike's own
save with `projects.update` from the app or `tb`, which counts as Full) goes
into that level's copy too, as far as it's the writer's own: a new title,
goals or state, whole new notes (any notes Mike saves), a
paragraph on the end or `editNotes` edits where they fit the copy, and the
folders it adds or takes off (Mike's whole list). A field it sets to what
the brief already says counts too, so Mike allowing on a card the words a
lower thread wrote makes them the copy's. So the card's review (the lines a
change alters) is worked out from the brief that thread is told now, not
the one as it stands. A level whose copy then says what the brief says needs none, and the
ceiling rises past it: once Mike has rewritten what a lower thread wrote,
every thread is told the brief whole again. The memory vault's copy of a
project's goals, state and notes is the one Full threads are told. An
agent's change is checked again as it's saved, on the runner that owns the
project: a thread in the project (other than the writer) with more access
than the change was allowed for, raised since `update_project` looked or
since its card, refuses it with `-32060` and nothing changes. The ceiling
and the kept briefs are in `projects.json` only, never sent to the apps or
the backend; an older draining runner (no `creationGuard`) that asks
`drain.projects` `find` gets the project as Full threads are told it, with
no ceiling, since it would tell it to its threads as it is.

Sessions also carry vault memory, and a project joined mid-session sends
its vault memory with the next message; settings.md, "Memory vault", says
what goes and when.

**The librarian** is the runner's own background job that keeps projects
up to date, on the small model (`models.*`, feature `projects`, inside the
daily budget, never for private folders). It looks at a thread when:

- its first message comes in (`first-message`), 5 seconds later, so a
  thread is filed while a long first turn is still going; that look
  never changes a project's state;
- its first turn ends (`first-turn`), 10 seconds later;
- a turn edits files outside its folder and its projects' folders
  (`new-folder`), 10 seconds later;
- it moves folder (`moved`);
- it has had turns since the last look, 20 minutes after that look at
  the soonest (`catch-up`). A catch-up is skipped, with no model call, when
  those turns edited no files, ran no commands in a repo outside its
  folder and its projects' folders, gave no link and said fewer than 400
  characters between Mike and the agent; it counts in `skippedToday`, and
  what they said still counts towards the next one;
- someone asks (`librarian.run`, `asked`);
- another thread is hibernating until it has done something (end_turn's
  `waitFor` with `until`): after each of its turns, its CLI's own too, 10
  seconds later (`waited-on`, never skipped as quiet), a stopped or failed
  one as well as a completed one (a look that read it while the turn ran
  has marked it looked at past what it said next); and, if it has said
  something since that wait began, as the wait begins, as either thread
  comes across from a draining runner (whose librarian has stopped), as
  the waiting thread comes back out of the archive (looks pass over an
  archived one; its waits are checked again too), as Mike goes back to an
  earlier message in it (an edit, whether or not its turn completes), and
  as the librarian starts (what the runner told it before then went
  nowhere, and the sweep below passes over a thread it has looked at:
  `askAboutWaits`). Only what it says after the wait was asked for counts:
  the wait's `seq` is where this thread was when the runner saw the
  `end_turn` call whose arguments stand (a refused repeat doesn't move it;
  read from its record when it's on another runner of this Mac; when the
  wait begins, for a call the runner didn't see), and what counts is
  Mike's messages and its agent's words, not another thread's message to
  it, which asks for the work rather than shows it (`saidAfter`, which
  leaves those out before it counts). So something it said before that
  call never meets the wait, and the tool says so: an agent checks first.
  The look lists the waiting threads and their `until`, each with the last
  six of this thread's messages since its wait began, and is told to judge
  from those alone: what came before is what the waiter knew when it chose
  to wait. One with no message since isn't listed. Its answer's `met`
  gives each listed one a verdict
  (`{ "<id>": { "met": true|false, "why": "what shows it" } }`). A
  `met: true` with a `why` goes to a second opinion on the strong model,
  as a topic wake does (`confirmMet`, `WAIT_MET_SYSTEM`), shown the
  `until`, this thread's title and those messages alone, as the look sees
  older ones for its other answers: one it refuses isn't met, one it
  confirms goes with its `why` rather than the look's, and one with no
  answer keeps the look's verdict. Then `waitMet` marks the wait done,
  unless nothing has been said since it began, it was set again since the
  look began, or Mike is going back to an earlier message in this thread
  or has since cut out any of the messages the look read under it. The
  waiter wakes once all its waits are done, told the thread "has done what
  you waited for", with `until`, the `why` and its latest reply since the
  wait began; that it's still working if its turn hasn't ended, rather
  than that it finished; and that this is the librarian's reading, to
  check before relying on it, and to wait again with the same `waitFor` if
  it hasn't. A wait saved before `seq` was kept counts all the thread's
  messages. On 3 Dec 2026 a look judged a wait met from the thread's reply
  of 20 minutes before, while it was mid-turn on the work, gave a commit
  it made up as the reason, and the waiter woke to be told the thread had
  finished. A private folder's thread gets no looks, so a wait on one only
  ends at its time.

Those come from the runner's events, and a turn that ends in an older
runner draining after a handover is only heard there. So on start and
every 5 minutes the librarian also queues any thread active in the last
two days with a finished turn it hasn't looked at since (`first-turn` or
`catch-up`).

A thread its own agent or Mike has put in a project (`by` other than
`"librarian"`) is theirs to file: its looks still keep its line and the
state of its projects, but never add or take out a project. Every
thread's agent is told, in the Threadbear tools' instructions, to
`join_project` early and keep the state current with `update_project`.

One look at a time, the soonest due first. A look sends the model the
project list (title, folders, goals, one line of state) and the thread's
title, folder, first message, last few messages and the folders it edited
in, and gets back the projects the thread belongs in with a short reason
for each, a new project when none fits, and a new `state` for a project
the thread moved on. What it decides takes effect straight away: the
thread gets `projects` (`by: "librarian"`, `why` the reason, replaced by a
later look's) and a `system.note` saying so ("Put in Threadbear"), and
Mike can take it out (`threads.setProjects`), after which it's never put
back. It never takes out a pinned project or one an agent added.
A project the thread isn't in yet needs a reason that says it fits: an
id with no reason, or one like "Not that; ignore", is dropped and
logged, and a thread nothing clearly fits stays unfiled.

The folders it gives a project (a new one's, or `addFolders`) are only
repos no other project has, sits inside or holds, and never a folder in
a git worktree: a guessed folder pulls in every later thread that works
there. A new project whose repos all belong to other projects isn't made
(the thread is that project's work), though one with no folders at all
(a house job) still is. Mike and agents can still share a folder between
projects on purpose.

Leaving a project out of its answer doesn't take the thread out of it, so
it doesn't flap from turn to turn. A look takes the thread out of one of
its own guesses when its answer says to (`leave`, with why: "Took it out
of Convex components directory: not a components thread"), on any look,
and also when a move or an ask leaves it out. That isn't remembered as a
no the way Mike's is: a later look can put it back. Looks are listed in
`LibrarianStatus.recent`.

Looks (and icon picks) run on the Claude pool, like every small job.
Without a pool with a Claude login (`models.pool` null, or a pool with
none), or while every login in it is out of room, the queue waits
(`state: "off"`) and tries again later.

**Titles.** A look also says whether the thread's title still fits, and
gives a new one when the work has moved on or the title is only its first
message's opening words. It takes effect straight away, tidied like any
model title, and the look's entry says so ("Renamed it ..."). Never on a
`first-message` look (the title model has only just named it), never over
a title Mike or an agent set (`titleSet`), and not if the title changed
while the model was answering. A librarian title doesn't set `titleSet`,
so a later look can rename it again. No extra model call: it's the same
look.

The same look renames a project the thread is in whose name has gone out
of date: the thing it's about was renamed ("Chrome browser control" after
Paws became BrowserBear), or the work got a name of its own. The entry
says "Renamed <old> to <new>", and the project's `titleBy` becomes
`librarian`. Never on a `first-message` look, and never a project Mike
named (`titleBy`, else `createdBy`, is `mike`): one he made or renamed in
the app, or one an agent named because he asked (`update_project`'s
`mikeAsked`). The prompt marks those, and a name it sends for one anyway
is dropped. Names from the librarian or an agent can be renamed again.

**Icons.** The librarian gives each project an icon and keeps it up to
date. It looks through the project's folders for the picture the project
already has, by file name and place, no model needed: an Xcode
`AppIcon.appiconset`, an `.icns`, an `apple-touch-icon` or `icon-512.png`,
a Chrome extension's or Expo app's manifest icon, a picture named after the
project in an `icons/` folder, then favicons and logos. Wide pictures,
template (menu bar) icons, other image sets, and anything under
`node_modules`, build output, docs or tests are passed over, as is one
under a folder named for something else (`public/inventory/icon.svg` is
the inventory's). A manifest's icon counts only if it's named like a
picture and is a file of the repo's own, not a link out of it. The best is
copied in, so the app never reads a repo, and only if its bytes say it's a
picture; on Linux ImageMagick gets it with its decoder named (never one it
picks, as its MSL and MVG ones are scripts). A picture is a candidate, and is copied, only when its own
structure, read here without decoding it, says how big every picture in it
is and that's within the icon budget (`runner/src/icon-budget.ts`: 4096 px
a side, 4096 x 4096 px and 64 MB decoded in all, at most 32 pictures in an
`.ico` or `.icns`), so a small file that says it's 60,000 px square is
never decoded (Daybreak, 24 Nov). Only PNG (whole and well formed, not
animated, its compressed text and colour profile within 1 MB inflated), ICO
(PNG or uncompressed bitmaps) and ICNS (PNG and the old fixed-size
elements; no JPEG 2000 or nested sets) are icons. JPEG and WebP aren't, as
what a decoder makes of them can't be told from their headers for sure, and
nor is SVG: it's a program for its renderer more than a size, and three
review rounds each found a way past a check of its text (a picture inside
it, CDATA, namespace prefixes, CSS sizing, a mask fan-out), so it waits for
a real parser. What's copied is the one read and checked, made into a PNG
of at most 256 px (ImageMagick also told the budget), never the file as it
was: when the best picture can't be made into one here (an `.icns` on Linux) the next best is tried,
and with none the project gets a symbol. A copy an older runner kept that
isn't such a PNG (the repo's file as it was, or an SVG) is dropped as the
runner starts, before any app is sent its path, and the project goes back
to automatic (even one Mike chose); the phone is sent no picture outside
the budget. The desktop app decodes an icon (only a PNG) within the
same budget. It
looks again a few seconds after a project is made or its folders change,
and every hour at all of them, copying again when the file has changed or
a better one has turned up. A project with no picture gets an SF Symbol:
one small-model call (feature `projects`, in the budget, not while paused,
never for a private folder) choosing from a fixed list. One Mike chose
(`projects.setIcon`) is never swapped for another by the librarian, but
a chosen picture is copied again on the hourly look when its file
changes (still his), and keeps its last copy if the file goes. One an
agent chose (`update_project`'s `icon`) is the same until the repo gets
a new icon of its own: the first look after the choice notes the best
picture the folders have then (`repoBest`, kept in the runner), and a
different one later, or that one changed, sends the project back to
automatic and the librarian puts it in. So a picture made for a project
with none gives way to the app icon it gets later, while a choice made
over a picture the repo already had stays (Mike, 18 Dec 2026).

**No fix threads.** From 30 Oct to 2 Nov 2026 a look could start a thread
to fix a problem Mike mentioned with his tools. It was removed before going
public: on someone else's Mac it started threads that edited and landed
code they hadn't asked for, and Mike starts those threads himself or has a
schedule look for them. A look gets a message's words but not its images,
so each message with images is marked as having some. An older
`librarian.json` may still hold `fixes`, which is ignored.

**Links.** A project keeps up to 8 links: the places Mike keeps going
back to for it (its live site, admin page, dashboard, store listing), not
one-off pages or pull requests. The app shows them at the top of each of
its threads' Highlights, under the project's icon and title. Agents set
them with `create_project` and `update_project` (`links` replaces them,
`addLinks` adds or retitles by url, `removeLinks` takes some off), and
Mike with `projects.update`. The librarian's look can add ones the
thread's messages give for a project the thread is in (`links` in its
answer): only a url that's in what it was sent, never more than 8, and it
never takes one away. Merging two projects keeps both lots.

**Agents** have tools for projects (see Tools for agents):
`list_projects`, `read_project`, `create_project`, `update_project`,
`join_project` and `leave_project` (each for their own thread by default).
`create_project` and `update_project` had a `coordinator` argument until
project coordinators were removed (16 Dec 2026). A session resumed from
before still sends it: it's taken, ignored, and the answer says so.
An agent's join is pinned. `update_project` changes notes three ways:
`editNotes` (a list of `{ old, new }`, like Claude Code's Edit: each `old`
must be in the notes exactly once, after the edits before it, and an empty
`new` takes it out; one that doesn't match refuses the whole call),
`appendNote` (a paragraph on the end, which can follow `editNotes` in the
same call) and `notes` (all of them, for a restructure; not with
`editNotes`). The runner that keeps the projects reads, edits and saves
the notes in one step (`editNotes` on it, a `drain.projects` op too), and
after a card it refuses the call if the notes aren't the ones judged.

### Tasks

See [Tasks workspace](task-workspace.md) for the optional global view and activity.

With the `projectTasks` experiment on, every project has its own tasks, a
Linear-style list that threads, the librarian, sweepers and Mike all keep.
They're kept in Convex (`projectTasks`, API 122), so the phone and the web
read the same ones; the runner follows the table and keeps a copy in
`tasks.json` in the data dir, which is the store itself with sync off or a
backend before 122. The app only talks to its runner.

From API 160 the runner follows only what changed: `sync:projectTasksSince
{ key, runnerId, since? }` answers `{ tasks, newest?, more? }`, every task
without `since`, else those written at or after it, oldest first. Every
write stamps the row with Convex's time (`changedMs`, never sent out). The
runner asks again from just past `newest`. A write's time is when it
started, so one that started first can land second: 60 seconds after
hearing writes it reads once more, in a query of its own, from before them
(60 seconds before `newest` after every task), and only that answer moves
where the next one starts. So a change is two reads of its row, not the
whole list. `more` (more changed than one
answer holds) sends it back to every task; twice in a row, or on the answer
of every task (more tasks than one answer holds), and it stays on every
task until it restarts. It reads every task when it starts, which is
how anything gone from Convex goes from its copy: only the runner deletes
its tasks (the main key acting for it could too, which nothing does, and
this runner wouldn't hear it until it restarts). Ids it deleted are ignored
from then on, as an answer on its way can still hold one. A Convex row
heard while its own change was on its way is taken once that lands unless
it's older, even at the rev of a refused write's answer (a scrub keeps the
rev): the live query ends on the latest copy. Until some row has a time it stays on every task. Against an older
backend it follows `sync:projectTasks`, the whole list, and moves over on
its next 30-second check once the backend reaches 160.

An explicit task reference in a desktop message is ordinary Markdown text,
`[#41 Short title](task:t_1234567890)`. The ID after `task:` is the task
tool's full ID. Numbers alone can repeat across projects. Readers without
task chips keep the words. A reference never changes the task. The note
before an agent's turn names the tasks its message references, by ID, for
the agent to read with `list_tasks`; Draft a thread puts only the chip in
the draft, not the task's words.

```ts
type ProjectTask = {
  id: string             // "t_" and 10 letters and digits
  number: number         // 1, 2, 3 in each project, shown as #41
  projectId: string
  type: "task" | "question"
  title: string          // short and plain, at most 80 characters
  state: "todo" | "doing" | "waiting" | "done" | "dropped"
                         // a question is open in todo and solved in done
  owner?: { kind: "you" } | { kind: "agent" } | { kind: "person"; name: string }
                         // none: an agent's task, or Mike's question. "you"
                         // only for what Mike must do himself (sign in, pay,
                         // decide); work he asks an agent for is "agent".
                         // A question or "you" task shows in Needs you, or
                         // In progress while a linked thread runs.
  parentId?: string      // nests under another task of the same project
  details?: string       // markdown, at most 2,000 characters
  answer?: string        // a question: what settled it
  options?: { label: string; does?: string }[]   // a question's choices
  due?: string           // ISO date or time
  list?: string          // lightweight group inside the project ("Backlog", "Milestone 2", "Ideas"), at most 40 chars (API 131)
  priority?: "urgent" | "high" | "medium" | "low"  // API 131
  kind?: "feature" | "bug" | "chore"               // task flavor when type is "task" (API 131)
  links?: { title?: string; url: string }[]        // up to 8 http(s) links (API 131)
  threadIds: string[]    // the first is where it came from, the rest work on it
  order: number          // sorts it among its siblings, lowest first
  by: "you" | "agent" | "librarian"
  rev: number            // goes up by one each write
  createdAt: string; updatedAt: string; closedAt?: string
}
```

A runner keeps at most 4,000 tasks (closed ones count) and, under a runner
key, 4 MB of them, 24 KB a task: past that Convex answers a new one `full`
and it isn't kept (docs/protocol/keys.md, "Caps"); the runner refuses a new
one past 4,000 itself, so the agent hears why.

Nesting goes as deep as it likes, never in a loop, and only inside one
project. Taking a task out drops its children too (state `dropped`); done
and dropped tasks stay listed for 30 days after `closedAt`.

**Questions fill in by themselves.** When a thread in a project moves on
without waiting on the user in Needs you, the librarian's look (above) lists
lingering open questions about where the project goes next
(`questions: [{ title, details? }]`), added as `type: "question"` with
`by: "librarian"` and the thread in `threadIds`, unless an open one says the
same (threads already waiting on Mike in Needs you surface directly in
Highlights and aren't duplicated as project questions). Its answer also names
any of the project's open questions settled or shipped in that thread
(`solved: [{ id, answer }]`): they move to done with the answer. Agents can add
and close them too, with `update_tasks`. Mike can resolve any of them with an
optional note, drop them, or start a linked discussion thread directly from
Highlights or the project page.

**Stale ones get closed.** Once a day (the first pass 15 minutes after the
runner starts) the librarian takes each project's open tasks and questions
nobody has changed in 7 days, or 12 hours past their `due` (a date alone
ends at the next local midnight), at most 25 a project. It asks the small
model with the project's brief, notes and its 12
latest threads which are settled (`done`) or overtaken (`dropped`), each with
a few words why. Only unchanged tasks are closed, the why added
to `details` as "Closed by the librarian on <date>: ..." (and as a question's
`answer` when done), and a Librarian entry with reason `tasks` names them.
When the details are full the note goes in a free resolution field instead.
Tasks with open descendants stay open. For other tasks left open,
`librarian.json` keeps a task digest and review time so a runner update
doesn't repeat a review within 7 days unless the task changes.

| Method | Params | Reply |
| --- | --- | --- |
| `tasks.list` | `{ projectId? }` | `{ tasks: ProjectTask[], on: boolean }` |
| `tasks.create` | `{ projectId, title, type?, state?, owner?, parentId?, details?, options?, due?, list?, priority?, kind?, links?, threadId?, autoTitle?, autoFields? }` | `{ task }` |
| `tasks.update` | `{ taskId, rev?, title?, type?, state?, owner?, parentId?, details?, answer?, options?, due?, list?, priority?, kind?, links?, addThread?, beforeId? }` | `{ task }` |
| `tasks.delete` | `{ taskId }` | `{ deleted: string[] }` |

`autoFields` (the New task box) lists the fields Mike left on automatic,
from `title`, `list`, `priority`, `projects`, `tags`, `due` and `kind`;
`autoTitle: true` is the older way to say `title` alone. `title` in it
says `title` is a rough one and `details` is everything typed. After
answering, the runner asks Opus once (`task-autofill.ts`, feature
`task-titles`, `strong`) for those fields from the details (or the title,
for a short line), with today's date, the live projects and the tags in
use, each with up to three titles of the tasks that have it most
recently (none from a private folder's project), so a tag that says when
or where rather than what ("weekend") goes on tasks like those it's on.
It sets the ones the words give a reason for with `by:
"librarian"`: a list only Up next or Ideas, a due date not in the past,
projects it knows, at most three short tags. A field changed meanwhile
stays. No pool, no room, an unreadable answer or a private folder leaves
the task as saved. A title that isn't being rewritten is read with the
details. An older runner ignores `autoFields`.

With runner.json's `tasks.alwaysDue` (off unless `true`; Mike's runners
set it), an unfiled task with `due` asked for and none set always gets a
date: the model is told to give the day the words name, else the soonest
sensible one (today or tomorrow for a quick message, call or reply, the
coming weekend for chores, errands and jobs at home), null only for an
idea. When it gives none, or the model fails or answers unreadably, the
runner sets the coming weekend in local time (`weekendDue`: Monday to
Friday the Saturday, Saturday the Sunday, Sunday the next Saturday). Not
for a task on Ideas or being put there, one the model files in a project,
one closed meanwhile, or one whose due date was set meanwhile.

The phone's New task box asks the same through Convex (`phone:createTask`'s
`autoFields`, API 153, below): the row carries them as `autoFill`
(`sync:projectTasks` gives it), and the runner that hears one, saved in the
last 7 days (the Mac may have slept since) and not filled before, fills it
by the same path as `tasks.create`: `autoFilling` until the model answers,
then `autoFilled`. It keeps `autoFill` off its own copy, so its next write
drops it from the row; when the model changes nothing, it writes the row
back as it is once the model has answered, so the row stops asking.
`tasks.json` keeps the ids it has filled (`autoFillHeard`, for 7 days), so a
restart, a later snapshot or an older runner writing the row back as it
heard it doesn't fill one twice. A fill still running when the runner stops
is listed too (`autoFillRunning`, each id with the fields still to fill), and
starts again when its row is first heard after the next start, on Convex's
copy, for those fields less any the model filled before it stopped, any set
elsewhere meanwhile (no longer in the row's `autoFill`, or changed) and any
a change made here, still on its way, sets. A model answering while the
runner hands over leaves it listed. A row heard while a change made here
is still on its way isn't filled for the fields that change sets. An older runner leaves `autoFill` alone,
and `sync:putProjectTasks` takes it back from one.

Until the model answers (or gives up after 90 s), each task the runner
sends also carries `autoFilling`, the fields it's still filling in
(`title` only for long text), from the create reply and the first
`tasks.updated` on; a field someone changes meanwhile drops out of it. Kept
in memory on this runner only. The Mac app draws those fields as pulsing
grey bars, the row with a turning arc for its status and a grey italic
title while a better one is coming.

Each task the runner sends carries `autoFilled`, the fields the model
filled (and `projects` at once when one was sent to be checked), kept in
`tasks.json` on this runner only. A field leaves it when anyone else
changes it; the app shows "auto" beside those.

`tasks.delete` removes a task for good, with its subtasks, comments and
history, and answers every id it removed. Only the user's app calls it (the
agents' tools only drop). The runner keeps the ids in `tasks.json` until
Convex has deleted them too (`sync:deleteProjectTasks`, API 146), and ignores
those rows meanwhile; against an older backend it refuses, so the task is
dropped instead. An older runner answers "no such method".

`null` clears `owner`, `parentId`, `details`, `answer`, `options`, `due`, `list`, `priority`, `kind` or `links`.
Against a backend before API 131, the runner keeps `list`, `priority`, `kind` and `links` locally in `tasks.json` and strips them on Convex writes while preserving them across Convex snapshots. A
`rev` that isn't the task's refuses the write (someone else changed it), and
the app loads it again. `tasks.updated` carries `{ projectId, tasks }`, the
project's whole list, after every change. With the experiment off `tasks.list`
answers `on: false` and an empty list, and writes refuse.

The iPhone and the website read and tick them in Convex directly (API 124),
so a tick lands while the Mac sleeps. `phone:projectTasks { token,
runnerId, projectId }` gives the project's open tasks and those closed in
the last 30 days, in order. `phone:setTaskState { token, runnerId, taskId,
rev, state: "todo" | "done" }` ticks one off or opens it again, from the
`rev` the app showed: it answers `{ rev }`, or `null` when the task changed
meanwhile (the app shows the newer one). The runner follows the table and
takes the change. `phone:createTask { token, runnerId, projectId, title,
type?, parentId?, details?, threadId? }` (API 126) adds one as Mike's (`by: "you"`), at the end of
its list or its parent's, numbered after the project's highest; a runner
adding one at the same moment can give the same number. Since API 147 it
also takes `details` (up to 2,000 characters, blank is none) and `threadId`,
the thread it was saved from: that thread must be on `runnerId`, or it's
refused (`notFound`). Since API 153 it takes the New task box's fields too,
only on a capture (`projectIds` or `tags` given, or `unfiled`; otherwise
`badArgs`): `autoFields` (any of `title`, `list`, `priority`, `projects`,
`tags`, `due`, `kind`, repeats dropped, anything else `badArgs`), kept on
the row as `autoFill` for the runner's model (above), and the ones picked by
hand, `list` (blank is Backlog, up to 40 characters), `priority` (`urgent`,
`high`, `medium`, `low`), `due` (a real day as `YYYY-MM-DD`) and `kind`
(`feature`, `bug`, `chore`). For long text the phone sends all of it as
`details`, a title cut to 80 characters and `title` in `autoFields`; a short
line gets no new title, as on the Mac. A phone sends them only to a backend
of 153 or later. It goes on the created activity as its `threadId` (the
task's history links back to it), not in `threadIds`, as the desktop's Save
as task leaves it (task-workspace.md, "Follow-up suggestions"): a linked
thread's work would show the task as doing. The Done card's Save as task on
the iPhone and the website sends both, and only to a backend of 147 or
later; the runner takes `details` with the rest of the row. A sign-in may add 30
every ten minutes and 200 a day, and the deployment takes 60 and 400 in all
(`TASK_ADD_LIMITS` in `convex/phone.ts`); past one it throws `rateLimited`,
"Too many tasks added for now. Try again in N minutes" (or hours). A runner
over its task cap still takes Mike's, but not once its kept counts are at
twice the cap in rows or bytes (`full`); a runner without counts yet gets
them made by a job after its first add (`phone:countTasksOf`). A refused add
writes nothing, and anything refused is refused before the project's tasks
are read. On the iPhone the list is a sheet: tap the project in a
thread's title, or a project under Projects in the Inbox's top bar.

The phone's Tasks screen changes the rest of a task the same way (API 155):
`phone:updateTask { token, runnerId, taskId, rev, patch }`, where `patch`
holds any of `state` (all five), `list`, `priority`, `due` (a real day as
`YYYY-MM-DD`), `details` (each of these `null` to clear), `projectIds` and
`tags` (`[]` for none) and `title`. A field left out stays as it is. It
writes the row as `tasks.update` would have: the title cleaned the same way,
a blank list or details is none, repeated projects and tags dropped, closing
sets `closedAt` and reopening takes it off, and dropping a task drops the
open tasks anywhere under it (each its own history entry). Each changed task
gets one history entry, `by: "you"`, in the runner's words for the same
change ("To do → Waiting · priority none → high", `runner/src/task-changes.ts`).
A field the patch names leaves the row's `autoFill`, so the runner's model
doesn't fill it over Mike's choice; the runner, hearing the row, stops showing
a field changed there as automatic, and a new state settles a closing note
(task-workspace.md, "Closing on the done card"). It answers `{ rev }`, the same
`rev` when nothing would change (nothing written), or `null` when the task
changed meanwhile, as `setTaskState`. A missing task is `notFound`, a missing
project `notFound`, anything else wrong `badArgs`; `projectIds` and `tags`
need Tasks on that runner. With Tasks on a change also counts against
`setTaskState`'s allowance (200 every ten minutes a sign-in, `SEND_LIMITS`),
"Too many task changes for now". A phone calls it only on a backend of 155
or later; `setTaskState` stays for older phones.

### Adding tasks from a shortcut

`POST /tasks/add` on the deployment's `.convex.site` adds a task from one of
Mike's own shortcuts (an iPhone Shortcut, a script) while every Mac sleeps,
with a key that can add tasks and nothing else (`convex/taskCapture.ts`). A
phone token would work, but it reads every thread and runs out within a
year. Send `Authorization: Bearer <key>` and JSON `{ title, details? }`; it
answers `{ number, title, text }` (`text` is "Added #N: title", for the
shortcut to show) or `{ error }` with 401 for a bad key, 400 for a bad
title or details (text only, checked as `phone:createTask` checks them),
413 past 8 KB, 429 past the limits, and a bare 500 for anything else. Other
fields are ignored. A title past 80 characters (a dictated one) becomes
its first words and an ellipsis, with the whole of it at the top of the
details, as the New task box does. The task is unfiled, in Backlog, as Mike's (`by:
"you"`), and the runner takes it as it takes a phone's: the row's `autoFill`
is `list`, `priority`, `tags`, `due` and `kind` (never `projects`, so it
stays unfiled), with `title` first only when the title was cut, so the
model fills those in (above). The key counts
against limits of its own the size of a sign-in's (keyed by the start of
its hash, so a new key starts afresh), and the deployment's
`TASK_ADD_LIMITS` beside the phones'.

It's off unless the deployment has both `TASK_CAPTURE_RUNNER` (the
runner's id) and `TASK_CAPTURE_KEY_SHA256` (the key's SHA-256 in hex). Only
the hash is kept there; setting a new one turns the old key off at once.
Tasks has to be on for that runner, or every add is refused.

Agents get two tools: `list_tasks` (a project's tasks, open ones nested,
done ones with `all`) and `update_tasks` (`add` and `edit` lists in one
call). `read_project` lists the open ones, and a thread's brief says how
many there are.

Project tasks replaced Notion task boards (2 Dec 2026). A `notion` on a
project saved by an older runner is dropped when it loads, and a `notion`
from an older app or session (`projects.update`, `update_project`) is
ignored. An older runner may still send `notion` and `tasks` on a
Project: apps ignore them.

## Schedules

Restricted updates, deletes and manual runs bind the execution inputs the
caller saw. API 120 compares those inputs in the backend transaction too.
A remote manual run carries its caller's access ceiling and is checked
again against its receiving thread or new-thread mode before delivery.
Older runners cannot claim bound requests; an older backend refuses these
restricted mutations until updated.

A schedule sends a message at a set time, once (`at`) or over and over
(`cron`), like Convex's scheduled functions and crons. It either sends to
a thread that already exists or starts a new thread each time. They're
kept in `schedules.json` in the data dir. Its
top-level `history` holds recent outcomes by schedule id and creation time.
Only `schedules.history` reads them for the desktop. They never go into the
schedule records, sync writes or `schedules.updated`.

The desktop composer's quick send times (beside Send, and its right-click)
are ordinary one-off schedules with `at` filled in, made through the same
editor and `schedules.create`, with no call of their own: tonight at 21:00
and tomorrow at 09:00 in the app's zone, or a minute after a known reset.
The reset is when the box's login, or the first of its pool's logins of
the box's provider, has room again as `backAt` in `runner/src/pools.ts`
works it out (every 5-hour or weekly window under 1% has reset; blocked
with none, its tightest), or with room, the next reset of a used window.
Stale readings, a signed-out login or a missing reset give none. A pool's
schedule keeps `poolId` (and `provider`), so the run still picks its login.

- **Cron.** Five fields: minute, hour, day of month, month, day of week
  (0 or 7 is Sunday), with `*`, lists (`1,15`), ranges (`1-5`), steps
  (`*/15`, `9-17/2`) and names (`jan`, `mon`). When both day fields are
  restricted, either one matching is enough, as in standard cron. Read in
  `timezone`, or the Mac's own zone. A time that doesn't exist on a
  daylight-saving day runs at the first minute that does; one that happens
  twice runs once.
- **Ceilings.** A schedule that sends to a thread keeps a ceiling: the
  most access that thread may have when a run reaches its agent
  (`runner/src/schedules.ts`, "Ceilings"; Daybreak finding 162, 22 Nov
  2026). One a thread on Ask or Auto set up for another thread has that
  thread's own mode (or, if Mike allowed it on a card, the other thread's
  access as the card showed it), and so does one it sets up for itself
  (after a `/clear` its words are no longer in what its agent reads);
  Mike's (the app, `tb` outside a thread, the phone) and a Full thread's
  have none. A run to a thread that's above its ceiling now isn't sent: the run
  says `Paused, not sent: …`, a repeating schedule pauses, and the thread
  gets a `system.note` and goes to Needs you, with no turn. Mike resuming
  or changing its words (the app, `tb`, the phone), or his Run now, lifts
  the ceiling; a limited thread rewording, resuming or giving a new check to one (what a
  check prints goes into each run) lowers it to its
  own mode (never lifts it, even through a card, which shows only what
  changes; the thread it sends to included), and a
  limited thread's Run now goes by the higher of its mode and the
  ceiling. Over RPC, `ceiling` (and `schedules.run`'s `by`) left out is
  Mike's; the RPC gate puts a thread's own in, whatever it says. A
  schedule on another Mac is lifted on that Mac: a resume or Run now from
  this one reaches it only as the backend's row or run request, which
  carry no ceiling. Ceilings are kept on the
  Mac the schedule runs on (`schedule-ceilings.json` in the data dir,
  bound to the schedule's id, creation time and thread), never in the
  backend's row; one with none kept (made before 22 Nov 2026, or one that
  only came through the backend) is bound the first time the runner sees
  it, at its `createdBy` thread's saved mode then (Ask if that thread is
  gone or none is named), so existing ones carry on as they were. A
  moved thread's schedules take the lower of the ceiling they had on the
  Mac they came from and the thread's saved mode as it arrives. The
  ceiling goes with the queued message (and to a draining runner, as
  `drain.sendScheduled`'s `ceiling`, which that runner checks again and
  refuses rather than queue), and is checked again as the message leaves
  the queue (`runner/src/runner/ceiling.ts`). A run for a thread a
  draining runner has that doesn't say its access (busy there) is tried
  again rather than held.
- **Sending.** The message starts with a line saying which schedule sent
  it, `[Scheduled: "<title>", <whenText>]`, so the agent knows Mike didn't
  just type it, and its `user.message` has `origin: "schedule"` and
  `scheduleId`. A message for a thread that's busy waits for the running
  turn to end (it doesn't go into it), then starts its own turn. While it
  waits, only the newest queued reminder per schedule is kept,
  so rebooking a long-running job's check-in cannot build a pile. Messages
  from Mike and other threads can still join the active turn. If a message
  has to wait for a fresh CLI, it goes before scheduled reminders; other
  messages keep their order. Queued runner notifications also yield to
  ordinary messages. When an ordinary message reaches the agent, pending
  automatic inputs are marked `beforeMessage: true` in `QueuedSend`.
  If the agent then ends with archive, snooze or waitFor, those older
  inputs are held through that wait instead of overriding it. This also
  applies when ordinary input joins a background-opened CLI turn. Inputs
  arriving later still prevent putting the thread away. An older reminder
  delivered later tells the agent that newer instructions take precedence.
  An interrupted, unread peer message is queued again ahead of automatic
  inputs; saved interrupted user messages hold automatic inputs until the
  user writes again. A fresh ordinary peer message is told to keep stopped
  work paused; it never carries or settles the unread user request. Retried peer inputs carry `retryAfterInterrupt: true`
  and count as automatic redelivery, so a saved user cancellation holds them
  too. Held queues release idle CLIs and survive crash recovery. Old queues are compacted to the latest reminder
  per schedule, with a durable local note for each superseded delivery so
  retrying a lost reply cannot bring it back. Reminders carrying check output
  are preserved separately: that output may contain items no longer in the
  check's storage, except that the same text queued again from one
  schedule (a check printing the same thing every tick while the thread is
  busy) keeps only the newest copy. New queued sends carry `preserveSchedule: boolean` from
  the scheduler, so a quoted check report in the reminder's own text does
  not disable coalescing. Legacy queues infer this from the check suffix,
  conservatively retaining held-check notices too. Repeated Run now requests
  also replace a pending reminder
  from the same schedule; they cannot hold up ordinary messages. Pausing a
  schedule does not retract its already accepted message. Deleting one
  does: its reminders still queued for the thread are dropped, each with
  the same `supersededReminder` receipt, whether it was deleted here or the
  backend's rows stop showing it. A draining runner keeping the thread is
  asked with `drain.dropScheduled { threadId, scheduleId }` → `{ dropped }`
  (`moved` once the thread has come across, when the primary drops them
  itself); a draining release without the method keeps its queue. The
  runner also remembers the schedules deleted while it runs (and any its
  first backend snapshot leaves out that its saved copy had), and drops
  their reminders before a turn would start, however they reached the
  queue: adopted in a handover, a retried send, a receipt that failed. A
  thread kept by a draining runner receives it there through
  `drain.sendScheduled { threadId, text, scheduleId }` → `{ turnId }`,
  with `origin: "schedule"` and `queue: true`, once its turn ends and
  background work is all that keeps it there. Until it can start the turn
  immediately, the run stays due on the primary: recovery after an old
  runner crashes discards its unsent queue. A slow draining process holds
  only its own schedule's send, while other schedules continue.
  After 12 hours on the old release, scheduled messages wait for handover
  so recurring check-ins can't keep resetting its quiet spell.
  A draining release that
  doesn't know this method leaves the run due until its thread comes across.
  Supersession receipts are `system.note` events with
  `supersededReminder: <messageId>`. Their `turnId` is the active turn, or
  absent between turns: the discarded reminder never owned a running turn.
  Clients ignore the optional receipt metadata and fold the note normally.
  New primaries use `drain.sendScheduledOnce { threadId, text, scheduleId,
  run, since?, preserve? }` instead. Optional `preserve` carries that same
  check-data flag across handovers; older runners may omit it. `run` identifies
  the cron slot, one-off slot and
  accepted run count, or backend Run now request; rearming a consumed
  one-off time gets a new id, while manual cron runs leave its due id alone.
  `since` is its earliest possible delivery time, bounding the log lookup.
  The lookup includes five minutes before it for clocks on other runners.
  the schedule, thread and run produce a stable message/turn id. Both the
  draining runner and a primary that adopts it acknowledge an already
  logged delivery instead of sending again after a lost reply. A message
  logged before `turn.started` failed is reused when that start is retried.
  The old method remains for older primaries; a draining release without
  the keyed method leaves the run due until handover. Falling back would
  restore duplicate deliveries after a lost reply, so it isn't used.
  An archived or snoozed thread comes back to the inbox, as with any message. One it
  brought out of the archive (`unarchivedBySchedule` on the record, with who
  had archived it) goes back, archived by them again with a `system.note`,
  when that run finishes with `needs: "nothing"` and nothing left running
  or queued; one that needs Mike, fails or waits stays out. Mike writing to
  it, or archiving or unarchiving it himself, clears the mark.
- **New threads** get the schedule's title and settings and are made the
  way `threads.create` makes them; with `starThreads` each starts starred
  (`starredAt`, the Starred section). The backend stores it from API 100,
  and a runner sends it only to a backend that has it. One with a `poolId` starts on that
  pool's pick of its logins at the time (Which login), and stays in the pool.
  Unlike a thread Mike starts, it doesn't change the login or pool the
  next new thread starts on. Their summary's `schedule` says which
  schedule started them, so a client can mark them as scheduled. A repeating schedule whose last thread is
  still starting, running or waiting on Mike skips that run
  (`lastRun.outcome: "skipped"`) rather than pile up threads.
- **Late runs.** The runner checks at least every 30 seconds, so a Mac
  that was asleep (when timers stop) catches up soon after it wakes. A run
  that was due while the runner was stopped or the Mac slept happens once
  as soon as it can, however many were missed; then `nextRunAt` is the
  next time after now. While the runner is restarting, a due run waits for
  the new one.
- **Failures.** A run that can't send (the folder or account has gone)
  records `lastRun.outcome: "failed"` and a `note`, and a repeating
  schedule carries on next time. Deleting a thread deletes the schedules
  that send to it.
- **Runners.** With sync on and a backend of API 9 or later, schedules
  live in the backend's `schedules` table rather than `schedules.json`,
  so every runner sees one list and a schedule can be made for another
  runner (step 6, docs/archive/step6-plan.md). Each row names its `runnerId`, and
  only that runner sends it. The runner keeps a live subscription to the
  table (`sync:schedules`) and a copy in `schedules.json` (`version: 2`)
  for when the backend can't be reached. Its own timer finds a due run,
  as above; before sending it takes the run with `sync:claimSchedule`,
  which says no unless the row is still due at that `nextRunAt` and
  nobody holds it (a claim lasts 2 minutes), so a run is sent once even
  while two runner processes share a `runnerId` in a handover. The
  holder takes it again every 45 seconds while it checks, sends and
  records the run (a check can run 5 minutes), asks once more just before
  the send and sends nothing if it's no longer its, and keeps it until
  `sync:scheduleRan` gets through: a lapsed claim let the other process
  send the same run again. What it
  sends is the claimed schedule as it is once the claim (and its check)
  come back: still there, still this runner's, and the same schedule
  (`createdAt`), or nothing is sent and the claim is let go. The main Mac
  reads every runner's rows, so a row another runner's key saved under a
  deleted id must never be sent in place of the one it claimed. Then
  `sync:scheduleRan` records it and the next time. Until the backend has
  that, the row still says the run is due, and once the claim lapses it
  would be sent again (THREADBEAR-15: a daily schedule sent twice when the
  network dropped as it was recorded and a self-update's new runner read
  the row). So the run is written to `schedule-runs/` (a file each) first
  and tried again every tick until `scheduleRan` lands, by the next runner
  process if need be, and meanwhile laid over the row the subscription
  brings, so it isn't due again here; the `nextRunAt` it ran at is never
  claimed again. If the row was edited meanwhile but still says that time,
  the run takes the row's `updatedAt` and is told again. `scheduleRan`
  counts a run it already has (same `lastRun` time, outcome and thread)
  once, and one older than its `lastRun` (left in flight by a runner
  process that has gone) changes nothing but the claim. A runner key's
  schedule keeps 400 bytes of its 16 KB for that run record. Making, changing and
  deleting go straight to the backend and answer once it has them; with
  no backend reachable they fail with `-32000` saying so. A transport
  failure includes known network error codes or timeout/abort names from
  its causes (for example `ECONNRESET` or `TimeoutError`), without copying
  cause messages, addresses or request data.
  Saves are not retried automatically: a lost reply may follow a committed
  write. Pausing, deleting or editing a schedule leaves messages already accepted
  into a busy thread's queue as they were when sent. Nothing fires
  without the backend. After a failed first heartbeat, the runner retries
  after 1 second, doubling the delay up to a minute until it hears the
  backend, so a brief startup outage doesn't hold schedules for a minute.
  Key refusals and rate limits keep the normal minute interval. Once the
  first heartbeat succeeds, heartbeats stay a minute apart.
  The first time a runner meets a backend of API 9
  it moves its own `schedules.json` up, under its `runnerId`, and from
  then on the file is only the copy. With sync off, or an older backend,
  schedules stay the runner's own file as before.
  From backend API 48 a runner reads the table once with
  `sync:schedulesSince` and then only the rows written since, plus the ids
  gone (`scheduleGone`, kept a day): after the whole table from 10 seconds
  before it, then from just past the newest row heard, and 10 seconds after
  hearing rows once more from before them, for a write that started first
  and landed second. So a change is two reads of its row. A claim doesn't
  count as a write for this. An older
  runner goes on using `sync:schedules`.
- **Checks**. A schedule's `check` is a
  shell command run first, in its folder, each time it's due
  (`src/schedule-check.ts`). For a thread still on a draining runner, its
  folder comes from that runner's thread summary. If the summary isn't
  available during handover, the run waits and a new check approval is
  refused until the folder is known; it never falls back to the runner's
  data folder. It runs by itself from then on, so it's bound to
  what was approved: `checkDigest` in `src/patch-trust.ts` follows the command
  from its folder, as patch trust follows an action's, and hashes the command
  and every file it reaches, scripts outside the repo that it runs by a path
  included (each from the folder it runs in, so its `./x` is there, with its
  own repo for what's the script's own; one it sources is hashed but can't be
  followed, as it can change the shell it's sourced into). The hash goes in
  `patch-trust.json`, as `check:<hash>` in that folder's list (so a worktree
  counts as its main checkout), written only by the runner the check runs on:
  making a schedule with a check, or passing `check` to an update, approves
  it as it is then. Nothing else does: an update that only names a folder,
  the same one or another, approves nothing, so a check moved to another
  folder is held there until it's passed again (the apps' editors send the
  folder only when it changed, and show no check; security review, 11 Nov
  2026). `update_schedule` with a new folder passes the check along, so it's
  approved there as that call's card showed it, command and folder (as it
  is, from Full), and refuses if the check changed while the card was up. The backend's row says what
  to run, never that it was approved. Before each run it's worked out afresh,
  and the check doesn't run unless that hash is stored and its folder is
  there. A script changed, a link retargeted, a file that turned up, a thread
  moved, a row another client changed, or a check made for this runner from
  another all count. The first run then goes ahead without the check,
  saying so, and later ones are skipped (`lastRun.note`) until that version
  of what it runs is approved: `update_schedule` with the same check, which
  from a thread that asks first is a card as any check is. From such a
  thread a check that can't be followed all the way (`python3 x.py`, `eval`)
  is refused before any card. The card's hash and folder go with the save,
  which binds that or nothing, so scripts changed or a thread moved while the
  card was up change nothing. `schedules.create` and `schedules.update` take
  them as `checkCard`, for a draining runner's tool call: it can only refuse.
  A check that turns out to be this runner's with no folder to compare (a
  `runner` naming this one, with no `folder`) is refused too. A Full thread, the app or `tb` may still set one, as it can run
  anything anyway: it's bound to what could be followed, and what the check
  loads past that isn't. Programs on PATH and installed packages aren't
  followed, as for patches. Threadbear's own checkout binds only the command.
  A change another process makes while the check runs isn't caught.
- **Agents** make and change schedules with the `threadbear` tools
  (`schedule_message`, `list_schedules`, `update_schedule`,
  `delete_schedule`); `createdBy` is their thread. By default an agent's
  schedule sends to its own thread ("check the deploy again in 20
  minutes"). `schedule_message` takes a `runner` (a name or id from
  `runners.list`); left out, the schedule runs on the agent's own runner.

## Recipes

A recipe is a technique someone found worth
keeping (a morning brief, a nightly look back, an email watcher), written so
an agent can set it up for anyone: one `RECIPE.md`, with an optional header
picture beside it. The format is in `runner/src/recipes/FORMAT.md`. The ones
that come with Threadbear are `runner/src/recipes/<id>/`; the user's own are
`<recipes folder>/<id>/` (`runner.json`'s `recipes.folder`, default
`~/ThreadbearThreads/recipes`), and one of theirs with a built-in's id is used
in its place. That folder is also where a recipe's working files go once it's
set up (its `TASK.md`, its `memory.md`), so a subfolder without a `RECIPE.md`
is just that and isn't listed.

What the runner remembers about each, in `recipes.json` in the data dir:
whether it's on, the thread that set it up, and the schedules that are its.
A schedule made by its setup thread (`createdBy`) becomes its own when the
runner next looks, so the setup agent needs no tool of its own. A recipe with
`experiment: <id>` is on while that experiment is: its switch is the
experiment's switch (`settings.update`'s `experiments`). A recipe with
`feature: <id>` switches a built-in runner feature (such as `mailWatch`): it
is `on` while that feature is configured and enabled, `settingUp` after
`recipes.add` until configured, `off` when paused, and `add` before it's added
or after `recipes.remove`.

`RecipeSummary`:

```
{ id, name, icon,            // icon: an emoji
  description,               // one line, for its card
  by?,                       // who wrote it
  source: "builtin" | "yours",
  feature?,                  // the built-in runner feature it switches (e.g. mailWatch)
  experiment?,               // the experiment it switches
  when?,                     // how often, in words: "Every day at 6:30"
  color?,                    // "#rrggbb", the header's colour when it has no picture
  header?,                   // absolute path of its header picture on this Mac
  state: "add" | "settingUp" | "on" | "off",
  setupThreadId?,
  habit?: { text, bytes, given: boolean, changed?: true, givenText? },   // see "Habits"
  instant?: true,            // only a habit: recipes.add turns it on, with no thread
  schedules: { id, title, paused, nextRunAt?, whenText }[],
  stats: { runs: number, neededYou: number, seen: number, lastRunAt?, lastHeadline? } }   // last 30 days
```

`state` is `add` until it's added; `settingUp` from `recipes.add` until it
has a schedule (or, for a feature's, until configured; for an experiment's,
until that's on); then `on` or `off`.
`stats` count the threads its schedules started in the last 30 days: those
that ended needing the user, and those they've read (`lastSeenSeq` at
`lastSeq`).

### Habits

A recipe's file may have a `## Habit` section: a few lines every thread's
agent is given while the recipe is on, at most 800 bytes (a longer one makes
the file unreadable, and it's left out of the list like any broken file). The
runner gives them after the user's standing instructions, in the same words
at the start of a session and the same note when they change
(settings.md, "Standing instructions"), under a line saying they're habits
from recipes the user switched on. Nothing is written to the user's
`CLAUDE.md` or `AGENTS.md`, so off takes effect on every thread's next
message, and Claude and Codex sessions both hear it.

A habit steers every thread, so a recipe's file alone doesn't count, as
with the standing instructions. What's given is the wording as it was when
the user switched the recipe on (`recipes.add`, `recipes.setOn` with `on:
true`), kept in `recipes.json` with an HMAC of it keyed by the runner's
token. The line is the standing instructions' (settings.md): `recipes.*`
are refused to a thread below Full access (connection.md, "A thread's own
key"), so such a thread can neither switch one on nor sign one by writing
files. A thread on Full access can call them, as it can `instructions.set`. In `habit`, `text`
is the file's wording now and `bytes` its size; `given` says agents are
being told it; `changed` that the recipe is on but what the file says isn't
what was switched on (the file was edited, a release changed a built-in's,
or what's kept wasn't signed by this runner), with `givenText` the wording
still being given, if any. `recipes.setOn` with `on: true` on a recipe
that's already on takes the file's wording.

Switching a habit on is agreeing to its words, so a client sends the ones
it showed: `habit` (the summary's `habit.text`) and `name`, on
`recipes.add` and on `recipes.setOn` with `on: true`. The runner reads the
file again and refuses (`-32602`) unless it still says exactly those, so a
file changed between the user's look and their click isn't taken; the client
fetches the list again and shows the new wording. The name counts because
agents are told the habit under it: it's kept and signed with the wording,
at most 60 characters, and a changed name is `changed` too. Switching it off
forgets the signed wording, so nothing left in `recipes.json` can turn it
back on. Each message reads the recipes afresh, so a habit whose file or
experiment has gone stops with the next one.

A recipe that is only a habit (no "Setting it up", no "Each run", no
feature, no experiment) is `instant`: there's nothing for an agent to set up, so
`recipes.add` turns it on and answers `{ recipe }` with no thread, and
`recipes.setOn` with `on: true` adds it too. It's never `settingUp`. One
with a habit and a setup is added by its thread as usual, and its habit is
given from then while it's on.

| Method | Params | Result |
|---|---|---|
| `recipes.list` | `{}` | `{ recipes: RecipeSummary[] }`, on first, then the rest by name |
| `recipes.get` | `{ id }` | `{ recipe: RecipeSummary & { about, adds: RecipeSetupItem[], folder?, example?, examples: RecipeExample[], file, runs: RecipeRun[] } }`. `about` is Markdown (the file's section). `adds` lists what turning the recipe on creates, reads or inserts (`## What it sets up`, each `{ kind, title, detail? }`); `folder` is its local working folder path (omitted for habit-only recipes). `examples` are its made-up runs, each drawn as its thread would show it: `RecipeExample` is `{ title?, you?, reply, card?: { headline, options: string[] } }`, the thread's title, what the user said first (for a habit), the agent's reply in Markdown and its end card; `example` is the first one's `reply`, for a client from before `examples`; `file` is the `RECIPE.md` path. `RecipeRun` is `{ threadId, title, at, headline?, needsYou, seen, archived }`, the threads its schedules started in the last 30 days (and for a recipe whose feature starts its own threads, those: its file's `runsFrom` names the label they're started under), newest first, 60 at most |
| `recipes.add` | `{ id, habit?, name? }` | For an `instant` recipe `{ recipe }`, on from now. Otherwise `{ threadId, thread }` (`thread` its `ThreadSummary`, so a client opens it at once): starts a thread in `<recipes folder>/<id>` (made if need be), on the default pool and mode, whose message points its agent at the recipe's file and has it set the recipe up with the user. The recipe is `settingUp` from now |
| `recipes.setOn` | `{ id, on, habit?, name? }` | `{ recipe }`. Off pauses each of its schedules, stops its habit being given (and turns its feature or experiment off); on resumes them, takes its habit as its file has it now (and turns it on). A recipe still setting up records the choice, and the schedules its setup then makes start that way (paused if it's off) |
| `recipes.remove` | `{ id }` | `{ removed: true }`: deletes its schedules, stops its habit, removes its feature's `runner.json` config (or turns its experiment off) and forgets it, so it's `add` again. Its files stay |
| `recipes.link` | `{ id, scheduleIds: string[] }` | `{ recipe }`: makes schedules the user already runs this recipe's own, as they are, so it isn't set up a second time beside them: it's added (or keeps the ones it has), `on` unless they're all paused, and their threads count as its runs. `-32602` for a schedule that isn't there or is another recipe's, an empty list, or a recipe that's a habit, a feature's or an experiment's. `tb rpc` and a setup thread on Full access use it; the app doesn't yet |
| `recipes.create` | `{ text?, fromThreadId?, editId? }` | `{ threadId, thread }`: starts a thread in the recipes folder whose agent writes a new recipe with the user (from `text`, or from what went well in `fromThreadId`), and a header picture if it can make one. A new recipe shows as `add` until it's added. With `editId` the agent changes that recipe instead, writing a built-in's changed copy into the recipes folder as the user's own |

`recipes.updated` (notification, no params) says the list has changed: a
recipe's file, its state, its schedules or the threads they started. The
runner looks every 30 seconds and at once after its own changes; a client
fetches `recipes.list` again (and `recipes.get` for a recipe it shows). A
runner from before recipes were standard answers `-32601`.
