# Runner protocol: Threads and turns

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## New threads from a disconnected phone

From backend API 142, a text-only `phone:create` may include `startKey`,
the first submission time in Unix milliseconds followed by a hyphen and
a UUID. The phone saves the text, target and settings locally before
submission. Each retry uses the same key. For this pairing the backend
returns the existing command id even after the command has finished.
If there's no matching command it accepts keys up to 20 hours old
(with 5 minutes of clock skew ahead), shorter than retention after
completion. This prevents a delayed retry recreating a pruned command.
After acceptance the phone follows `phone:command` by id. Losing that
receipt never triggers a fresh create. A phone without a known API 142
backend keeps the original online flow.

## Pictures in a message

A message's words can say where its pictures go. `[Picture N]` in the
`text` of `threads.send`, `threads.create` or `threads.edit` (and so in
the `user.message`) stands for `images[N-1]`, so Mike can point at two
or more pictures in one message ("this [Picture 1] should look like this
[Picture 2]"). He asked for it on 1 Nov 2026, from T3 Code, which puts a
chip in the text where a picture was pasted. The Mac app's composer does
the same: each picture pasted, dropped or added with + gets a marker
where the cursor is (where it was dropped, for a drop), drawn as a chip
with the picture's thumbnail, and his bubble draws the markers as chips
too. The pictures still show over the text, as before. The iPhone
app's composer does the same with photos pasted, taken or chosen, and
its bubbles draw any `[Picture N]` as a chip with the photo symbol. From
8 Nov 2026 the phone also draws the pictures the runner sent up (below)
over the bubble, and drops the runner's "[2 pictures]" line once every
picture it counts is there (ThreadPictures.words). The runner sends pictures pasted
into a message to the backend as they're sent, unless `sync.pastedPictures` is
false in `runner.json`, each with `src` `picture:N`; the website draws them in
place of the marker, and a chip where one didn't go up, and the main Mac's
runner gives them to the app for a thread on another Mac (backend API 87,
Other runners' threads through the backend). An ask's
Something else box on the Mac takes pictures as chips too (Needs you).

The runner hands the agent the words and pictures in that order: each
picture straight after the first marker that names it (Claude: an image
block between text blocks; Codex: a `localImage` item between text
items). The marker stays in the words, so the agent can say "picture 2"
and mean the one Mike does. A picture no marker names goes before the
words, as every picture did before (an older app's or phone's). Inside a
backticked absolute path, a marker is part of the filename. A marker naming
no picture, or one already placed, is just words. The runner omits spaces
between pictures because Claude rejects whitespace-only text blocks. A
message of pictures and no words sends `text: ""`, the pictures in their
order.

An older runner hands the agent the markers as words, with every picture
before them; an older app shows them as words.

## Videos from the phone

From backend API 114, `phone:send` and `phone:create` take optional `videos`
(`{ chunks: Id<'_storage'>[], name?: string }[]`) alongside `images`, with at
most 6 photos and videos combined per message. Each video is compressed on the
phone into an MP4 (H.264, metadata stripped). When it fits in 10 MB it goes up
as one chunk through `phone:imageUploadUrl` and `/phone/upload`; a longer clip
that still exceeds 10 MB after compression is split into up to 12 chunks of at
most 9 MB each (24 total video chunks per command across all videos).

The runner downloads each video's chunks straight to a temporary file in
`inbox/`, checks its bytes with `readVideoInfo` (must be `video/mp4` or
`video/quicktime`, capped at 120 MB), copies it into the thread's `media/`
folder, replaces any `[Video N]` marker in the text (or appends it) with the
saved file's path in backticks (matching how dropped videos work on the Mac),
and records the saved `videos` on the `user.message` event. Videos of 10 MB or
less are synced back to `replyImages` (`src: "video:N"`) so the phone and web
can play them in the transcript; larger ones stay on the Mac and appear as
video file chips. All chunk files in Convex are tracked in `commandFiles` and
deleted when the command finishes, cancels, expires or lapses.

## Send fast once

The desktop may give a local
`threads.create` or `threads.send` the provider in `fastOnce`. Only the
owner can request it. An ordinary send omits it. It applies to one new
turn, never to steering, a thread preference, a schedule or a different
provider a pool picked. At dispatch the actual login and model must still
offer Fast. Otherwise the message goes at normal speed with a note.
Claude uses a temporary flag cleared at the result, Codex uses
`turn/start.serviceTierForTurn`. Neither changes the user's saved settings.
Older runners advertise no support and ignore the field.

The desktop can also send `persistentOnce: true` on either request when
`hello.supportsPersistentOnce` is true. The two one-turn options are
mutually exclusive. The same local user and fresh turn rules apply.
Only a Codex model listing `persistent` can run it. The runner checks
again after pool selection and announces a fallback to normal effort.
The option travels with the queued message. Codex remembers effort, so
the next turn explicitly restores the normal level, including on resume.
An existing thread's explicit effort stays unchanged.

## Queued calls

Claude Code asks about one tool call at a time, and only asks about the
next once the last is answered. A reply with eight edits that all ask
meant eight cards in a row, each taking the last one's place half a
second after Allow, which looked like the same card coming back (Mike,
8 Nov 2026). So one card shows them all.

- **What's queued.** While a card waits for the agent's own call, the
  runner lists the calls that came after it in the same reply, have no
  result yet and are expected to ask: in Ask mode edits, writes,
  commands, web fetches and other servers' tools; in Auto mode only
  edits of files that run as code; in Full only tools that always ask.
  The threadbear tools that never ask, questions and plans are never
  queued, nor is a call too long for a card or with an argument named
  `__proto__` (refused, as a card can't hold it). `approval.queued` carries
  the list, and again whenever a call joins it (they stream in while the
  card waits). Claude only: Codex asks about its own calls one at a time.
- **Answering.** `approvals.respond` with `queued` answers them in the
  same click. The card's own call takes `decision`; each queued one its
  entry, `allow` or `deny`. A queued call left out of `queued` asks with
  a card of its own when its turn comes, as before. A card with a queue
  offers no Always allow for the queue: only the card's own call can
  make a rule.
- **When the call comes up.** An allowed one goes through with no card.
  A denied one is refused before it runs (a PreToolUse hook, so even a
  call that wouldn't have asked, an allow rule's or Auto's classifier's,
  doesn't run), and the agent is told Mike denied it.
- **Other clients.** The phone and another Mac's view of the runner
  don't get the list: they answer the card's own call, and the rest ask
  one by one.
- **Never on a start request.** Another runner's request for a thread
  (`threadbear.start_thread`, "Asking another runner") always shows as
  this Mac's runner read it, and is answered with `requests.answer`
  alone. The app ignores an `approval.queued` for that card, and leaves
  any such call out of another card's list (it asks with its own card),
  as both come from the runner that owns the thread, which may be one
  the app doesn't trust with this Mac. For the same reason one approval
  id is one card: an `approval.requested` under an id the app already
  shows replaces that card while it waits, unless it's a start request,
  and changes nothing once it's answered.

## Plan first

`permissionMode: "plan"` ("Plan first" in the composer's permission menu)
has the agent read and plan, and change nothing until Mike approves its
plan. Mike picked a plan card in the transcript from mockups (6 Nov), for
Ayush's "Plan View UI".

- **The mode.** Claude runs in the CLI's own plan mode. Codex gets the
  plan collaboration mode on `turn/start` (experimental API) with the
  read-only sandbox, and `default` once on the turn after it leaves.
  Choosing `plan` in `threads.update` remembers the mode the thread had
  (`modeBeforePlan`); approving the plan goes back to it (`full` if none).
- **The plan.** `plan.proposed { itemId, text }` when the agent puts its
  plan: Claude's `ExitPlanMode` call (its `itemId`, and an
  `approval.requested` with that `itemId` follows, with `allow` and `deny`
  only), or Codex's `plan` item, which ends its turn. A newer plan sends
  one still waiting back.
- **Go ahead.** `plans.approve`, or `allow` on Claude's approval from
  anywhere (Return in an empty composer, the phone): the thread leaves plan
  mode and `plan.resolved` says `go`. Claude's call goes ahead in the same
  turn, its answer switching the CLI's mode. With no call waiting (Codex,
  or Claude's after a restart expired it) the runner switches the mode and
  sends "Go ahead with the plan." as Mike.
- **Send back.** Anything Mike writes while a plan waits, or `deny` on its
  approval: `plan.resolved` says `revise`, the thread stays in plan mode,
  and the agent gets his words (Claude's call is declined first, as any
  card is when he writes). The app's Send back just puts him in the
  composer.
- **The card.** The Mac app draws the plan as one card with Go ahead and
  Send back, and no separate approval card. Once approved, the steps the
  agent then works through (`plan.updated`, in the turn that goes ahead)
  fill that same card as its checklist, the plan behind Show plan. Clients
  that don't know these events still see Claude's approval as an ordinary
  one ("Finish the plan"). A thread on another Mac (Other runners'
  threads) shows its plan card too: `relay:remoteMessages` says which rows
  are plans (backend API 76), the relay sends each as `plan.proposed`
  (Claude's card for it with that `itemId`, so it folds into the plan),
  and `plan.resolved` from the plan's row: that runner's sync sends the
  row again with `planDecision` (`go` or `revise`) once it's resolved
  (API 76), and a newer plan sends an older one back. Nothing is guessed
  from the rows after it (a denied plan's revision reads files too, and a
  schedule's message isn't Mike's answer). The relay reads a plan it still
  holds as waiting again once the live tail has moved past it. A plan
  resolved before the runner had this (12 Nov 2026) has no decision on its
  row, so another Mac shows it waiting until a newer plan follows it. It can't take `plans.approve`
  yet, so the Mac offers only Send back there; writing to it still works.
- **On the phone.** Sync sends each `plan.proposed` as a message row with
  `plan: true` (backend API 72): the whole plan, scrubbed as a reply is,
  up to 24,000 characters, and from API 76 `planDecision` (`go` or
  `revise`) once it's resolved, which `phone:messages` and `share:view`
  pass on. The iPhone app draws it as a plan card that
  opens the plan in a sheet (Copy, and Share as a `.md` file), and Claude's
  `ExitPlanMode` card as "The plan is ready" with Read plan. That card's
  `planSeq` is the seq of the plan row it waits on, as the card can reach
  the phone before the row: the phone pairs the card with that row only,
  never just the newest plan. Go ahead would be `allow` on that card, but
  `remoteCardShowsAll` never passes `ExitPlanMode` (the card shows the
  plan's title, and Go ahead starts on all of it), so the runner offers
  only Deny there and Go ahead stays on the Mac; the phone shows its
  button only where the card offers Allow. The sheet's Send back is a
  message, which sends the plan back as anything Mike writes does, and
  only from the plan the waiting card names. phone:thread reads at most
  4 MB of rows an old phone paged in (`PAGED_BYTES`). A Codex plan has
  no card, so the phone only sends it back. The website shows it as a reply
  kept out of the turn's fold, and another Mac (Other runners' threads) as
  an ordinary reply. An older backend gets the plan as an ordinary reply. A runner key
  other than the main Mac's may write a plan row up to 80,000 bytes
  (`planMessage` in convex/sync.ts), against 10,000 for other messages.

## Slash commands

A message whose text starts with `/<name>` (a letter, then letters,
digits, `.`, `_`, `:` or `-`, then a space, a line break or nothing) is a
slash command; `/Users/mike` isn't one. The text in `user.message` is what
was typed, and the runner decides (`runner/src/slash-commands.ts`):

- **Threadbear's own, both providers.** `/model [model]` and `/effort
  [level|default]` are `threads.update` of the thread's model or effort,
  so the change outlives the CLI. A model is matched by picker id, full
  id or title (and for Claude, its aliases). With no argument, or one that
  doesn't match, a `system.note` says what the thread is on and the
  choices.
- **`/council <question>`, both providers, while the `council` experiment
  is on** (off, the name goes to the CLI like any other). The runner
  starts a council from the thread (below, "A council"). `/council
  finish` has its chair decide on what there is, `/council stop` ends
  one with no answer, and `/council` alone gets a `system.note` saying
  how to use it.
- **Claude.** Everything else goes to the CLI as typed, which runs its own
  commands and skills and answers the ones it can't ("isn't available in
  this environment"). `/help`, `/rewind`, `/resume`, `/login`, `/logout`,
  `/permissions`, `/exit` and `/quit` get a note on Threadbear's way
  instead. `/clear` gets a note too; the CLI's new session id comes in its
  next `init` and the runner follows it.
- **Codex.** `/compact` is `thread/compact/start` and `/review [text]` is
  `review/start` (`uncommittedChanges`, or `custom` with the text), each
  a turn Codex reports as usual. `/<skill>` adds `{ type: "skill", name,
  path }` (from `skills/list`) before the text. The runner answers
  `/clear` and `/new` (a fresh native session from the next message),
  `/status`, `/context`, `/cost` and `/usage` (model, effort, context and
  the login's limits), and its terminal app's other commands (`/mcp`,
  `/init`, `/diff`, ...) with a note. Others go to the model as words.

A command the runner answers is a turn of its own with no CLI turn:
`turn.started`, the `system.note`, `turn.completed` (outcome `completed`,
no needs). Settings it changes don't get "applies from the next turn". A
command sent during a turn waits in the queue rather than steering into
it, and nothing goes in front of its text (the phone's line, project news
wait for the next message).

A picker that offers commands partway through a message offers only
what does something there: skills the agent can run when it reads one
named, and `/council` (the agent reads it and calls `ask_council`).

`threads.commands` lists what the picker shows: Threadbear's (`/model`,
`/effort`, `/council` while its experiment is on, and Codex's mapped ones), then the CLI's for the thread's login
and folder, with Claude's terminal-only ones left out. Claude's come from
the live session's `supportedCommands()`, or a CLI started with no prompt
in the folder (a second or two); Codex's are its `skills/list`. Cached for
ten minutes per login and folder. `folders.commands` gives the same list
for a new thread's box, before there's a thread, from the login, folder
and permission mode it would start with, and shares that cache. The phone asks for the same list through
the backend: a `slashCommands` command (API 62, docs/convex-backend.md,
`phone:slashCommands`), which the runner answers with this list as the
command's result.

```ts
type SlashCommand = {
  name: string;              // without the slash: "compact", "code-review"
  description?: string;
  argumentHint?: string;     // "[model]", "<file>"
  source: 'threadbear' | 'cli' | 'skill';  // the CLI's own, or Mike's or the folder's
  aliases?: string[];        // other names that run it ("cost", "stats" for /usage)
  // Where it was defined: 'user' (the login's own), 'project' (the
  // folder's), 'plugin' (with `plugin` naming it), 'claude.ai' (synced
  // from claude.ai), 'system' (the CLI's bundled ones). Absent: unknown.
  scope?: string;
  plugin?: string;
  path?: string;             // its file on the runner's machine, when found
  // Its frontmatter says `disable-model-invocation: true`: it runs only as
  // the start of a message. Named partway through one, the agent can't run
  // it, so the picker leaves it out there. Absent: unknown, or it can.
  userOnly?: boolean;
};
```

Claude's CLI says where a command came from only as a tag at the end of
its description ("(user)", "(project)", "(claude.ai sync)", or a plugin's
name); the runner takes the tag off the description, sets `scope`, and
looks for the file: `skills/<name>/SKILL.md`, then `commands/<name>.md`
(a `:` in the name is a folder), under the login's config folder for
`user` and the thread's folder's `.claude` for `project`. Codex's
`skills/list` gives the path and scope itself (`repo` is `project`).


### A council

`/council <question>` (experiment `council`, docs/council-plan.md "What is
built") is a command the runner answers, whose turn stays open for the
few seconds it takes to copy the thread's folder for each seat: a
`system.note` "Council · starting", then one naming who sits and saying a
message written meanwhile goes to them as a fact ("Council · round 1:
Claude, Codex and Gemini are working on it alone, ..."), then
`turn.completed`. Nothing goes to the thread's own agent.

- **Everyone working is a thread.** Each is an ordinary thread with
  `startedBy: { kind: 'thread', label: 'Council', threadId: <the asking
  thread> }`, so a client lists them under the thread that asked as it
  does any thread another started. Their titles are `Council · seat A ·
  <lab>`, `Council · chair · the measurement` (the chair session that
  picks what to measure), `Council · Evidence 1 · run by seat A` (the
  thread that runs a measurement) and `Council · chair`. A seat's folder
  is its own copy of the asking thread's folder (`<data
  dir>/folder-copies/<id>`), a measurement's thread has a fresh copy,
  and both chairs' is the asking thread's. A seat's thread takes more
  than one message: the script it is asked to write and each attack
  round arrive as `user.message`s with `origin: 'runner'`.
- **The asking thread waits under Running.** It is snoozed with one
  `waitingOn` entry per thread the current stage is waiting for, each
  marked `council: true`, so `waitState` is `onThreads`. Unlike other
  waits, one of them finishing wakes nobody: the runner reads the
  replies itself. No note opens each stage (until 20 Dec 2026 one did):
  the summary's `council` says where it is (below).
- **A message from the user meanwhile is a fact.** Until the chair is
  deciding, `threads.send` to the asking thread is answered by the
  runner: `user.message`, `turn.started`, a `system.note` ("Council ·
  round 1: your message is a fact for the council, ..."), and
  `turn.completed`. No CLI turn runs, the thread goes back to its wait,
  and the text reaches the seats in their next round's message. Once
  the chair is deciding, a message starts an ordinary turn there with a
  `system.note` that the council is still going, and the answer's turn
  follows whatever the thread is doing when it arrives.
- **The answer is two turns the runner writes, the second with a card
  of its own.** When the council got as far as an answer, the thread
  first gets `user.message` with `origin: 'runner'` and `wakeReason:
  "The council's work"`, then `turn.started`, one `assistant.text`
  (`final: true`) and `turn.completed`. That text opens `### What the
  council did` and holds the long part: each measurement's pass mark
  and output in a fenced block under `**Evidence N**`, the fresh-eyes
  note, and what wasn't done. Straight after it, and alone for a
  council that gave no answer, comes `user.message` with `origin:
  'runner'` and `wakeReason: 'The council answered'`, whose text is the
  run in one line ("Council worked for 9 minutes: 2 models, 2 rounds, 1
  measurement.", or "The council gave no answer."), then `turn.started`
  and one `assistant.text` with `final: true` and `summary: true`. It
  opens `## Council's answer`, `## The council ran short` or `## The
  council gave no answer`, then the one line again, who sat under each
  letter and each thread as `thread:<id>`. Being the summary of a turn
  the runner started, it is the one reply of the stretch back to the
  user's `/council` (needs-you.md, "The summary"): a client that folds
  finished work shows it and the card, with the first turn, the runner's
  two messages and the stage notes inside the line of work above them. A
  split into two texts of one turn showed both as the reply, the long
  one over the decision (19 Dec 2026). Last, `turn.completed` (outcome `completed`, and `durationMs` the
  council's whole run, so a client's "Worked for 9m" over the answer is its time) with
  `needs: 'you'` and one ask, as an agent's `end_turn` gives: "What
  should this thread do with the council's answer?" with the options
  "Write the plan" and "Test the disputed point" and a note for each.
  An answer to it is an ordinary message to the thread's agent, which is
  handed the council's answer with it (and what each button asks of it).
  The ask has no options when the agent can't be told (a seat had less
  access than the thread has now) or the council gave no answer, and
  only "Write the plan" when it ran short. No CLI turn runs. A client
  that draws an agent's card and a runner's wake reason needs nothing new.
- **A stage bar while it runs.** The asking thread's summary carries
  `council` from the start until the council ends (and never on an
  archived thread), on the backend's thread row from API 157 and on a
  watched remote thread's summary through the relay:
  `{ stage, startedAt, round?, finishing?, canFinish?, models }`.
  `stage` is `alone` (round 1), `measuring` (picking a measurement,
  writing its script and running it), `attacks` (the seats reading each
  other) or `chair`; a client draws four dots on a line, Alone,
  Measuring, Attacks and Chair, with that one lit, and lights none for a
  stage it doesn't know. `startedAt` is ISO: a client counts "16 min so
  far" itself. `round` is there from round 3, which goes back through
  Measuring and Attacks. `finishing: true` once Finish now was taken.
  `canFinish: true` while Finish now would do something (before the
  chair, not yet taken). `models` is a line per seat, in seat order, and
  one for the chair (or the session picking the measurement) while it
  works: `{ name, status, active?, out? }`, `status` the runner's own
  words ("Grok running Evidence 1", "Codex held its position"),
  `active: true` while it works, `out: true` for one that dropped out,
  ran short or gave no reply. The bar has Finish now (while
  `canFinish`) and Stop, which send `/council finish` and `/council
  stop` as ordinary messages, as typing them would; a press shows at
  once (the button off, the bar saying "Finishing early…" or
  "Stopping…") until the summary shows it took. There are no action
  chips for these (until 20 Dec 2026 the Mac had `council.finish` and
  `council.stop`). Mike picked the bar over a live chat of the models
  and over a note per stage (docs/council-plan.md).
- **Asked by the thread's own agent.** While the experiment is on, a
  thread's agent has an `ask_council` tool (`question`, optional `facts`
  it has checked, and `why` in one line; never its own preferred answer).
  A council's own threads and a review thread aren't offered it, and it
  only works during the agent's own turn. It starts the same run in that
  turn: a `system.note` "Council · starting, asked by this thread's
  agent: <why>" (or "... agent on its own: <why>"), then the note naming
  who sits, and the tool's result tells the agent to end its turn. When
  that turn ends the thread waits as it does after `/council`. The
  runner reads what the user said last from the thread's events: their
  latest message and any others of its turn, since the thread's previous
  "Council · starting" note (or since it began), so a turn the agent's
  own work started (a move's `then`, a wake-up) still counts the user's
  request before it. Messages from the agent or another thread
  (`sentByAgent`), and the runner's and schedules' (`origin`, save a
  schedule's line in the user's own voice), are never the user's. If one of theirs names a council (the word, `/council`
  partway through a message, the chip's message below), the council is
  the user's.
  Otherwise it is the agent's own, and the runner allows one of those
  between two of the user's messages (`runner.json` `councilOwnLimit`
  raises it), refusing the next with words for the agent to pass on.
  When it ends, the work and the answer arrive as the same two turns,
  but the answer's turn has no card: a third message follows it,
  `origin: 'runner'` with `wakeReason: 'The council it asked answered'`,
  which hands the answer to the agent and starts its turn, and what the
  thread needs after that is that turn's `end_turn`. If a seat had less
  access than the thread has by then, the agent isn't woken and the
  answer ends on the user's card, as after `/council`.
- **A chip that asks for one.** While a thread waits on the user with a
  card that has a choice of two or more (and no council runs there, and
  the card isn't the council's own), its `actions` gain `council.ask`
  ("Ask the council"), `kind: 'prompt'` with `patch: 'council'`. Its
  prompt is a message to the thread's agent, in the user's name, asking
  it to put the open question to the council with `ask_council`.
- **Finishing early.** `/council finish` is answered by the runner with
  a `system.note` ("Council · finishing early: ..."). Whatever was
  working is interrupted, a seat's reply that was already a whole answer
  counts, and the chair starts at once on what there is, with no
  measurement or attack round still to come. Its stage note starts
  "Council · finishing early", and the answer says "You finished it
  early, during round 1, so ..." with the stages that were left out.
  With one answer in, it ends as "The council ran short". Once the chair
  is deciding the command changes nothing and a note says so.
- **Stopping.** `/council stop`, `threads.interrupt` on the asking thread
  while it has no turn, archiving it or deleting it all end the council
  at any stage: a `system.note` "The council stopped: ..." and the
  thread leaves its wait. Its threads' turns are interrupted and the
  threads archived.

## Context breakdown

The composer's context ring shows `contextTokens` out of `contextWindow`.
Its popover also shows what fills that context, as Claude's `/context`
does: `threads.contextUsage`, asked when the popover opens and when its
refresh button is clicked, never on a timer.

```ts
type ContextUsage = {
  at: string;          // when Claude answered
  model?: string;
  totalTokens: number; // in the window now
  maxTokens: number;   // the window it's measured against
  categories: {
    id?: string;       // 'messages', 'memory_files', 'skills', 'custom_agents',
                       // 'system_tools', 'system_prompt', 'mcp_instructions',
                       // 'mcp_tools', 'autocompact_buffer', 'compact_buffer',
                       // 'free_space', 'mcp_tools_deferred',
                       // 'system_tools_deferred'; a later CLI may add more,
                       // and one that predates ids sends none
    name: string;      // the CLI's own words for the row
    tokens: number;
    kind: string;      // 'used' (in the window), 'buffer' (kept free for
                       // compacting), 'free', 'deferred' (tool schemas kept
                       // out of the window until loaded: not counted)
  }[];
};
```

The runner asks the thread's live Claude CLI (the Agent SDK's
`getContextUsage`, which counts each row with the token-count API and runs
no turn) and keeps the answer in the thread's `thread.json`. `live` says
whether the thread has a running CLI to ask. Without one (an idle CLI stops
after 30 minutes and is resumed by the next message), the answer is the
kept breakdown with its `at`, or no `usage`; no CLI is started for it.
A kept breakdown belongs to the native session it was asked of, so after
`/clear`, a move to another login or provider, or an edit that cuts the
conversation back, it's gone. When the CLI fails to
answer (20 seconds), `note` says so and `usage` is the kept one. Codex
says nothing like this: `{ live: false }`. Another runner's thread through
the backend is refused (`-32000`, the relay doesn't carry it), and the app
shows the totals only.

Both sides ignore fields they don't know; the app leaves out a row whose
`kind` it doesn't know, and draws a row whose `id` it doesn't know in grey
after the ones it does.

## Editing a message

Mike can go back to one of his own messages, change it and carry on from
there, as in Codex: the agent forgets everything from that message on,
the files it changed since are put back, and the edited text is sent as
if the rest had never happened (Mike, 28 Oct 2026, picked undoing files
too).

`threads.edit { threadId, seq, text, images? }`, in order:

1. **Checks.** `seq` must be a `user.message` that Mike sent (no `origin`,
   or `"phone"`; not a message from the runner, a schedule or an agent),
   that started its own turn (it comes before the `turn.started` with its
   `turnId`; one sent into a running turn went into that turn, and can't
   be cut out of it alone), and that isn't already hidden by a
   `thread.rewound`. Otherwise `-32602` saying why.
2. **Stops the thread.** A running turn is interrupted and the edit waits
   for it to end. Messages queued behind it are dropped (they came after
   the edited one); one sent while the edit is under way waits and goes
   after the edited message. The CLI is released, background work and all.
   As going back needs a fresh CLI, background shells and sub-agents
   can't survive it, even ones started turns before the edited message
   (an upload Mike lost that way, 4 Nov 2026). So while the thread has
   any (`background` in its summary), the edit is `-32050`, before
   anything is stopped or cut, with what's running in `message` and
   `data.background`; the client asks Mike and sends it again with
   `stopBackground: true` to go ahead, which stops them with a
   `system.note` saying what.
3. **Cuts the conversation.** The message's `turnId` is the id the agent
   got it under. Claude: the runner finds that id in the session's
   transcript and the next start resumes at the entry before it (the Agent
   SDK's `resumeSessionAt`), so the CLI writes the rest of the
   conversation as a new branch. Codex: `thread/revert` with
   `beforeTurnId`, the Codex turn that message started (the runner sends
   its id as `clientUserMessageId`, which Codex keeps on the turn's user
   message). A message the current native session doesn't have (the
   thread moved to another login or provider since) is `-32602`. Editing the
   session's first message starts a fresh session, with a handoff note
   when the thread has messages before it.
4. **Undoes files.** Claude sessions keep file checkpoints
   (`enableFileCheckpointing`), and the runner rewinds them to that
   message (`rewindFiles`): every file the session's Edit and Write tools
   (sub-agents' too) changed since goes back, and files they made are
   deleted (`how: "checkpoint"`). When there are no checkpoints for it (a
   session from before this, and every Codex thread), the runner reverses
   the `edit.diff` events after the message itself, newest first
   (`how: "diffs"`); a file that has changed since in a way the diff
   doesn't fit is left alone and listed in `failed` with the reason, as is
   one reached through a link (any in the thread's folder; outside it, one
   a person or agent made), a hard link, a named pipe, one over 16 MB, and
   anything in Threadbear's own folder. Diffs that came with a moved thread
   (`moved: true`, or before its "Moved from" note) are never undone.
   Changes made by shell commands are never undone.
5. **Records it.** A `thread.rewound` event (`fromSeq` = `seq`, `toSeq`
   its own seq - 1, `files`), then the edited text starts a new turn as a
   `user.message` with `editOf: seq`. The thread's open asks, pending
   reviews and panel request from the cut range go.

Everything that reads the thread afterwards leaves the cut events out:
the app's transcript, `read_thread`, handoff notes, Highlights (its pins
stay), the librarian, and what the phone mirror sends from then on
(messages it had already sent stay on the phone for now). `threads.events` still returns them, so
a client can show what was cut if it wants to. A later edit can cut back
further, across an earlier `thread.rewound`.

## Who started a thread

A thread that turns up without Mike having started it leaves him with no
idea why it exists. `ThreadSummary.startedBy` says who did; his own threads
(the app, the phone) don't have one.

| `kind` | `label` | From |
| --- | --- | --- |
| `tool` | what the tool calls itself ("Sentry") | `tb new --from NAME [--why WORDS] [--icon SYMBOL]`; `icon` is an SF Symbol |
| `thread` | "Agent" | `create_thread`, or `tb new` from inside a thread; `threadId` and `threadTitle` name it |
| `schedule` | "Schedule" | a schedule; `ThreadSummary.schedule` has the details. `scheduledBy` is the thread that made the schedule, absent when Mike did, and `editedBy` the threads that changed what it sends, where or when since (kept on the runner in `schedule-authors.json`, never in the backend's row): the memory vault reads them to tell whose words the thread started from (runner/src/memory-vault.ts, `threadTaint`), and nothing draws them. Over RPC a thread's own key always names that thread (a new thread's `threadId`, a schedule's `createdBy`, an update's `by`) and can't claim `schedule` or `runner` |
| `librarian` | "Librarian" | the librarian's fix threads, which it no longer starts (see No fix threads); older threads keep it. `threadId` and `threadTitle` name the thread Mike said it in |
| `runner` | "Threadbear" | a notice from the runner itself, such as a dialog left on a Mac's screen |

A `kind` the runner doesn't know (from a newer caller) starts the thread with
no `startedBy` rather than refusing it.

A thread another thread or a schedule started holds its first message to a
ceiling (`runner/src/runner/ceiling.ts`), kept on its record
(`scheduleStartCeiling`, named for when only a schedule's had one) so a
queue, a restart or a handover keeps it: a thread's, what that thread had as
it asked (`threads.create`'s `creatorMode`), or the new thread's own mode if
Mike allowed more on a card; with no `creatorMode` (another Mac's thread),
the new thread's own mode; a schedule's, the mode it starts the thread at.
A create the main Mac relays to another runner for one of its threads
starts with a line naming that thread (`[Sent by the agent in the thread …`,
`[Started by thread …` or `[Asked for by thread …`), and that runner holds such a first message to
the new thread's own mode. Raised above it before the message reaches its
agent (while its worktree is made, say), the thread gets a `system.note`
and goes to Needs you instead, with no turn (Daybreak finding 224, 2 Dec
2026). Mike's own new threads, and the runner's, have none. For any
message with a ceiling, a raise above it is refused (busy) while the CLI
still holds the message to start a turn with later (Codex while it starts
or steers, ACP during a turn, Claude's CLI while it queues one:
`Session.unstarted`), since that turn would start at the raised mode, and
so is approving a plan that would leave plan mode above it (the card stays
up). Lowering a thread, or setting the mode it has, is never refused.
Words with a ceiling below Full that its agent may not have read stay held
after their turn: until a turn of its agent's completes or new work from
Mike (or a sender with Full) starts one, the runner's own carry-ons (the
network or a login back, a restart, stopped work, a lapsed card, a shell
nudge) carry the lowest such ceiling (`carryCeiling`), and a message a Stop saved for Mike's
next one keeps its own (`interruptedCeilings`), which the combined message
carries when it's merged in, so a raise meanwhile has them withheld with a
`system.note` rather than sent at the raised mode. Raised to Full by Mike
(not an agent) while a turn runs, and its model goes on after the CLI has
taken Full (a Claude CLI once it acks the mode, an ACP
agent once it's in its Full session mode with no switch going; never a
Codex turn, whose sandbox stays as it started; not a compaction), that
turn ends `carryCeiling` as it ends, unless it was stopped or the thread is
below Full by then: his raise of the running turn is his say for it to go on
at Full on what it holds, so a carry-on resuming it gives them nothing he
didn't (thread 60a6fb86, 7 Dec 2026). A raise while idle never does. A
network carry-on held back or dropped, as it's sent or as it leaves the
queue, ends the wait for the network rather than leaving it carrying a turn
that never runs.

The row marks such a thread with the kind's symbol (the tool's `icon`) before
its project or folder, which every row names, and the symbol's tooltip says
who started it and `why` ("Started by Sentry (network blip, sorted)"); on the
phone that's its VoiceOver label. Until 4 Nov the line itself read "label ·
why"; Mike wanted the project back. `why` is a few words: why it was started,
from the starter, until an `end_turn` with `byline` replaces it with how it
came out. A `byline` in a thread with no `startedBy` is dropped. Threads from before
this have none, and `tb new` outside a thread with no flags could be Mike at
a terminal, so it has none either. Mirrored to the phone's row from backend
API 22, and to another runner's sidebar row on a Mac from API 23.

## Who archived a thread

A thread archived on purpose looks the same as one cleared out of the way
unless something says so, and a sweep (the nightly retro, an agent tidying
up) can't tell a thread Mike confirmed from one an agent or Threadbear put
away. So every archive records who did it, as `archivedBy`:

| `archivedBy` | From |
| --- | --- |
| `mike` | the default: the Mac app (the done card, ⌘E, a row's box, a swipe), the phone, the website, `tb archive` at a terminal |
| `agent` | `update_thread`, `end_turn`'s `archive`, `tb archive` from inside a thread |
| `threadbear` | the runner itself, such as a dialog notice archiving itself once it's gone |

An archive can also carry a `verdict` (`worked`, `didntWork`,
`notNeeded`), kept as `archiveVerdict` and said in the thread as a
`system.note` ("Archived by you: it worked."). For a day (5 to 6 Nov) the
done card's Archive opened a menu of these on the Mac, the phone and the
website; Mike went back to a plain button, so no app sends one now, but the
API still takes it and threads archived that day keep theirs. Three more,
`didntNeedToSee`, `gladISaw` and `notSure`, are the `inboxGuess` experiment's (see
"Inbox guess"): the GPUI app's done card sends one from its Archive menu
while that experiment is on, for a thread on its own runner. The Convex
relay and `phone:update` still take only the first three, and drop any
other from an archive. A verdict
from anyone but Mike is dropped. Both fields are set afresh by each archive and only reported while
`archivedAt` is set, so bringing a thread back needn't clear them; threads
archived before 5 Nov have neither. `read_thread` and `list_threads` say
them ("archived by the user: it worked").

## Search

Every search (the Mac's sidebar, `threads.search` and `list_threads`, the
phone's inbox, `phone:search`) matches a thread's title and `preview`, and
its `keywords`: up to 20 lowercase words, space-separated, at most 200
characters, that someone might type to find it and its title doesn't
have. "dentist" finds "Wisdom tooth meeting location" (Mike, 11 Nov, on
his phone). The librarian writes them: each look's answer has `keywords`,
which replace the thread's when there are some. Threads it never looks at
again (everything from before 11 Nov) get them from the keyword sweep:
every two minutes, while the librarian is idle and not paused, one small
model call for the 15 newest threads with none, from their title, first
message and last reply. A thread the model gives nothing for gets `""`, so
it isn't asked about again; one in a private folder is never sent. On the
librarian's day counts like a look, on the pool's logins.

A thread's backend row and its `threadIndex` row carry `keywords` from API
74, and the `threads` table has a search index on them. From API 74
`phone:search` also takes `everywhere: true`: threads in any list, not only
archived ones past the den's newest 100, and after the title, keyword and
preview matches, threads with the words in any of their `messages` rows
(a search index on `text`, which the message caps keep to tens of MB). The
phone keeps each thread the phone has in its own section, and puts the
rest after its archived ones. An older phone sends no `everywhere` and gets
what it did before.

## Asking for a thread

The Open Anything box (⌘K) can be told what a thread is about in a
sentence, for when its name won't come: "the thread uploading the footage
from filming today" found "Upload SF office takes to Bruce" (Mike, 10 Dec
2026, who had typed `footage`, got eight other threads, and started a new
thread to ask where it was). A name he's sure of still opens as before,
with no model call. It was the `askBox` experiment from 10 to 15 Dec 2026;
a runner from then with it off answers `off: "experiment"`.

`ask.threads` hands the words to the runner's small model (Haiku, on the
pool, as the librarian's other calls are) with a list of candidates, one
line each: the first 8 characters of its id, its state (running, open,
hibernating, archived), when it last did anything, its title, the
librarian's brief and its search words. The candidates are every thread
that isn't archived, the 50 archived ones that did something most
recently, and the 100 other archived ones that share most words with the
text (title, brief, search words and last reply, common words left out).
A thread in a private folder is never listed, and other runners' threads
aren't: only this runner's own.

```ts
type AskHit = {
  threadId: string
  sure: boolean     // the model would bet on this one; false is a maybe
  brief?: string    // the librarian's line on where it's up to, when it has one
}
```

The answer is at most 3 hits, best first, and none when nothing fits. Only
a first hit that is `sure` may be opened without the user picking it.

The model's process takes about half a second to start and the answer
about two (measured 10 Dec 2026: 0.7 s to the first token, then a second
of the model thinking, which the CLI has no switch for on Haiku). So the
app sends `ask.warm` as the box opens and again after each answer while
it's still up: the runner starts the process then, on the login the call
would use, and the next `ask.threads` writes its question to it. One warm
process at a time, stopped after 90 seconds unasked, when the runner
stops, and never left behind by an ask that used it. With none warm,
`ask.threads` starts one and waits. Each ask is one line in the model
ledger (`feature: "ask"`).

## Searching Agent Archive

With the `archive` experiment on (docs/experiments.md) and Agent Archive
installed on the runner's machine, the Mac's sidebar search also searches
the archive: every word said anywhere in a session, sessions run outside
Threadbear (the terminal, Codex, T3 Code), everything from before
Threadbear, and every machine that syncs to it. The runner never holds
an archive credential: it runs the archive's own command, `agent-archive
search --json` and `read --json`, which uses the read-only key the
archive's MCP server uses, and passes the answer on. Nothing goes to the
backend, so the phone and the website don't search the archive.

```ts
type ArchiveHit = {
  threadId: string            // the archive's thread id (31 to 37 lowercase letters and digits)
  title: string               // its Threadbear thread's title when it has one, else the archive's
  agent: string               // "claude" | "codex" | "grok" | "muse"; tolerate others
  folder?: string             // the session's working folder
  machine?: string            // the archive's name for the computer it came from
  updatedAt: number           // ms
  sequence: number            // the matching message's place in the session, for archive.read's around
  snippet: string             // up to about 240 characters around the first match, one line
  threadbear?: { threadId: string, title: string }  // the Threadbear thread it belongs to, if any
}
type ArchiveThread = {
  threadId: string, title: string, agent: string, folder?: string, machine?: string,
  createdAt?: number, updatedAt: number,
  messages: number            // how many messages the session has (user and assistant)
  url?: string                // the archive reader's page for it
  threadbear?: { threadId: string, title: string }
}
type ArchiveItem = {
  sequence: number,
  role: "user" | "assistant",
  text: string                // at most 8 KB, clipped with "…"
}
```

One hit per archived session, best first. The app sends a search once
typing pauses (about 400 ms) with three or more characters, and shows its
own threads first, so the archive can't slow them down; a late answer for
older words is dropped. A hit whose Threadbear thread is in the app's
lists opens that thread, and is left out when that thread is already among
the search's own results. Any other hit opens read-only in the thread's
place: the messages from `archive.read`, the matching one in view, with
Open in the archive (the reader's `url`) and New thread from this, which
starts a new thread's message naming the archived session, so its agent
reads it with the archive's tools.

A runner without the experiment answers `{ hits: [], off: "experiment" }`,
and one where the archive's command isn't there `off: "not_installed"`;
the app then shows nothing for the archive. A runner from before answers
`-32601`, the same. A search that fails (the archive's server can't be
reached) is an error whose message says why, which the app shows under
the Agent Archive heading. The command gets 20 seconds.

With the same experiment on, every thread's agent gets the archive's tools:
the runner adds the archive's MCP server, `agent-archive`, to each Claude
and Codex session it starts, the same command Mike's own config names,
so threads on a login whose config doesn't have it (the cloud box's)
have it too.

## What Mike last asked

A thread's summary carries `asked`: the last message Mike sent it, at the
Mac or from his phone, as one line of at most 140 characters. Messages he
didn't write leave it as it was: the runner's own (`origin: "runner"`), a
schedule's, and another agent's (`sentByAgent`). A design review's reply
is his notes, joined, or "Picked <option title>" when he left none. It's
absent until he's sent something. A thread from a runner before it learns
it from the last 300 events of its log when the runner starts, unless it's
archived. The Mac app's sidebar shows it as the tooltip of the line under a
thread's title ("You: ..."). That line names the thread's projects or
folder: Mike tried `asked` there (3 Nov), then the thread's `preview`, and
went back to the project on 4 Nov. A thread's row in the backend carries
`asked` too, from API 31, and so does a `threadIndex` row, from API 32, so
a Mac's tooltip has it for another runner's threads. The phone doesn't
show it.

## What Mike first asked (taken out)

A thread's summary carried `request` from 20 to 23 Nov 2026: Mike's first
message to it as one line, for the Mac app's Feed (experiment `feed`),
which was taken out with it. Runners don't send it now, and clients ignore
it from an older one. A thread's record from then keeps it, unread. A
`threadIndex` row from a runner of backend API 96 or 97 may still carry it,
so the backend still takes it (and still cuts it to 400 bytes), but
nothing reads it.

## Loose ends

`runner/src/loose-ends.ts`, `runner/src/runner/loose-ends.ts`. Tried as
the experiment `looseEnds` from 7 Nov 2026, standard since 16 Nov (typed
asks fell to two in five days, and nine in ten archives came from the done
card's button). On 6 Nov 2026 Mike typed some form
of "anything else, or should we archive?" 27 times rather than click the
done card's Archive, which puts a thread away at once: he wanted to know
nothing was left first. The runner now checks what it can see for itself
and puts it on the done card, so Archive stays a plain button.

When a turn completes with `needs: "nothing"` (and isn't archiving
itself), the runner checks:

- `unlanded`: commits on the thread's worktree branch that `main` lacks
  (`git rev-list --count main..<branch>` in the main checkout);
- `uncommitted`: files in its worktree, tracked or untracked, that
  `git status --porcelain` lists (ignored ones don't show); and outside
  a worktree of its own (a shared checkout, another repo), the files it
  changed (its Highlights' `edited`) that git lists, per repo, never the
  rest of that checkout's status, which holds other threads' work;
- `unpushed`: commits it made (its Highlights' commits) in a repo outside
  its worktree that has a remote, which no remote branch contains;
- `unmerged`: commits it pushed there that are on an `origin` branch but
  not on `origin/HEAD` (or `origin/main`, `origin/master`), one line per
  branch, at most three. For a GitHub remote the runner asks `gh api
  repos/<owner/repo>/pulls` for the newest PR from `origin`'s owner's
  branch (from a temp folder, so the repo's git
  config never runs; kept a minute): an open PR names itself ("PR #1092 in
  website is still a draft"), by the GitHub name of the repo it's in, not
  the checkout's folder (a worktree's can be anything), and a merged or
  closed one whose head is still the branch's tip drops the line, as a
  squash merge leaves the
  commits off main (one from before newer pushes doesn't). In a fork (an
  `upstream` remote that's another GitHub repo) it asks there too, for a PR
  from `origin`'s owner: an open one names itself, one merged at the
  branch's tip drops the line, and one closed unmerged doesn't. Every git the
  check runs (the worktree's status and commits too) goes through
  `untrustedGit`, so neither a repo's config nor a submodule's can run
  anything: it runs by itself when a turn ends, in any mode. Besides
  the repos of its `edited` files, the thread's own folder is looked in
  for its commits (a repo it reached only through a shell, elsewhere,
  isn't found). Only `origin` counts: work pushed to a fork remote isn't
  seen. At most six PR lookups per check, and opening the thread doesn't
  start one while another is running. Added 11 Nov 2026, when a thread said Done with three draft
  PRs unmerged;
- `thread`: a thread it started (`startedBy.threadId`), not archived,
  that's running or waiting on Mike, with `threadId`. One with background
  work going and no card asking Mike anything "is still working", as the
  sidebar has it under Running (since 20 Nov 2026: one whose turn ended
  with a review round running in a shell read "is waiting for you"), and
  its starter's card is checked again when that work starts or ends;
- `scheduled`: a schedule that sends to it and will run again (`at`:
  `nextRunAt`), at most three. It doesn't stop an archive: an archived
  thread comes back when one runs;
- `running`: background work its CLI is still running (a shell, a
  monitor, a sub-agent; the summary's `background`, less any that's
  finished and waiting to be read), at most three: "Still running: Land
  the fix on main. Archiving stops it.", as archiving stops the CLI and
  its jobs with it. A job's words past 100 characters are cut where no
  secret is split, and then end the line ("Still running (archiving stops
  it): <words>…"), so a key the scrub learns of later is still seen cut
  off at the end. Checked again when the list of jobs changes.

Until 13 Nov 2026 there was also `open`: up to three lines the agent wrote
itself, through an `open` argument on end_turn (added 11 Nov, offered
while the experiment was on), for what it was waiting on that the runner
can't see. Mike asked of one ("Geoff putting the portal and lights pieces
into the next newsletter"): "what can I action on with this?" Of the 14
on his cards that day none gave him anything to do or click: nine were
the thread's own job still going (seven "waiting in the landing queue"),
which `running` now says from what the runner knows, four waited on
another person, and one listed threads it had started. So the card lists
only what the runner checked. What waits on someone else goes in the
agent's reply; if there's more for it to do when they answer, it
hibernates with end_turn's `snooze`. A session from before still has the
argument: its lines are dropped, and its accepted end_turn is told so
("Your "open" lines aren't shown any more: say them in your reply
instead…"). A record's `needs.open` from those days is left where it is
and not read.

The result goes on `ThreadSummary.looseEnds`: `{ seq, ends, at }`, where
`seq` is the done card's `turn.completed`. `ends: []` means it checked and
nothing's left; the field is absent when there's no check for the
thread's current card (off, a card of asks, a turn running, the first
check still going). It's checked again, for a card that has one, after an
action runs on the thread (Land), when a client subscribes to it (at most
every 5 seconds), and when a thread it started completes a turn or is
archived. Clients show an unknown `kind` as its `text`.

An `unmerged` one naming an open PR also has `url` (the PR's address,
`https://github.com/<owner>/<repo>/pull/<n>`, in the repo the PR is in:
`upstream`'s for a fork), `label` (the chip's words, `<repo> #<n>`, as
`components-submissions-directory #59`) and `after` (the words after it,
`isn't merged` or `is still a draft`). Two checkouts of one GitHub repo
(a clone and a worktree with another folder name) give one line, as the
check keeps only the first loose end for each `url` (since 17 Dec 2026,
when one PR showed twice under two folder names). `text` is still the
whole line, for older apps. A client that knows these fields draws
`label` as a PR chip opening `url`, then `after`; one that doesn't
shows `text`. They stay on this runner's summary: the backend row (below)
keeps only `kind`, `text`, `threadId` and `at`, so the phone, the website
and another runner's relay show `text`.

The Mac app lists them under "Still open" (a `thread` one links
`thread:<id>`); `scheduled` ones alone go under "Coming back". With none
left it shows just Done (a "Nothing left open" label beside it was cut on
9 Nov). The phone and the website show them the same way on their done
cards, from the thread row's `looseEnds` (backend API 73: the summary's
`ends`, sent only while its card stands, so idle, `needs: "nothing"` and
not archived; an older backend's row goes without it). Another runner's
thread on the Mac shows them too (since 12 Nov 2026): the relay reads them
from that thread's backend row while it's open and puts them on its row in
`remoteThreads.list`/`.updated` (and a `thread.updated`) as `looseEnds:
{ seq, ends }`, `seq` being the relay's own `turn.completed` for the card,
only when the row's `cardTurn` (API 76) is that card's turn: a newer
turn's row can come before its messages.
The sidebar's rows don't carry them, so a thread nobody has open has none.

## Nested threads

Experiment `nestedThreads` (`runner/src/runner/nested.ts`, the GPUI app's
sidebar), off unless `runner.json` has `"experiments": { "nestedThreads":
true }`. On 13 Nov 2026 Mike pointed at "GPUI Port Coordinator", which had
started 25 threads in a day: its unfinished ones sat loose in his Inbox and
Running with nothing saying where they came from, and it woke 79 times in
24 hours for their reports, 47 of them only to retell a report to him. He
picked threads nesting under the thread that started them, like
sub-agents, with no "coordinator" mark (mockups in
`~/dev/me/misc/ghostex-notes/mockups/sub-*.png`).

- **Which threads nest.** One whose `startedBy` is `{ kind: "thread",
  threadId }` naming a thread the client has, that isn't `detached` and
  whose starter isn't archived or deleted. One level deep: a thread started
  by a nested thread nests under the top one of its line. Threads a tool,
  a schedule, the librarian or the runner started never nest, and nor do
  another runner's (their `startedBy` has no `threadId`).
- **Choosing at the start.** `create_thread` takes `nested` (default
  `true`); `false` is for a thread that isn't part of the starter's work
  (Mike asks for one about something else, a tooling fix in another repo).
  It reaches the runner as `threads.create`'s `detached: true`.
  `threads.update`'s `detached` changes it later: the sidebar's Move Out
  From Under and Put Back Under.
- **Where the group sits.** In the sidebar the starter's row heads the
  group and its threads sit indented under it, never with rows of their own
  elsewhere. The group goes where its most urgent member would: Inbox if
  the starter or any of its threads waits on Mike, else Running if any is
  working, else where the starter is. Archived threads of the group show
  as one "N finished" line. The group opens by itself while one of its
  threads waits on Mike and folds otherwise; Mike can open or fold it, and
  that holds while the app runs. Folded, the starter's row says how many
  are working or need him ("5 working", "1 needs you").
- **Who started it.** A thread with `startedBy.kind` `thread` opens with
  one line above its transcript: "Started by <starter's title>" (a link)
  and `startedBy.why`.
- **Reports wait for the end.** An agent's `send_message` to the thread
  that started it (not `detached`) is held, not delivered, while the
  starter isn't in a turn and any thread it started (nested, so not
  `detached`) is still working, the sender included. The sender's tool says
  it was held. Held reports go to the starter together, as one message,
  once none of its nested threads is working (a thread waiting on Mike, on
  a card, or hibernating counts as not working), or straight away when one
  of them fails or is stopped. If the starter is waiting on threads
  (`waitingOn`) and they're all done, the reports go with that wake rather
  than as a second one. A message from Mike to the starter takes the held
  reports in first. Held reports are kept on the starter's record
  (`heldReports`), so a restart doesn't lose them. Each keeps a `ceiling`,
  the starter's access as it was held (`send_message` let it reach the
  starter then). When they go, a report
  whose ceiling the starter has since been raised above (and whose sender
  hasn't been raised to match) isn't passed to its agent: the starter
  gets a `system.note` naming the sender and goes to Needs you instead,
  with no turn for those reports (`runner/src/runner/ceiling.ts`; Daybreak
  finding 164, 22 Nov 2026). One held before ceilings counts only the
  sender's access now.

The desktop app only for now; the phone and the website show threads as
before.

## A quiet inbox

`runner/src/runner/quiet-inbox.ts`. On 12 Nov 2026 Mike asked why three
threads other threads had started sat in his inbox with nothing for him to
do. Tried as the experiment `quietInbox` until 16 Nov, then made standard.
The experiment also hibernated a finished thread whose only loose ends were
threads it started, waking it with their replies; that was taken out, as it
hid threads Mike wanted to read (a starred coordinator, the daily brief) and
its wakes rarely had anything to say. A wait the agent asks for itself
(end_turn's `waitFor`) is unchanged.

When a turn finishes for good (completed, `needs: "nothing"`, nothing
queued or running, no card waiting, no lab review of it started or owed,
and not putting itself away with `archive`, `snooze` or `waitFor`), and the
thread's `startedBy.kind` is `thread`, it isn't `detached` (unless
`startedBy.passedBack` says another runner passes its replies back to its
starter, and that starter isn't on this runner: runners.md, "New threads
there"), its `next` is
empty and Mike has had nothing to do with it, the runner gathers its loose
ends as the done card does (above). A `detached` thread is left in the
inbox. `create_thread`'s `nested: false` is Mike asking for a thread of his
own about something else, and the reply is often what he wanted to read (26
Nov 2026: the daily brief started a perpetual spinach lookup that way, and
quiet inbox archived it before he saw where to buy it). If nothing is left at all
(no `scheduled` either), it's archived (`archivedBy: "threadbear"`) after a
`system.note`: "Archived: another thread started this one, and it finished
with nothing left for you." If all that's left is threads it started
(`thread` ends, working or waiting on Mike), it stays in the inbox, and
each of them finishing or being archived looks again (`recheckStarter`),
as long as the thread's done card is still the one it finished with; the
last one going archives it, with no turn of its own.

Mike has had something to do with it if there's a message of his after its
first (an answer to its card counts), a star, or it's been unarchived by
hand (`keptOut` on its record, set by any `threads.update` with
`archived: false` on an archived thread). Its first message is its
starter's brief whatever it looks like, as `tb new` from an agent's shell
has no "Sent by the agent" line.

Anything else stays in the inbox: a turn that asks, fails or is stopped,
one with follow-ups, uncommitted or unlanded work, an open PR, or a turn that
pinned a preview, left a pending panel request, generated an image/video or
rendered visuals in its reply. A message, an archive or a hibernate that arrives while git
runs wins, and a check that fails leaves the thread where it is. Threads a
tool, a schedule, the librarian or the runner started are left alone: they
are often what Mike wants to read, and no thread holds their result. A
helper its starter writes to again comes out, runs and goes back the same
way. The starter hears nothing new from this: it's woken only if it was
waiting on the helper, and the helper shows as archived under "Threads it
started" in its Highlights.

Your own threads join in when `Settings.quietInbox` (`"quietInbox": true` in
`runner.json`, Settings > General > Quiet inbox; off by default; started as
experiment `quietInboxMine` on 23 Nov 2026 and made a normal setting on 29 Nov)
is on: the strong model's guess decides, and an archived row offers Should Have
Shown Me. See "Inbox guess", "Acting on it".

## Inbox guess

`runner/src/runner/inbox-guess.ts`: Quiet inbox for your own threads
(`Settings.quietInbox`, off by default; started on top of the `inboxGuess`
experiment from 18 Nov 2026, which was retired on 29 Nov once Quiet inbox
became a normal setting). About half the threads Mike archives from his inbox
are ones he didn't need to see: he'd told the agent what to do, it did it, and
the reply is a receipt he has to load back into his head to put away. A helper
thread like that archives itself (A quiet inbox); his own don't, as a reply is
often the thing he asked for and hiding one of those is the expensive mistake.
With `Settings.quietInbox` on, a strong model's guess archives the routine
ones (Acting on it, below).

**The guess.** When a turn finishes for good as in A quiet inbox (and
`Settings.quietInbox` is on), the
runner makes a guess for its done card (`seq`, the turn's `needs` event,
as loose ends use): `skip` (it could have gone straight to Archived) or
not. A turn with any loose end (uncommitted code, unmerged PRs, a booked
check-in), or one that pinned a preview, has a pending panel request, generated
an image/video or showed visuals in its reply (inline images/pages or
`mermaid`/`html` blocks outside code), or has a suggested follow-up that
finishes the job once something happens ("release it once approved", "once he
forwards them": `pendingStepWhy`), is never a skip, by rule, and no model
is asked. Nor is a turn after an unread answer (`earlierAnswer`,
`unseenAnswerWhy`): one or more earlier turns ended with a done card
(`outcome: "completed"` with `needs`; not one that only waited on a shell it
started) after Mike's latest message (not a tool's, schedule's or thread's
opening brief, the first line of a thread `startedBy` marks), so this turn was
started by something else (another lab's review, a schedule, the runner,
another thread's agent); his `lastSeenSeq` is below the latest of those
cards; and no runner line has archived the thread since his message (his own
archive, the agent's as asked, or Quiet inbox's on an earlier card means it
was dealt with; a background task's note that happens to start "Archived"
doesn't count). On 2 Dec 2026 a Codex review's receipt was archived this way and
hid the answer to "what's this orange thing supposed to be?". When he has
seen those replies, the model is shown the latest, as already seen. A helper nobody's
touched that has no follow-ups archives itself (`settleQuietly`) and is not
guessed, and nor is another lab's review. Otherwise `models.generate` is asked
(`strong`) Opus (or Codex when the pool's Claude logins are out of room) with
`GUESS_SYSTEM` (prompt 5: protects scheduled briefings/scorecards and short
factual question answers, judges suggested follow-ups in context rather
than auto-showing them, and shows one that's the job's last step waiting on
something outside; prompt 6 adds the seen earlier reply above) and the thread's title, who started it, Mike's latest
message, any newer message that isn't his, the reply, and any suggested `next`
follow-ups (each clipped, as data between tagged lines). A model that can't run (no pool, a private folder, no room) or
gives no clear answer has no guess. The guesses are kept on the thread's
record as `inboxGuess: { seq, guesses: [{ by, skip, why }] }` (`by` is the
model's id, or `"rule"`), which no summary carries.

**A question settled elsewhere.** A card that asked Mike something gets no
guess, as it needs him. Once what he said in another thread has `resolved`
every ask on it with no turn (needs-you.md, "Asks settled elsewhere"), the
guess is made then (`clearedCard`), under the same rules. The model is also
shown what was asked, how it was settled, and that no turn has run there
since, so a decision the agent still has to act on is a show. His having seen
the card doesn't hold it, as he'd left it there for the question.

It stays in the inbox if anything else happens there before the model answers
(an approval, a snooze and its wake, a note), if he opens or changes it
(`threadTouched`), with work, mail or a message still on its way, a plan
waiting for his go-ahead, another thread waiting on it, an unread mark, or a
runner handing over. So does a card with a rule's ask on it, or one held for a
job (`afterJobs`), and cards cleared earlier are never gone back to. On 23 Dec
2026 a CI fix whose one question he'd answered in another thread sat in his
inbox with nothing on it.

**A guess lost with its runner.** A guess takes a few seconds, and a
runner handing over lets a thread go half a second after its turn ends,
so the guess being made there is dropped (seven of Mike's first sixteen
answers had none beside them, 19 Nov 2026). The runner that takes the
thread on makes it instead (`catchUpInboxGuess`): as it adopts a thread
that is `finished` with a done card and no guess for it, and at start for
such a thread that finished within the last hour (`GUESS_CATCH_UP_MS`;
not every finished thread in the inbox, which would be a model call each
at every start). The follow-ups come from the card's `turn.completed` and
the reply from the turn's last text. A runner that stopped between
writing a guess and saving the thread leaves two lines for one card; the
later one counts.

**The file.** `<home>/inbox-guess.jsonl`, a line each:
`{ at, kind: "guess", threadId, seq, prompt?, guesses }` when a guess is made
(`prompt`: which `GUESS_SYSTEM` asked, from 2 on 22 Nov 2026; none is the first),
`{ at, kind: "quiet", threadId, seq, why }` when Quiet inbox archives a thread,
`{ at, kind: "wrongHide", threadId, seq?, quiet, guesses? }` when a thread is
brought back with `verdict: "shouldHaveShown"`, and
`{ at, kind: "revive", threadId, from, putAwayBy, putAwayAt, putAwayWhy, text }`
when you write to an archived or hibernating thread.

**Acting on it.** `Settings.quietInbox` ("Quiet inbox", Settings > General >
Quiet inbox, `"quietInbox": true` in `runner.json`; off by default; graduated
from `quietInboxMine` on 29 Nov 2026).
After the guess line is written, the thread
is archived when the strong model's guess (`strong: true` on it) is a skip
and no rule's guess is among them. Opus, or Codex: a pool whose Claude
logins are out of room has another agent answer on its own default (its
`by` then says `<provider> default on <login>`), and Codex's counts (28 Nov
2026: Mike agreed with 46 of its 47 skips he labelled). When only Haiku
answered, or another agent (Grok, OpenCode), nothing happens. Nor
for a thread that's starred, `keptOut` (brought back out of the archive by
hand once), `detached` (he asked for it as its own thread; the model treats
a report from another thread as a skip, which is how the 26 Nov perpetual
spinach lookup could have been hidden again), another lab's review, has a
design review waiting on Mike, a reminder he set himself (started by the
tool `X bookmarks`: a bookmarked post is something he means to look into),
or whose done card he has already seen (`lastSeenSeq >= seq`: he had it
open as it finished). The checks `settleQuietly` makes are made again, as the
models took a moment: no turn, edit or queued message, still `finished`,
the done card still the last, the thread still in the inbox, and no thread
it started gone back to work. Then a `system.note` ("Archived by Quiet inbox on <when>: it finished
with nothing for you, and Opus judged you didn't need to see it.", naming
Codex instead when it judged, and the
model's `why`; the app explains Quiet inbox on hovering a line that names
it), an archive with `archivedBy: "threadbear"`, and
`quietlyArchived: { at, why, seq }` on the record, which the summary
carries as `quietlyArchived: { at, why }` while the thread is archived by
Threadbear. Any move that brings it out of the archive (a message, an
unarchive, a review answered) or leaves it archived by someone else (Mike
archiving it again) clears the mark (`parkRecord`). The file gets
`{ at, kind: "quiet", threadId, seq, why }`.

**Should have shown me.** `threads.update` with `archived: false,
verdict: "shouldHaveShown"` brings a thread back as any unarchive does
(so it's `keptOut` and never quietly archived again), with a
`system.note` saying who and why ("Brought back from the archive by you
on <when>: Quiet inbox shouldn't have hidden it.", or "by an agent ...: you
said Quiet inbox shouldn't have hidden it." for `byAgent`, which
`tb unarchive` run from a thread sends)
and the line `{ at, kind: "wrongHide", threadId, seq?, quiet, guesses? }`:
`seq` the card it was quietly archived for (else its last done card),
`quiet` whether it had the mark, `guesses` that card's. The GPUI app
sends it from an archived row's menu, and `tb unarchive <id>
--wrong-hide` sends it for the daily thread that asks Mike about the day's
quiet archives (`quiet` lines in the file). The Convex relay drops the verdict, so a thread on another runner
comes back unlabelled, and `phone:update` takes only a plain
`{ unarchive: true }` (a verdict there is refused); they never carry the mark
anyway.

## Secrets

Added 4 Nov 2026, after T3 Code's `request_secret` (its "Asking for a
secret" card). Before this an agent that needed a password, an API key or
a token had to stop and ask in its reply, and whatever Mike typed back
went into the transcript, the phone's mirror and Agent Archive. Codex's
own secret questions were declined (Codex approvals). Now:

- **The tool.** `ask_secret` (a threadbear tool, Claude and Codex alike)
  takes `label` (the card's title, "Mac administrator password"),
  `reason` (what it's for and where to find it), `placeholder?` and
  `timeoutMinutes?` (default 10, at most 60). It puts a card up and
  waits. The agent never gets the value: it gets a file path, an owner-only
  file in the folder beside the data folder, `<home>/../.asked-<name>/`
  (`.asked-Threadbear` beside `Threadbear`; 0600 in a 0700 folder), plus an
  askpass helper beside it (`<file>.askpass`, 0700, a two-line script that
  prints the file), so `SUDO_ASKPASS=<helper> sudo -A ...`, `SSH_ASKPASS`
  and `GIT_ASKPASS` work without the value ever being in a command line.
  Otherwise the agent reads the file inside its command
  (`TOKEN="$(cat <file>)" wrangler whoami`). The tool's text tells it
  never to print it. The folder is outside the data folder so a thread
  below Full access can use its answer too (18 Dec 2026): in `secrets/`,
  where answers went before, the secrets guard refused them, and anything
  inside the data folder is refused next to a wildcard (a `?` in a URL).
  In Auto, Claude's classifier is told an answer is the session's to use
  inside a command, without printing it, and the folder isn't to be listed,
  searched or changed beyond deleting its own answer. Below Full access
  no file tool (Read, Glob, Grep, Write, Edit) reaches the folder, a
  Codex or ACP agent's write there is a code write, and a copy the runner
  makes for a thread refuses an answer it opened as it does a key. The
  folder is used only if it's the runner's own (made owner-only, not a
  link, this account's); otherwise, as where the folder above can't be
  written (`/var/lib/threadbear`), answers go in `secrets/asked/` as
  before, Full access only. Answers still in `secrets/asked/` from before
  are swept there as before. A program a thread runs can still list the
  folder and read another thread's answer from the last 24 hours, as it
  can read Threadbear's keys (SECURITY.md, the same-user boundary). Declined, timed out, or the turn stopped: it says so,
  and the agent can ask again.
- **What the card promises.** The value is kept out of the chat, not out
  of the agent's reach: its commands can read the file, and a command
  that prints it puts it in the transcript. The card says so ("Kept out
  of chat, in a private file this agent's commands can read for 24
  hours"), as T3's does for its file delivery.
- **The event.** `secret.requested` (persisted): `approvalId`, `itemId?`
  (the tool call's), `label`, `reason`, `placeholder?`. It's a pending
  approval like any other (the thread is `waiting`, it's in Needs you, a
  message from Mike declines it first, Stop or a restart expires it),
  closed by `approval.resolved` with `answered`, `deny` or `expired`, never
  with a `message`. No event, log line, summary, mirror row or error ever
  carries the value.
- **Answering on a Mac.** `secrets.answer { threadId, approvalId, secret?:
  string, decline?: true }` → `{}`, over the same connection as
  everything else (loopback, or another runner's `wss://` on the
  tailnet). One of the two is required; an empty or whitespace-only secret
  is `-32602`. The runner writes the file before it resolves the card, so
  a failed write leaves the card open with the error.
- **Answering on the phone.** The Convex mirror never sees the value. The
  runner has an X25519 key pair (`secrets/secret-box.key`, 0600, made on
  first use). The thread row's `pendingApproval` for a secret is `{
  approvalId, kind: "secret", label, reason, placeholder?, key }`, `key`
  the runner's public key (raw, base64). The phone seals the value to it
  and calls `phone:secret { token, threadId, approvalId, sealed?: { epk,
  nonce, box }, decline?: true }` (backend API 35), which queues a
  `respond` command with `{ approvalId, decision: "answered" | "deny",
  secret: true, sealed? }`. The runner opens it; `sync:finishCommand` drops `sealed`
  from the row whether or not that worked. A runner only puts a secret on
  the row for a backend of 35 or later (an older one's schema would refuse
  the write). A phone from before API 35 draws a card it doesn't know as
  Allow/Deny: its Deny declines the secret, and its Allow is refused with
  a note to update the app or answer on the Mac.
- **The seal.** The phone makes an ephemeral X25519 key (`epk`), agrees a
  shared secret with `key`, and derives a 32-byte key with HKDF-SHA256
  (salt `epk ‖ key`, info `threadbear secret v1 <approvalId>`), then
  AES-256-GCM with a random 12-byte `nonce`; `box` is ciphertext then
  the 16-byte tag. All base64. Binding the approval id into the key means
  a sealed answer can't be replayed onto another card.
- **Trusting the key.** A card's `runnerId` and `key` both come from the
  mirror, which the owner key can write for any runner (and, before
  runner keys, any runner's key could; see Runner keys), so the phone
  takes neither on trust. It seals only to a runner whose key it already
  keeps (keychain, by `runnerId`, per deployment), and it keeps keys only
  from the pairing link: `devices.pair` adds a `key=<runnerId>:<key>`
  item for the runner that drew the code (its `secret-box.key`, raw
  X25519, standard base64), and pairing keeps each, replacing any kept
  before for that runner. A card for a runner with no kept key is refused
  ("The phone doesn't know this Mac yet, so it won't send it secrets.
  Answer it on the Mac, or pair the phone again.") and nothing is kept
  from it. A different key from the kept one is refused with "This Mac's
  key changed. Answer it on the Mac." Keys kept before this rule (when
  the first key a card carried was kept) still count, so a phone that
  already answered a Mac's secrets goes on doing so. A pairing link from
  before keys still pairs, but its phone can't answer secrets until it's
  paired with a new code. A second Mac (one whose threads reach the phone
  through the same deployment) is trusted only on a phone that kept its
  key before, or once that Mac draws the pairing code. Every pairing
  link is asked about first, as any web page can open one: from the
  Camera, the pair screen's scanner or the clipboard, paired or not (an
  expired token leaves the phone unpaired, and that once let a link in
  unasked). The question names the server and says whether the Macs it
  may send secrets to change ("Pair with <host>?"); Cancel keeps the
  saved pairing and kept keys as they were. The phone also keeps
  the runner it first saw each thread on (keychain, by `threadId`),
  pinned when the thread first shows in a list or on a trusted secret
  card. A card on a thread whose `runnerId` differs from its pin is
  refused ("This thread's Mac changed, so the phone won't send it
  secrets. Answer it on the Mac."), since runners never take over each
  other's threads (a handover keeps the runner id). Deleting
  `secret-box.key` on purpose, or changing a runner's `sync.runnerId`,
  means pairing the phone again from that Mac.
- **Keeping.** Files and helpers go 24 hours after they're written: the
  runner sweeps the folder when it starts and hourly. Nothing else keeps
  the value: the runner holds it in memory only long enough to write it.
