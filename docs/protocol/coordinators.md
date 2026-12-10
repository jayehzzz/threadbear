# Runner protocol: Project coordinators

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Project coordinators

The `coordinators` experiment adds one optional coordinator to a project. It is an
ordinary thread using the normal pool/model settings, and you can switch its model
or provider at will. No coordinator budget, spending limit or cost estimate is
added.

The project home has Conversation, Activity, To-dos and Threads tabs. Its right
Highlights pane pins durable Open loops above the living project brief (shared
`state`, `goals`, active work and `links`), and tucks the shared `notes` into a
collapsible Agent memory drawer at the bottom so technical agent notes stay out
of the way unless opened. These fields remain the same canonical records
`projects.get` and `projects.update` read and write. The conversation is the
audit trail. Coordinators act as quiet background sweepers: they have no pinned
sidebar section, rest under Hibernating when idle with nothing for the user, and
surface in Inbox only when they need the user (or in Starred if starred). Routine
work runs in normal, parallel visible threads in the project (started via
`create_thread` or `startHelper`), which show in Running, auto-archive via Quiet
inbox when they finish cleanly with nothing for the user, and ask the user
directly in Inbox when they need input. When the `projectTasks` experiment is
on, coordinators also get `list_tasks` and `update_tasks` (scoped to their own
project) to keep the shared project task list current. Legacy hidden helper
sessions from older runs remain supported on Activity and `threads.subagent`
until finished.

`projects.update` optionally takes `ifUnchanged: { goals?, state?, notes? }`.
The owning runner compares every supplied baseline before writing anything. A
conflict leaves the project unchanged and the editor keeps the user's draft.

Requests (local runner; other clients tolerate the unknown methods/notification):

| Method | Params | Reply |
| --- | --- | --- |
| `coordinators.list` | `{}` | `{ coordinators: Coordinator[] }` |
| `coordinators.get` | `{ projectId }` | `{ coordinator }` |
| `coordinators.start` | `{ projectId, accountId?, poolId?, model?, effort?, charter?, tasks?, message? }` | `{ coordinator, thread, started? }` |
| `coordinators.pause` | `{ projectId, paused }` | `{ coordinator }` |
| `coordinators.addTask` | `{ projectId, title, doneWhen }` | `{ coordinator }` |
| `coordinators.update` | `{ projectId, charter?, interests?, wakeAt? }` | `{ coordinator }` |
| `coordinators.answer` | `{ projectId, questionId, answer }` | `{ coordinator }` |
| `coordinators.closeLoop` | `{ projectId, loopId }` | `{ coordinator }` |
| `coordinators.reopenLoop` | `{ projectId, loopId }` | `{ coordinator }` |
| `coordinators.replyLoop` | `{ projectId, loopId, text, close? }` | `{ coordinator }` |

`coordinators.updated` carries `{ coordinators: Coordinator[] }`, and the app
loads `coordinators.list` again after reconnect. With the experiment off, lists
are empty and writes refuse; existing coordinator identities still retain their
tool restrictions. They cannot become unrestricted threads by turning it off.

`Coordinator` is `{ projectId, threadId, state: "active" | "paused", charter,
interests: string[], tasks, questions, loops, updatedAt, wakeAt? }`. Tasks have
`{ id, title, doneWhen, state, run? }`; task state is `todo`, `working`,
`blocked`, `review` or `done`. Run is `{ id, agentId?, nativeTaskId?,
nativeRunId?, status, summary?, updatedAt }`.
Run states are `queued`, `running`, `interrupted`, `completed`, `failed`, `stopped`.
One transition function owns the allowed moves. Starting or resuming a helper
reserves the run and starts a hidden runner-owned helper session (inheriting the
coordinator's pool/model or overriding them). Its turn outcome updates the run
and wakes the coordinator. A turn that ends with background work still going
that the CLI wakes for (a shell, a monitor, a subagent: Claude, not Codex)
doesn't end the run: the turn that work wakes carries it on, tools and all, and
its end is what the coordinator hears; if none comes once the work is done and
the wake grace has passed, or the CLI goes, the held turn's result is. Tasks are the user's list of all open work, not only helper
jobs: the coordinator is told to add one for each open step or decision (the user's
own included, done with `completeTask`), and its desk says so when none are open. The UI does not manually mark running work done.
Questions have `{ id, agentId, questions, state, answer? }`.

**Open loops.** `loops` holds durable user questions and coordinator decisions
so overlapping topics in chat cannot push earlier questions or asks out of view.
Each loop is `{ id, kind: "user_question" | "waiting_on_user", state: "open" |
"answered" | "closed", title, summary?, options?, sourceSeq?, createdAt,
updatedAt, closedAt? }`. Older coordinators without `loops` default to `[]`.
- `user_question` loops are opened or updated by the coordinator via `openLoop`
  and `updateLoop`: `open` while checking, `answered` with a short `summary`
  once answered. They stay visible until explicitly closed (`coordinators.closeLoop`
  or `closeLoop` after explicit user sign-off). `coordinators.reopenLoop` undoes
  a close.
- A `waiting_on_user` loop is the legacy backing record for an ask without a
  matching task. An ask can also bind to an existing decision task. Both appear
  as one decision on the Tasks board. A legacy `openLoop` or `updateLoop`
  still reads and writes its loop. Replying on the composer card with
  `answers` updates the matching decision. An unrelated message leaves it open.
  An unchanged card keeps its attention state on background wakes without another readability reminder.
- The desktop's Open loops pane doesn't draw `waiting_on_user` loops. It
  mirrors the coordinator thread's live `asks` instead, one read-only row each
  that takes you to the Needs you card, where they're answered. The loops stay
  in the registry for the coordinator's own context.
- `coordinators.replyLoop` sends the user's reply to the coordinator thread
  referencing the loop's title (refused while paused). For `waiting_on_user`
  (default `close: true`) it records the answer and closes the loop. A Not now
  reply closes it with the answer Not now and no wake, so it isn't asked again. For `user_question`
  (`close: false`, follow-up) it moves the loop back to `open`.

The runner stores briefs, helper sessions and checkpoints outside model context.
`startHelper` uses an explicit `taskId` first. With a title it uses the unique
open task of that name if any supplied `doneWhen` agrees, or creates a separate
task if unmatched. With neither it uses the selected or sole ready to-do.
Each run's generation keeps late results from finishing resumed work. Helper
completion wakes the coordinator to check `doneWhen` before `completeTask`.
`archiveTask` frees an active slot and keeps the record in `coordinator-history.jsonl`.
Use `dropTask` with a `summary` of why a to-do is no longer needed. History records
`droppedAt` and `reason`. Dropping is refused while a helper is working or once the
to-do is done. Older sessions use `archiveTask` with a `summary` to drop a to-do.
`read_thread` reaches a coordinator's own legacy hidden helpers by short id too;
`send_message` refuses legacy hidden helpers (`coordinatorHelperFor`), while
normal visible threads started by a coordinator can be messaged normally. A
coordinator can run multiple spawned threads in parallel (no one-at-a-time cap)
using `create_thread` (defaulting to the project's folder and pinning the new
thread to the project) or `coordinator` action `startHelper`, and can send
follow-ups to a task's thread via `resumeHelper` (or `send_message`).
Model and login changes wait for a later dispatch. A start brief, a
resume of a run that has ended (completed, failed, interrupted or stopped)
and an update alike can only reach a task thread or helper that has no
more access than the coordinator has saved, and carry that saved mode as
their ceiling, bound to the run (Daybreak finding 223, 2 Dec 2026: a resume
of an ended run skipped this). A refused resume changes nothing about the
run or the helper. The
runner keeps restricted words in its own queue so it can check that
limit again just before sending. The helper report tells the coordinator if
a change of permissions kept a brief or update from reaching the helper. A
helper can't be raised above a restricted brief's or update's limit until its
run ends (a busy error says so), as the run can go on by itself past its
turn. The runner's carry-ons of a helper's run (after a restart, the network
coming back, or a move to a login with room) keep that ceiling too, and a
restart's isn't sent to a helper raised above it. A run saved before runs
kept their brief's ceiling goes by its coordinator's saved mode.
Pausing ends that run and a later explicit resume uses its new brief.

**Restarts.** A runner update (a handover or a plain restart), a crash or a
reboot cuts off a helper mid-turn. Coordinator and helper sessions never stay
on a draining runner, as `coordinators.json` has one writer. During a handover,
the runner saves their active turns as interrupted before closing their CLIs.
The coordinator's own turn uses the normal restart recovery. If the CLI
may still have had a user message waiting, the runner saves it for the next
user message and holds automatic work. Queued user messages survive the
restart and take priority. If a coordinator still has a user message to handle,
it checks what the helper already did before deciding whether to resume it.
A helper's run is saved
`interrupted` and marked in the registry (not in `Run`) to be carried on, and
the next runner does that by itself once it's listening (beside its own
carry-on of threads stopped mid-turn, which leaves helpers alone): the same helper session gets
the runner's message, as a new run generation like `resumeHelper`, saying the
runner restarted partway through its turn and to check what's already done
rather than repeat a send, merge, release or deploy. The coordinator isn't woken
and nothing is added to its conversation (the helper's Activity row says it's
working again); it hears as usual when the helper's turn ends. The carry-on
recaps the updates saved during that run. Delivery can be uncertain at
restart, so the helper checks what it already read or acted on before doing
anything in the recap. If its access was raised above an update's limit,
the runner leaves the work for the coordinator to reconcile. Before 26 Nov
2026 every update woke the coordinator, which then told the user it had started
the helper again. When the runner can't carry a helper on, it wakes the
coordinator to reconcile it instead, once: the helper has no session to resume,
another helper is working, the run was cut off more than 12 hours ago, the
runner went down without stopping cleanly (a crash or a power cut, not an
update or a SIGTERM) during a turn it had carried on after the last such crash, it has carried this run on 10 times, or the send is refused. A
paused coordinator's helpers aren't carried on, and Pause or Resume drops the
marks, so Resume's wake leaves them to the coordinator; with coordinators off
nothing happens until they're turned back on. A helper whose session can't be
resumed (its transcript gone) fails its turn to the coordinator rather than
starting a fresh session without its brief. That wake is the restart report, saved in the same write
that drops the run's mark and delivered like a helper's report (kept until a
coordinator turn that has it finishes), so a refused send or a crash doesn't
lose it. A known helper may be
resumed explicitly with `resumeHelper`. Otherwise a new helper starts from its
saved checkpoint. Compaction (on CLIs that support `/compact`)
waits for helpers to finish, retains the charter and rereads canonical project
records after compaction. Finishing or failing `/compact` does not schedule
another compaction, and clearing the conversation does not compact the old context. If the CLI skips a compaction before a message, the
message still goes ahead and the runner records the attempt as skipped.

### Tasks and work items

With the `projectTasks` experiment on, the board has moved into the
project's tasks (projects.md, "Tasks"): the runner copies each board's open
tasks and work items there once at start (`coordinator-board-move.ts`; work
items become parent tasks, `doneWhen`, `now` and a recommendation go into
`details`, `postponed` and `ready_to_close` become `waiting`, the latter
owned by Mike, a decision becomes a question with its options, an `at` due
is kept, and the coordinator wakes for the soonest one). The coordinator is
told to use `list_tasks` and `update_tasks`, its brief lists the project's
tasks instead of the board, and the board actions below (`addWorkItem`
through `closeLoop`) answer with an error pointing there. `get`, `update`,
`answer` and the legacy helper actions stay. Needs-you asks still work as
below. Everything else in this section is for the experiment off.

The coordinator tool offers `addWorkItem`, `updateWorkItem`, `removeWorkItem`,
`addWorkTask`, `updateWorkTask`, `moveWorkTask` and `postponeTask`.
Select rows with `taskId` or `workItemId`. Edit older questions and decisions with `updateWorkTask` and their `taskId`.
Use `moveWorkTask` with the `taskId` and a `workItemId` or `parentTaskId` for placement.
Use `updateWorkTask` to edit state, including setting unstarted helper work to `todo` before dispatch.
`addWorkTask` and `addTask` require a nonblank `title` (up to 200 characters)
and `doneWhen` (up to 1,000 characters for completion criteria). Task edits accept `title`,
`doneWhen`, `kind`, `owner`, `state`, `now`, `due`, `workItemId`,
`parentTaskId`, `decisionOptions` (objects with `label` and optional `does`),
and `recommendation` (the recommended option's label). Omitted fields keep their values.
An edit can repeat a running helper's current task state. Null clears `now`, `due`,
decision options, the recommendation, a group or a parent. Setting
`state: "postponed"` takes a trigger in `due`. The coordinator tool accepts the
structured triggers below and the strings `"Tomorrow"`, `"YYYY-MM-DD"`, and
a timestamp with an explicit offset such as `"2026-11-28T09:45:00+08:00"`.
Moving a task under a parent inherits its group, including when an edit sends
back the inherited `workItemId` shown on the board. Removing a work item
moves its tasks out of the group. Reorder with `beforeWorkItemId`, or null to move the item to the end.

The Tasks tab and Highlights use these local runner RPCs. Each returns
`{ coordinator }` with the updated board, plus `workItemId` on creation.
The same methods are available over the runner's normal RPC transports.

| Method | Params |
| --- | --- |
| `coordinators.addWorkItem` | `{ projectId, title }` |
| `coordinators.updateWorkItem` | `{ projectId, workItemId, title?, collapsed?, beforeWorkItemId? }` |
| `coordinators.removeWorkItem` | `{ projectId, workItemId }` |
| `coordinators.answerDecision` | `{ projectId, taskId, answer, asksSeq? }` |
| `coordinators.postponeTask` | `{ projectId, taskId, due, asksSeq? }` |
| `coordinators.markTaskDone` | `{ projectId, taskId }` |
| `coordinators.closeTask` | `{ projectId, taskId }` |
| `coordinators.reopenTask` | `{ projectId, taskId }` |
| `coordinators.addToCoordinator` | `{ projectId, text }` |

Input `due` is `{ type: "tomorrow" }`, `{ type: "date", date: "YYYY-MM-DD" }`,
`{ type: "after_task", taskId }`, or `{ type: "at", at }`. A decision in
a Needs you card carries `taskId` in its ask. Both surfaces answer or
postpone that ID. The runner retires the matching ask immediately through an
`asks.ticked` event with `resolved` indexes. Unresolved asks on the same card
keep their original indexes. The board exposes `needsYou: true` for published,
active decisions and `canReopen: true` for confirmations that support Undo. Card
clients may send `asksSeq` to reject a stale card. The runner records the
answer and marks the decision done, then wakes the coordinator to act on the
answer. Use a separate action task for remaining work. Postponing clears the
current ask. When the trigger is due, the runner wakes the coordinator to
reconsider and ask again with the same ID. Legacy replies keep the
`answers: [{ action, answer }]` shape. An ordinary reply can answer a decision
when it matches a choice on one active ask. Convex continues to mirror the
legacy card fields. Only a reply to the current card can resolve a task through
the legacy card route. Include new or changed decisions that are ready to ask.
The runner keeps omitted decisions on the card and in Tasks. Ask new questions
when a job finishes if they would hold that card back. Not now closes the decision
for good (answer Not now, no wake); Postpone in Tasks puts it off to a date. Linked comparisons stay open across unrelated turns.

`markTaskDone` marks a user-owned action done. `closeTask` confirms an
agent-owned action that is ready to close, including a substantive question
the coordinator has answered. `reopenTask` undoes that confirmation and
returns the task to ready to close. Both actions wake the coordinator.
`addToCoordinator` takes a free-text
request and hands it to the coordinator to organize into work.

Coordinator responses and `coordinators.updated` can include `taskBoard`.
Existing clients and coordinator tools can keep reading `tasks`, `loops`,
`questions` and `wakeAt` with their original shapes and actions. The board is
local to the coordinator's runner. The Convex mirror still carries the thread's
optional `coordinatorProjectId`, with no backend version change.

- `taskBoard.workItems` contains `{ id, title, collapsed, progress: { done,
  total } }`. Progress counts current top-level tasks assigned to the group.
- `taskBoard.tasks` contains `{ id, title, kind, owner, state, doneWhen?,
  now?, source?, due?, workItemId?, parentTaskId?, decision?, createdAt?,
  updatedAt?, closedAt? }`. `owner` is `{ kind: "user" | "agent" }` or
  `{ kind: "person", name }`. `source` can carry `threadId`, `runId` and
  `seq`. A child inherits its parent's `workItemId` in this view. Only the
  parent stores that field. Legacy open loops appear as top-level tasks during
  the transition. A task can still have no group.
- States are `todo`, `working`, `waiting`, `postponed`, `ready_to_close` and
  `done`. Legacy blocked work maps to waiting and a finished helper awaiting
  review maps to ready to close. User questions become agent actions. An
  answered question is ready to close until the user signs off. Decisions
  waiting on the user become user-owned decisions, with any saved options as
  `{ label, does? }`. A decision can also carry a recommendation and the
  recorded answer.
- An absolute due trigger is `{ type: "at", at, preset? }` with an ISO
  timestamp. Following the runner's Tomorrow preset, date picks use 9 a.m.
  in the runner's local time. The runner rejects an absolute postpone time
  that has already been reached. The runner stores the resolved instant. An
  `{ type: "after_task", taskId }` trigger is satisfied when that task is done.
  Only postponed tasks trigger a wake. The runner clears the postponement
  and queues a durable wake together, including while the coordinator is
  paused. A postponed task returns to its underlying state when released.
  The coordinator's turn context shows the postponement and its trigger.
  Selecting, starting, resuming, completing or dropping a postponed to-do
  waits for its wake.
- Old records keep their identities, run and loop data, and coordinator wake
  times. The registry adds task details to the old records in place.
  Existing JSONL history stays append-only. The runner reads old archived,
  dropped, and removed-coordinator entries as task history without rewriting
  them. Closed loops that roll out of the old list stay on the task board.

### Handing a project to its coordinator

An ordinary thread starts a project's coordinator, or hands the one it has more
work, with the `coordinator` option of its `create_project` and `update_project`
tools (offered only where the experiment is on): `{ pool?, model?, effort?,
charter?, tasks?: { title, doneWhen }[], message? }`. A new coordinator starts
with that charter (else the default) and to-dos, and its first message names the
thread that handed it over and quotes `message`. An existing one gets the charter
in place of its own and the to-dos added, then a wake saying the same; its pool
and model stay as they are. The message goes in as quoted data from that
thread, never as the user's words. A paused coordinator or an archived project
is refused, and all of it is checked before anything is written or a card is
put up (text lengths, 100 tasks at most). `coordinators.start` with any of
`charter`, `tasks` or `message` does the same over RPC and says `started`.

A coordinator thread runs at the runner's default access and its helpers do the
work, and its charter and to-dos are read on every later turn whatever access
it has by then, so from a thread below Full access the tool always asks on a
card first. The card names the most access among the coordinator and the
helpers it could resume, shows the whole brief the coordinator will be told,
goes to the user even in Auto (never the card reviewer), and is refused if the
brief, the coordinator or its access changed while it was up. The handoff's
words carry that access as their ceiling, so they're held if the coordinator is
raised before they run. `tasks: null` is refused, not read as none.

Over a thread's key, `coordinators.start`, `coordinators.addTask` and
`coordinators.update` are open to a thread on Full access and refused below it
(pointing at `update_project`). The runner names the calling thread as the
sender (`fromThread`), whatever the call says, and tells the coordinator when
another thread changed its charter or interests. `addTask` from a thread needs
a coordinator already there; `update` checks every field before setting any,
and from a thread refuses a paused coordinator. A handoff or change the
coordinator couldn't be told of (its message refused) leaves its desk as it was.

Only the user pauses a coordinator or answers its helpers' questions
(`coordinators.pause` and `coordinators.answer` refuse every thread key). The
coordinator's `coordinator` tool may read its own registry, add tasks,
select/complete/archive tasks, start or resume hidden helpers, manage open loops
(`openLoop`, `updateLoop`, `closeLoop`), update its charter and interests, set a
wake time and use `answer` with a helper question ID from `get` under `questions`.
Read the user's recorded decisions in `get` under Tasks (`taskBoard`). Only the
user can start a side job offered with `add_button` outside the project. The
coordinator can call Agent Archive's read tools (`coordinator-policy.ts`) to look
back before asking the user something already settled: on Claude by tool name;
on Antigravity (which gets
the archive as a stdio server in `session/new`, unless its own or the folder's
config names an `agent-archive` server itself) only when every frame of the
call agrees it is that tool. Grok threads get the archive too, but its calls
ask like any other server's, as a Grok agent profile can put its own server
under that name, so a Grok coordinator has no archive. A Codex coordinator's
app-server starts with plugins and apps off, every other configured MCP server
is switched off for its thread, and it refuses to start if
`mcpServerStatus/list` shows any other server still offering tools, as Codex
runs MCP tools without asking. A coordinator and its helpers cannot start or hand work to any
coordinator (update_project refuses the option there, and their thread keys
refuse every `coordinators.*` write), and neither coordinator nor helper shells
may use thread-owned RPC to create threads or mutate other work.
Each adapter enforces coordinator read-only and helper non-escalation before Full
access. Claude uses `PreToolUse` and Codex uses its read-only sandbox and approval
refusal. ACP's `session/request_permission` checks names, kinds and MCP identities
across frames. Missing fields can retain earlier metadata. Disagreeing metadata
and coordinator file-edit previews are refused. Cursor uses `ask`. Hidden helpers
show no user approval or question cards. The runner shows ACP refusals in the
transcript even without a final tool result. ACP sends only the rejection.
Antigravity coordinators delegate web search that can be reported as `other`.
A name or query cannot verify a read-only tool. Claude has built-in Grep and Glob.

Pause stops coordinator dispatch, cancels timers and interrupts its CLI (and legacy helpers), leaving visible spawned threads running. Resume reconciles interrupted work. Coordinators wake only on user messages, scheduled sweeps / `wakeAt` / due tasks, explicit `send_message` updates, or when a thread they spawned finishes cleanly or fails (never on unrelated project threads, nor while a spawned thread waits on the user in Inbox). Sources remain quoted event data.

Queued updates survive recovery with durable receipts. Handover ends coordinator sessions before transferring the registry. Deleting or merging a project requires pausing its coordinator first, then archives its conversation and records. Active coordinators rest quietly in `hibernating` (or `scheduled` with a booked schedule) when idle with nothing for the user, and allow `snooze`, `waitFor` and `waitForRuns`; only `archive` requires pausing first.

This version reads other project threads on demand during sweeps rather than classifying email, Slack or Sentry through the librarian. The project document updates canonical project fields in place without version history.
