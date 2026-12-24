# Runner protocol: Tools for agents

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Tools for agents

Every CLI the runner starts knows which thread it belongs to, two ways: the
`threadbear` MCP server for the agent itself, and environment variables for
the commands it runs (`tb`, the deploy script). Both name the same thread.

Every session, Claude or Codex, gets an MCP server called `threadbear`
(`runner/src/threadbear-mcp.ts`), bound to its own thread, so an agent can
drive Threadbear itself: `list_threads`, `read_thread`, `list_accounts`,
`create_thread`, `send_message`, `update_thread`, `move_thread`,
`interrupt_thread`, `delete_thread`, `schedule_message`,
`list_schedules`, `update_schedule` and `delete_schedule` (see Schedules),
and `list_projects`, `read_project`, `create_project`, `update_project`,
`join_project` and `leave_project` (see Projects), and `pin` and
`unpin` (see Highlights), `show_panel` (see Showing panels), and
`wait_for_app_restart` (see App restarts), and `remember` (saves a topic to the memory vault: `scope` `repo`,
`project` or `global`, `project`, `topic`, `type`, `hook`, `text`) and
`propose_rule` (`scope` `global` or `project`, `project`, `topic`, an
existing topic's name or a new lowercase one, for a global rule topic once
a `RULES.md` is approved,
`rule`, one line, and `replaces`, the old lines it goes in place of, each by its exact text or a part only
it has, refused if that names no line or several (with no `rule`, those lines are only taken out): only ever a proposal the user approves, which
appends just that line, or puts it in place of the lines it replaces; its answer says when he gets
an Add, Replace or Remove card (with Skip) for it under the reply, which the runner adds, so the
agent doesn't ask about it itself: needs-you.md, "Rule asks"; one already in
the rules isn't proposed again)
(settings.md, "Memory vault", has who reaches live memory and who
only `memory-offers/`).
`list_accounts` shows each account's provider, note and room left, then
the pools with their logins and room, and which pool a new thread starts
on; `create_thread` and `move_thread` take Codex accounts, and
`create_thread` and `update_thread` take a `pool` (an id or title;
`update_thread`'s `null` or `"pin"` pins the thread to its login). They call the same runner methods as
the requests above, so once a restart has begun `create_thread` and
`send_message` get its "send again in a moment" too. Messages an agent sends
to another thread (or as a new thread's first message) start with a line
saying which thread sent them, `[Sent by the agent in the thread "<title>"
(<id8>)]` (on one line); the app draws such a message as a card from that
thread rather than as Mike's, folded to its first sentence until opened.
`send_message` takes an optional `subject`, which the runner puts first,
bold on a line of its own (asterisks taken out, one line, at most 120
characters), so the folded line shows it. The `then` a thread's agent gives
`move_thread` for itself starts with `[Sent by the agent before moving to
<folder>]` instead, and the app draws it as a card from the thread's own
agent; moving another thread, it starts with the sending thread's line, then
`It moved this thread to <folder> and sent this with the move:`. The
runner doesn't take either kind for Mike's: they leave reviews open and
don't stop a turn for a waiting login switch, and `read_thread` and the
handoff note label them as the agent's.

Every tool but `end_turn`, which checks its own, settles the names in a
call's arguments before anything else reads them (`runner/src/tool-args.ts`,
since 22 Dec 2026). A name the tool doesn't have used to be dropped in
silence, so `read_thread` with `thread` showed the agent its own thread.
`read_thread` and `read_project`, which only read, take the names agents reach
for (`thread`, `thread_id`, `limit`; `projectId`, `project_id`, `id`). Any
other is an error result naming it, the argument probably meant and the ones
the tool takes, with nothing done and no approval card. A null, a blank, a name starting `_` and an argument the tool used to have
(`RETIRED`) are let through and ignored.

`delete_thread` always asks for approval,
even in a thread with full access. Outside full access the tools that
change something or act elsewhere ask too (`pin`, `show_options` and
`show_panel` among them, as they can open a URL or a panel that runs
commands), and the ones that only read or end the turn
(`NEVER_ASK_TOOLS`: `end_turn`, the list and read tools, `unpin`,
`ask_secret`) never do, in any mode. No tool can delete, interrupt, snooze
or archive the thread that's calling it; `tb` inside a thread refuses the
same.

Raising access. From a thread whose mode isn't `full`, a call that would let
something run with more access than the caller has puts up its own
`approval.requested` (options `["allow", "deny"]`, the title saying what it
would do) and waits for it, whatever the CLI's rules or Auto's classifier
said about the tool: `update_thread` or `update_schedule` setting a mode
above the target's (`ask` < `auto` < `full`), `create_thread` or a
`new_thread` `schedule_message` with a mode above the caller's,
`create_thread` or a `new_thread` `schedule_message` on another runner with
a mode above Ask (that runner can't check the caller again once it has the
request, so a lowering meanwhile couldn't stop it; a thread's own key is
refused the same),
`send_message`, `move_thread`, `schedule_message` or `update_thread`'s
`title` to a thread with more access than the caller (a title reaches its
agent and others', as in list_threads; `tb` refuses the
same rename), `join_project` putting such a thread in a project,
`update_project` changing the title, goals, state, notes or folders of a
project such a thread is in (by the project's list or the thread's own), `move_thread` of a thread a schedule's check runs for
(the check runs in its folder), `update_schedule` changing the text, title, time,
folder or paused state of a schedule whose runs are above the caller or that
has a check, and any `check`. A project-update approval names the current
project as `{ title, id }` in its input, separately from any proposed new
`title`. A thread's access there is the most its agent
has now (`Runner.accessOf`): its mode, or more while a turn that had more is
still running, as a Codex turn keeps the mode it started with. Setting the
mode a thread or schedule already has is left out of the write, so it can't
raise it back if it lands after the mode was lowered. `schedule_message`,
`create_thread` and `update_project` read the caller's mode again just
before they make or change anything, and a caller lowered while one waited
(on a folder, a card, a login) is refused; the schedule and the thread
carry the mode the call was allowed at to the scheduler and the runner,
which check it once more as they save, and a thread started on another
runner is checked just before the request goes (Daybreak finding 222). With
schedules in the backend, a thread's new schedule is checked again once the
backend has it, and deleted if its maker was lowered meanwhile: it goes
there paused, is resumed only after that check, and is checked once more
after the resume (this runner doesn't run it until then; one for another
runner has its first run a minute out at the soonest, so that check comes
first). A save that fails takes it out again, or leaves it paused. Until
that last check it's in `schedule-activating.json`, so a runner that
restarts or takes over checks it before running it, and Run now and a run
asked for from another runner wait for it too. An
`update_project` with no card still sets the brief's ceiling to the
caller's mode, so a thread raised later isn't told it at the start of its
sessions (projects.md, "Brief ceilings"). Without a `permissionMode`, a thread such a
caller starts or schedules gets the caller's mode, not `full`. A folder on a card is where it
really leads, links followed, and that's the folder used; one that leads
elsewhere by the time Mike answers is refused (full access callers keep
the path as written). `join_project`'s card shows the project's whole
brief (title, folders, goals, state, notes, links), and one
that changed while the card was up is refused; `update_project` asks for
links too. A project with a folder that's a link can't
be joined to such a thread this way at all, as the link can be pointed
elsewhere after the card; Mike can do it himself. A message's sender line is
on its card, one line, and goes as shown. A card shows every argument of the call whole, never a
first part of one: a string longer than an event takes (16 KB) is refused
with no card. Denied or
expired, nothing changes and the tool says so; a message from Mike declines
it. Lowering a mode never asks, except another thread's that has more access than the caller (it would let its schedules be deleted), and a `full` thread is never asked. There's no tool for restarting the runner: that's `runner.restart`.

Other runners' threads, as the Mac's sidebar has them (`remoteThreads.list`),
reach the tools through the relay (see "Other runners' threads through the
backend"), so only on the owner key: `list_threads` lists and searches them
with this runner's (the same lists and the same word match on title and
preview), each row's flags ending `on <runner name>`; `read_thread` reads
one's messages from `threads.events` in relay seqs (its settings say the
runner, and tool output stays there; like the app's view, it still has
messages an edit there took out, as `thread.rewound` isn't mirrored);
`send_message` sends with `threads.send`, and says the message is queued
rather than sent when that runner hasn't taken it (`queued`). A thread id or prefix is looked for in both, and one that
fits threads in both is refused like any other. `interrupt_thread` stops
one with `threads.interrupt`, and `update_thread` snoozes, wakes,
archives or unarchives one with `threads.update` (an archive with
`archivedBy: "agent"`, below); its title, model, pool and mode stay with
that runner, which alone knows whether Mike named it, and snoozing until
the next release isn't asked of it. `move_thread` and `delete_thread`
say it's on that runner rather than that it's missing. A
runner that isn't watching the list (no app connected lately) starts the
watch and waits up to 3 seconds for its answer, rows and all (a refusal or
an error ends the wait); one that runs out isn't waited for again for a
minute. A draining runner has stopped its sync, so its kept turns ask the
primary instead: `remoteThreads.list` with `forTools: true` over its link
for the list (the primary answers as for its own tools, the wait
included), and the other calls passed on to the primary, whose relay
takes them as it does the Mac app's. With sync off, a runner key or the backend failing, they see this
runner's threads only.

| Variable | Value |
|---|---|
| `THREADBEAR_THREAD_ID` | the id of the thread the CLI belongs to |
| `THREADBEAR_HOME` | the runner's data dir, where `tb` looks for a runner (agents may point it at a dev runner) |
| `THREADBEAR_RUNNER_HOME` | the runner's data dir too, which agents never change: the scripts' guards against restarting the runner a thread runs on go by it |
| `THREADBEAR_RUNNER_VERSION` | the runner's version, as in `hello` |
| `THREADBEAR_MEDIA_DIR` | the thread's media folder (`<data dir>/threads/<id>/media`): the only place a shared page's pictures come from (see "Sharing") |
| `THREADBEAR_NODE` | the Node binary the runner runs on, so the repo's scripts a thread runs (`check.sh`, `tb land`, `deploy-runner.sh`, a worktree's setup) use the same one (`runner/scripts/find-node.sh`) |

The runner also puts a `bin/` with `tb` in it at the front of `PATH`, so a
bare `tb` in a thread is the `tb` that matches the runner: on macOS and
Linux a release's runner gives `<data dir>/runner/current/bin`, the link each
deploy and rollback moves, so a CLI that outlives the runner that started it
still gets the release this Mac runs now; a runner run from source, and any
runner on Windows, gives its own `bin/`. Like every variable here, the
value is from when the CLI started: `THREADBEAR_RUNNER_VERSION` is the
version of the runner that started it, which may since have updated.

**Work another open thread has.** `end_turn` adds one more once-a-turn
refusal (the others are in needs-you.md), naming the other threads by id only
(`thread:<id>`; their titles and cards are other agents' words). A thread
another thread, a schedule or a tool started (`startedBy`) that sent a message
this turn to an open thread other than the thread that started it (a
schedule's run counts the thread that booked it as an owner too), and isn't
archiving, snoozing or waiting on threads, is refused with `Not ended: this turn
you passed work to another thread that is still open` (`handoffNudge`):
anything left for Mike goes to that thread, and this one ends archived.
Otherwise a turn with a message from Mike linking a whole thread id
(`thread:<uuid>`, not another agent's message) still waiting on him (card
`needs: "you"`, not archived), that it didn't message this turn, is refused with
`Not ended: the user pointed you this turn at another thread that is still
waiting on them` (`settledElsewhereNudge`): if its work settles that one, it
tells it so. Otherwise a turn ending with needs `"nothing"`, not put
away, with a message from another thread in it (send_message's
`[Sent by the agent in the thread ...]` line; not a report from a thread it
started, here or on another Mac, nor the brief it was started with; with
nothing else putting it away) is refused with `Not ended: another thread messaged you this turn`
(`settledHereNudge`): if that message says its work is done or handled there,
it ends with `archive: true` (end_turn's `archive` says so too). Only one of the
three comes a turn. In such a turn without a message from Mike, `archive: true`
over a reply to his own message he hasn't read (Quiet inbox's
`unseenAnswerWhy`) is refused every time (`KEEPS_ANSWER`), and the runner keeps
the thread in the inbox if one gets through, with the note `Kept in the inbox,
not archived: ...` (`Runner.threadMessages`, `hidesUnseenAnswer`). Sub-agents' calls are left alone. `schedule_message` likewise
refuses, once a turn, a one-off (`when`) `new_thread` schedule that isn't
starred or for another runner (`scheduleHereNudge`), as a check on the
thread's own work belongs in that thread. Since 5 Dec 2026: on 3 and 4 Dec Mike
opened such threads four times to say another thread had it.

It refuses, once a turn too, a schedule back to the thread making it that reads
as a look for a named person's reply by email or direct message
(`replyCheckNudge`, `checksForReply` in `needs.ts`), and says to end the turn
with a snooze in words instead ("until Priya replies on Slack about the export
bug, or Friday"): the email watcher wakes the thread on that message, and the
latest time still gives it a turn to check (hibernation.md, "Waiting on a
person"). Only while this runner's own watcher is looking, for a Claude thread
outside a private folder (`Runner.repliesWake`), as nothing else would wake it
with a turn. It leaves alone what the watcher doesn't see (a pull request
review, a build, a Slack channel), going through everyone's messages (a triage,
a digest), jobs for a set time (a post to publish, a reminder) and a schedule
with a shell `check`, which starts no turn until it finds something. A bad time,
cron or time zone is said first, and calling again as it was books it.

## Agent plugins

Support for local [agent-plugins.org](https://agent-plugins.org/) v1.0.0
folders (`runner/src/agent-plugins.ts`), managed in Settings > Plugins. It was
the `agentPlugins` experiment until 5 Dec 2026. The buttons and panels a
plugin can also add, the `plugins` experiment, are in
[plugins.md](plugins.md), with the fields and requests it adds to these.

- **`plugins.list`** `{}` -> `{ enabled: boolean, plugins: PluginView[] }`
  (`enabled` is always `true` now, kept for tolerance).
  Each entry carries `id`, `dir`, `name`, optional `version` and
  `description`, `enabled`, `valid`, `trustState` (`"not-needed"`,
  `"untrusted"`, `"changed"`, `"trusted"`), optional `digest` (what trusting
  it now would bind), `mcpCommands` (each with what really starts, as
  `(runs <program> <args>)`), `skills`,
  `mcpServers`, `ignoredExtensions`, `warnings` and `errors`.
- **`plugins.add`** `{ dir }` -> `{ plugin, list }`. Validates `plugin.json`,
  `skills/` and `mcp.json` under v1.0.0. A plugin with skills or MCP
  servers starts disabled until trusted (skills-only ones too since Daybreak
  249: a skill is instructions agents follow), and so does one with our
  `extensions` section, with the experiment on or off; one with none of those
  starts enabled, with nothing to trust.
- **`plugins.trust`** `{ id, enable?, digest? }` -> `PluginsListResponse`.
  With `digest` (the `digest` the app showed), refuses if the folder changed
  since, so nothing is trusted unseen (Settings > Plugins sends it). Records a
  SHA-256 digest over every file in the plugin folder (path, kind, exec bit,
  size, contents, and each link's target, which must stay inside it; `.git`
  and `.DS_Store` left out) plus each program outside it a server starts: a
  bare command where PATH finds it, and a script's `#!` interpreter (an
  `#!/usr/bin/env NAME` looked up on PATH by Threadbear), each by path and
  where its links lead, and unless only root can change it (root owns it and
  its folder, neither writable by others: `/bin/sh`, `/usr/bin/python3`), by
  its bytes too (`programIdentity`), so a Homebrew or nvm upgrade of node
  asks for trust again, and what the card shows of it (name, skills,
  servers and commands as parsed), so a file swapped between the card's
  read and the hash can't be trusted from that card. Plugins trusted before
  that (12 Dec 2026) come out `"changed"`. A program that can be run but not read, or whose
  real name is a package runner, isn't started. It
  copies the folder into a read-only snapshot under
  `<home>/agent-plugins-snapshots/<digest>/` and turns the plugin on unless
  `enable` is `false`. Its skills are linked into the harnesses' skill
  folders from that snapshot, never the plugin folder (Daybreak 249), and
  MCP servers start only from it
  (`PLUGIN_ROOT` is the snapshot, read-only; `PYTHONDONTWRITEBYTECODE=1`,
  `PYTHONNOUSERSITE=1` and an empty `NODE_PATH` unless `mcp.json` sets them),
  and Threadbear starts a script's interpreter itself by absolute path, so
  nothing is looked up on PATH as a server starts. Each session's start
  checks the folder, the programs and the snapshot again (before the harness
  process starts): any change moves
  `trustState` to `"changed"`, unlinks the plugin's skills and stops MCP
  injection until trusted again (Daybreak 246, 249). Refused, so the plugin can't be trusted to run servers: a
  folder over 10,000 entries or 100 MB, a link out of it (a Python venv made
  without `--copies`), a special file; such a plugin offers no skills either. Skipped servers: a command or `#!`
  interpreter that is a package runner fetching code as it starts (`npx`,
  `pnpm`, `bunx`, `uvx`, `pip`, `docker` and the like, pinned or not: a pin
  doesn't fix its dependencies) or a wrapper that looks a program up again
  (`env`, `nice`, `timeout` and the like), a `#!` line with quotes or a
  relative name, an argument (or a `#!` line's) or a code-path `env` var
  (`PATH`, `NODE_OPTIONS`, `PYTHONPATH`, `LD_*`, `DYLD_*` and the like, each
  part of it, no URLs) naming a path outside the folder and `PLUGIN_DATA`,
  read as written (`namesOutside`: only a plain relative path without `..`,
  a `${PLUGIN_ROOT}` or `${PLUGIN_DATA}` path or a non-`file` URL may carry a
  `/`; so not `node /elsewhere/x.js`, `NODE_OPTIONS=--require /x`, `~/x` or a
  drive letter; other env values are data and aren't checked), a program named by its full path inside the plugin folder
  (a venv script's `#!/…/plugin/.venv/bin/python3`, which would run from the
  folder, not the snapshot: start `./.venv/bin/python3` instead), a command
  in `.git`, and bare commands not on PATH (on
  Windows only an `.exe` or `.com`). What a trusted program itself loads or
  runs from outside the folder by itself (Node's global or parent
  `node_modules`, Python's site-packages, a program a trusted script runs by
  name, inline code such as `node -e`, what it writes to `PLUGIN_DATA`)
  isn't bound, nor is a root-only program rewritten by root, nor a program
  outside the folder swapped in the moment between the check at a session's
  start and the harness starting it: bundle dependencies in the folder. The package-runner and wrapper lists are
  lists, not a sandbox. On Windows a folder link in a plugin needs Developer
  Mode to be copied.
- **`plugins.setEnabled`** `{ id, enabled }` -> `PluginsListResponse`. Refuses
  enabling an invalid, untrusted or changed plugin.
- **`plugins.remove`** `{ id }` -> `PluginsListResponse`. Unlinks managed
  skill symlinks and removes the plugin from `agent-plugins.json`.
- **`plugins.reload`** `{}` -> `PluginsListResponse`. Re-reads every plugin
  folder from disk and re-syncs skill symlinks.
- **Notification:** `plugins.updated` carries the same payload as
  `plugins.list`.
- **Access:** `plugins.list` is readable by thread callers (`rpc-gate.ts`).
  All mutating `plugins.*` methods are refused to thread callers (even on Full
  access) so only the user in Settings > Plugins can add, trust or toggle
  plugins.

Restricted schedule updates include an expected authority snapshot (revision,
thread, runner, folder, effective mode and check). Scheduler compares it inside its
serialized mutation slot and rejects a concurrent change without applying any part
of the requested update.

The same serialization protects restricted delete/run requests and binds the target
thread's current authority. A draining runner advertises `scheduleMutationGuard: 1`
in its owner hello before forwarding schedule mutations; older drains wait until
their current turn finishes instead of forwarding an unbound permission decision. It
advertises `creationGuard: 1` too, before forwarding `threads.create`,
`schedules.create` (both with `creatorMode`) or a `drain.projects`
`create`, `update`, `editNotes` or `appendNote` (with the brief's
`ceiling`); an older drain is refused those, so a kept turn on it can't make a
thread or schedule past a lowering, or change a brief with no ceiling.
