# Runner protocol: Agents, settings and pools

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## ACP agents

Agents that speak the [Agent Client Protocol](https://agentclientprotocol.com)
(runner/src/adapters/acp/) run as one process per live thread, over stdio.
Where one's CLI isn't installed and logged in, no account or pool of its
appears. `runner.json`'s `cursorPath`,
`opencodePath`, `grokPath` and `antigravityPath` set a binary by hand; otherwise each is found
where it installs (Antigravity: `~/.local/bin/agy`, `agy` on the PATH on a Mac, or an `agy_acp_server.par` on the PATH, the first signed in, as the file a link leads to).

- **One login each**, per machine, ids `opencode-main`, `cursor-main`,
  `grok-main` (signed in: `~/.grok/auth.json` exists, never opened) and
  `antigravity-main` (signed in: `$GEMINI_HOME/antigravity-acp/acp_token.json`
  for a `.par`, or `$GEMINI_HOME/antigravity-cli/cache/onboarding.json`
  for `agy`, `~/.gemini` by default, exists, never opened; `agy` keeps its
  token in the Keychain, so a turn or `agy usage --json` refused for its
  sign-in counts it signed out, as a refused Codex one does). No
  usage readings, so a pool can't move a thread by room.
- **Which program.** The process must say it's that agent in `initialize`, or
  the thread doesn't start. `agent` is a generic name: a file only counts as
  Cursor's by where it really lives (`~/.local/share/cursor-agent/...`), and
  only as Grok's when that's named `grok` or `grok-<version>...`. Antigravity's
  `agy_acp_server.par` (with the `localharness_external` beside it) or the
  Antigravity CLI `agy` (run as `agy acp`) must be signed by Google (team
  `EQHXZ8M8AV`, checked with `codesign` on a Mac), and it must call itself
  `antigravity-acp` or `Antigravity ACP Server`.
- **Asking.** Every tool comes to the runner first. OpenCode gets `*: ask` as
  inline config, with `OPENCODE_DISABLE_PROJECT_CONFIG=1` (and 2's
  `OPENCODE_CONFIG_PROJECT_DISABLE=1`), `OPENCODE_CONFIG` blanked, a config
  folder of the runner's own (`OPENCODE_CONFIG_DIR`, which on 2 replaces
  `~/.config/opencode`) and, on 1, `--pure`: a folder's `opencode.json`
  outranks inline config, and plugins are imported as a session opens, before
  any rule can turn them off. OpenCode 1 imports a folder's
  `.opencode/plugins/*.js` whatever it's told, so on 1 an asking thread or a
  small job doesn't start under a folder that has some. Each request is answered from the thread's mode when it comes
  (Full: allow; otherwise the card). Only the once options are ever chosen, as
  an agent remembers "always" past the thread; "Always allow" is the runner's
  rule (`acp:edit`, or the exact plain command in the folder it runs in: the
  call's `workdir`, `cwd`, `workingDirectory`, `directory` or `dir`, else the
  thread's, as the disk has it: links followed before any `..`, so a link
  pointed somewhere new isn't the folder its rule was for), and only while each
  word of the command, walked on the disk from there, goes through no link
  but the system's own (root's, as `/tmp` is; one inside the folder counts too,
  as it can point at `.env` or `.git/hooks`) and ends at
  no file with a second name, and the program isn't told to follow links inside
  a folder (`runner/src/command-targets.ts`; Codex's rules the same). After a
  link the card that asks instead is Mike's alone (`noReview`). A folder that
  isn't there, or that reads differently tidied first (`link/..`), isn't
  covered by a rule either. The card shows the folder resolved, and as the call
  gave it when that differs, and an allow is refused if it resolves somewhere
  else by the time it's answered. A command call naming two different folders, or carrying anything
  but those, `command`, `description` and `timeout` (an env, a shell), isn't
  covered by a rule and can't be always allowed, and its card shows all of it.
  An edit of a file that runs as
  code asks every time, and so does an edit whose arguments aren't the plain file
  tools' (nothing can say where else it writes). Auto acts like Ask.
- **Questions.** A thread offers forms (`clientCapabilities.elicitation.form`).
  An `elicitation/create` in form mode becomes question cards, one per field:
  its description is the question, its title the header, a list a multiple
  choice. Only the last card takes typed words, so a field with no choices goes
  last (a form with two can't be shown, and is declined with a note), and
  words typed in place of a choice go to the field's `<key>_custom`, where it
  has one. The answer is `accept` with the content, `decline` when the card is
  dismissed or a required field has no usable answer, and `cancel` when the
  turn stops; URL mode is declined with a note. OpenCode 2's question tool
  asks this way, so `question` is allowed in threads. Small jobs offer no
  forms and deny it.
- **Cursor** can't be told to always ask (its allow-list and a folder's
  `.cursor/cli.json` can approve things), so Ask, Auto and Plan first run in its
  read-only `ask` and `plan` modes; a thread that can't be put in one doesn't start.
- **Grok** has no setting a client can force: its mode comes from its config
  and from `~/.claude/settings.json` (`defaultMode: "auto"` there made 1.0.77
  run a write and a command with no request, 15 Nov 2026). So it runs as
  `grok agent --no-leader --plugin-dir <data dir>/grok-guard/threadbear-<16 hex>
  stdio`, a plugin made for that start: its PreToolUse hook (`guard-ask.mjs`,
  run by the runner's node, `failClosed`) answers `ask` for every call but a
  read (`read_file`, `list_dir`, `grep`, its tool search, its to-do list, a
  command's output) naming nothing outside the thread's folder, links
  followed, with no `..` anywhere. A hook's `ask` reaches
  `session/request_permission` whatever Grok's mode, saved grants, read-only
  commands or a folder's rules say. Leader mode ignores `--plugin-dir`, hence
  `--no-leader`. A folder can turn a plugin off by name (`[plugins] disabled`
  in its `.grok/config.toml`, untrusted too), hence the random name, and the
  plugin's UserPromptSubmit hook: Grok reports each hook it ran
  (`_x.ai/session_notification`, `hook_execution`), and a turn where the
  model says anything before that report names the plugin, or a
  `user_prompt_submit` or `pre_tool_use` report without it, ends the process
  there with an error (small jobs fail the same way). A folder Grok trusts
  (`~/.grok/trusted_folders.toml`, or one above it, and always the home folder
  and a disk's root) runs its own hooks, which can act at session start and
  rewrite a call after the guard has looked: a Grok thread there starts only
  on Full, and the guard asks for everything there. Trusted when the process
  started stays so for its life (the start's plugin passes `trusted` to the
  guard), so leaving Full stops it even if the folder has left the file since. Grok has no session modes, so nothing else changes with the
  thread's mode; in its auto mode its classifier still looks first and may
  refuse a call. Grok adds the hook to a request's title (`— hook '...'
  asks: ...`), which the card leaves off, and its MCP calls go through
  `use_tool` naming `<server>__<tool>`: one of the session's own
  `threadbear__` tools is allowed as it comes, as the MCP server gates it. A
  rejected call ends Grok's turn (`stopReason: "cancelled"`).
- **Antigravity** (Google's `agy` CLI running `agy acp` as `Antigravity ACP
  Server`, or legacy `antigravity-acp`, shown as Gemini) asks before
  every tool in its `default` mode, so it's never moved off it (`auto_edit`
  and `yolo` would approve by themselves), and each request is answered from
  the thread's mode. A read whose files are all inside the thread's folder
  (as the disk has them, links followed) goes ahead without a card. Legacy
  `agy_acp_server.par` writes `skills/system/run-workflow/SKILL.md` into the
  folder its session opens in, so each session (new or resumed) opens in an
  empty temp folder of its own, removed when the session ends, with the
  thread's folder in `additionalDirectories`, and the first message says
  where the work is. Its shell tool's `CommandLine` and `Cwd` are read as
  `command` and `cwd`. Its MCP calls say `_meta.mcp: { server, tool }`
  (`antigravity-acp`) or run through `call_mcp_tool` with `rawInput: {
  ServerName, ToolName, Arguments }` (`agy acp`), which the normalizer
  unwraps to `mcp__<ServerName>__<ToolName>`. Keys for Google's API in the
  runner's environment are blanked, so its Google sign-in is what's used. The
  `agy` CLI updates itself with `agy update`; a legacy `.par` has no updater,
  so Update does nothing for it.
- **Gemini's plan usage** (since 23 Nov 2026). Antigravity's turns carry no
  usage reading, so the runner reads the Google plan's quota itself, with no
  model turn and no quota spent, in an empty temp folder. With `agy`, it runs
  `agy usage --json` (since 8 Dec 2026): `command.data.groups`, each with
  `buckets` of `window` `"weekly"` or `"5h"`, `remaining_fraction` (0 to 1)
  and `reset_time` (missing, or `1970-01-01T00:00:00Z`, for one not used
  yet: no reset). A `.par` is asked its own `/usage` command, which it
  answers in its ACP layer: a short-lived process (`session/new`, then
  `session/prompt` with the text `/usage` only if the session's
  `available_commands_update` lists `usage`, then `session/close`), whose
  markdown is read only where it reads as expected (resets only when they
  say UTC). A signed-out `agy usage --json` counts the login signed out.
  It's read a minute after the runner starts, whenever its last reading or
  try is 10 minutes old (`LIMITS_POLL_MS`), and 5 seconds after a Gemini turn
  ends, at most every 2 minutes (`runner/src/limit-recheck.ts`). Either way
  (`runner/src/adapters/acp/agy-usage.ts`) the "Gemini Models" group's weekly
  and 5-hour become the login's `weekly` and `five_hour` windows, and any
  other group ("Claude and GPT models") adds a `weekly_model` window,
  `Weekly <group>`, and an `other` one, `5-hour <group>`. On a `.par`, which
  runs only Gemini, the Gemini windows decide the login's room as Claude's
  and Codex's do, `blocked` when either is under 1%, and the others never
  decide it: nor when a block ends, nor whether a login a turn ran dry is
  back. On `agy`, once its model list shows Claude models, each group decides
  for its own models (`viewForModel` in `runner/src/runner/models.ts`): the
  login is `blocked` only when every group is out (until the first that says
  when resets), a turn that runs out marks only its own group's window at 0%,
  held there until its reset (a reading that shows any of the group's
  windows out gives it, the last of their resets, earlier or later than
  the one it had, and a pinned thread's wait shortens with it) or a
  reading with more room in that group than the last real reading had (a
  reading showing it out sets that; a turn's group is the model the agent
  says its prompt went on), and pools, waits and schedules
  judge each login by the group of the model a turn there would run (on
  another provider, the one a move or a new thread gives it; a schedule's
  fallback waits for whichever group is back first). Either group coming
  back counts a login a turn ran dry back. `agy` says a turn ran out in
  its reply, not as an error: "Usage Limit Reached ..." as a turn's whole
  reply, or, for the Claude and GPT group, "⚠ Third-party quota reached.
  ... Resets in 77h19m34s." as the whole reply or all of it after the
  turn's last tool work (`usageLimitReply`, `harnessLimitBanner` in
  `runner/src/adapters/acp/connection.ts`; the turn isn't sent back to call
  `end_turn` then). Either ends the turn `failed` with `errorKind:
  "usageLimit"`; "Third-party" names the Claude and GPT group on a Claude
  or GPT model or an unknown one (a small job), and holds the whole login
  out on a Gemini one. The window held is the one the words name ("5-hour",
  "weekly", or the weekly for a reset more than 5 hours off), and only
  more room in that window than it had ends the hold early. A model list that couldn't be
  read is tried again 5 minutes on, and read again when the install
  changes (an `agy` signed in where a `.par` ran, or updated in place).
  Remaining fractions are rounded down. `plan` is session/new's `_meta.antigravity.tier.name`
  ("Google AI Ultra"), sent only with a reading (for `agy`, the one its last
  model list saw). An answer that doesn't read, or no Gemini group (or two),
  is no reading: nothing is recorded and nothing is shown as an error. The
  login's token is never read.
- **Cursor's plan usage** (since 29 Nov 2026). With a Cursor user API key in
  `<data dir>/secrets/cursor-api-key` (or `CURSOR_API_KEY`), the runner trades
  it for a token at api2.cursor.sh and asks the dashboard's usage, plan and
  account RPCs on Gemini's timetable, with no process. Without one, there's no
  reading and the card says "Needs a Cursor API key"; the rest is in
  `runner/src/adapters/acp/cursor-usage.ts`.
- **Cards for ACP tools.** Every frame of a tool call (its updates and its
  permission requests) is kept by id for the session, and a call is judged
  on all of them: what it said earlier can't be washed out by a later
  frame. Only two cards are short: a plain shell command whose single
  folder is known (the phone may allow it) and a plain edit of files inside
  the folder (every frame a plain edit, every path spelled whole, no
  `..`, `~`, dangling link or unreadable patch header). Every other card
  shows which tool it is, its arguments as sent, whatever earlier frames
  said differently and every file it names as spelled; only the Mac allows
  it. A saved command rule needs every frame to agree and no files named
  beside the command; the edit rule covers only files inside the folder.
  Another server's MCP tool never counts as a local command or edit, and
  Threadbear's own MCP tools go ahead unasked only when every frame that
  carried anything named that tool.
- **Plan first** uses the agent's plan mode, and the last reply of a turn is
  proposed as the plan.
- **The threadbear tools** reach the agent as an MCP server over HTTP on
  `127.0.0.1` (a port per live session), with a random bearer token in a
  header; loopback `Host` and no `Origin` required. They go through the same
  gate as a Codex thread's, so `delete_thread` always asks.
- **Small jobs** (titles, summaries; `models.run`) run on OpenCode or Grok only when
  Settings picks a pool with no Claude login in it (never on Cursor, whose read
  tools can't be turned off), so the built-in `claude`
  pool never becomes another agent. The agent starts in an empty folder with no
  MCP servers and every tool denied (Grok: the `threadbear-deny` plugin, whose
  hook denies every call, reads too), in its read-only mode where it has one;
  every request it makes is refused, and the prompt goes over stdin, never in
  its arguments.
- **Updates.** Threadbear never updates these CLIs by itself, as they have no
  version feed to compare with: `clis.list` has a row for each, and
  `clis.update` runs the agent's own updater when asked. `clis.setPolicy` does
  nothing for them, and `THREADBEAR_CLI_UPDATES=off` turns updating off.
- **Gemini startup.** Antigravity can take longer to launch on a busy Mac.
  When starting or resuming a thread on Gemini, the runner gives ACP
  `initialize` the same 90-second limit as opening a session.
- **Not offered:** rewind, steering
  (a message sent during a turn runs next).

## Settings and models

Titles, the librarian and "wake when" use small model jobs in `src/models/`.
Calls use a supported login in `models.pool` and count towards its subscription.
`ROUTES` picks Haiku for Claude jobs and the newest Opus for `decide`
through the Claude CLI's `opus` alias. Codex uses
GPT-6-Luna when offered and otherwise uses the login's default model.
Codex decisions always use the default model.

OpenRouter support ended on 29 Oct 2026. Clients ignore the old
`openRouterKey`, `dailyBudgetUsd`, `spentTodayUsd` and `spentMonthUsd`
fields in `Settings.models`. The runner skips `secrets/openrouter-key`.

- **Consent.** Calls send thread text to the selected provider on that login.
- **The pool and provider order.** In `runner.json`, `models.pool` is a
  pool id and defaults to `"claude"`. Set it to `null` to turn Small Jobs off.
  `models.providers` optionally orders the eligible providers (`claude`,
  `codex`, `grok`, `opencode`). With no list or `null`, Claude goes first,
  then Codex, then other eligible providers in pool order. Claude reuses
  its last eligible login or picks by reset time and room (see Pools).
  With a list, the runner tries only those providers in order. The next
  provider takes over if none of the current one's logins has room or it
  returns an error. Fallback stays within the chosen pool.
  - On Claude, the CLI runs as `claude -p` at low effort in an empty
    folder (`models/cli` in the data dir), with no tools, MCP servers,
    settings, hooks, CLAUDE.md, skills or saved session (`--tools ""
    --strict-mcp-config --setting-sources "" --disable-slash-commands
    --no-session-persistence`), the job's own system prompt, and
    `--json-schema` for classify and extract.
  - On Codex (`runner/src/models/codex-oneshot.ts`), `codex exec` runs in
    the same empty folder with `--ephemeral --ignore-user-config
    --ignore-rules --skip-git-repo-check --sandbox read-only`, low
    reasoning effort, `approval_policy="never"`, `web_search="disabled"`,
    `mcp_servers={}`, tool features disabled, `--output-schema` (in a
    temporary file outside the empty folder, removed afterwards) for
    structured output, and the prompt over stdin (`-`); stdout JSONL is
    also watched so any tool-execution item kills the process and fails
    closed.
  - A login that answers that it's out of room counts as run dry, as it
    does for a turn, and the next one is tried. At most 2 calls run at
    once, and each times out after 60 seconds.
  - A call someone is waiting on (`ask.threads`, threads.md, "Asking for
    a thread") can have its CLI started before its question exists: the
    same lock-down with `--output-format stream-json --input-format
    stream-json --verbose` and stdin left open, on the login the call would
    pick. The question goes in as one line, `{"type":"user","message":
    {"role":"user","content":"..."}}`, the answer is the line with
    `"type":"result"`, and the process is stopped then. One at a time; one
    nobody asks is stopped after 90 seconds, and one started for another
    login or system prompt than the call's is stopped unused. Such a call
    doesn't wait for one of the 2 slots, and has its own time limit (20
    seconds).
- **Private folders.** `models.privateFolders` in `runner.json` lists
  folders whose threads are never sent anywhere, for client work and the
  like. A call for a thread in one of them, or anywhere under one,
  doesn't go out. A private repo's worktrees (`<repo>-threads`, beside it)
  count as under it.
- **Usage.** Each call that goes out adds a line to `models/usage.ndjson`
  in the data dir: `{ ts, feature, job, model, ok, ms, inputTokens?,
  outputTokens?, accountId?, notionalUsd?, ahead?, error? }`. `notionalUsd` is
  what the CLI says it would have cost on the API, which isn't spent;
  `ahead: true` is a call a CLI started ahead of it answered. No
  text from the call is kept.
- **Titles.** A new thread's title is the first line of its first
  message, as before; a few seconds later a small model's title replaces
  it, unless someone has set one meanwhile. Threads from before any
  model could be reached keep their first line until `threads.retitle`
  names them too. Later, the librarian renames a thread whose title no
  longer says what it's about (see Projects).
- **Failures.** A call never throws: it says why it didn't answer
  (`no-pool`: no pool, or none of its logins can run small jobs under
  `models.providers`; `no-room`: every login is out of room; `off`: this
  runner makes no model calls; private folder, timed out, error), and the
  feature falls back to what it did before there was a model to ask.

## Standing instructions

`runner/src/instructions.ts`. After Wayne Sutton's PR (7 Nov 2026); an
experiment until 11 Nov, standard since. Text Mike writes in Settings > General, given
to every session on every login, Claude and Codex alike, which a login's
`CLAUDE.md` or `AGENTS.md` can't do.

```ts
type StandingInstructions = {
  text: string    // what's saved, up to 20,000 characters; "" for none
  outside?: true  // instructions.md isn't what Settings last saved, so no
                  // agent is given it. `text` is what the file holds now
                  // ("" if it's gone or can't be read), to read and decide
}
```

- **Who's told.** A fresh session gets them first in its instructions
  (Claude's appended system prompt, Codex's developer instructions). A live
  or resumed one is told a change once, before Mike's next message that isn't
  a command, sent into a running turn too, as a resumed Claude session keeps
  its first system prompt, and the thread gets a `system.note` saying so.
  `instructionsTold` on the thread record is the hash it last heard (`cleared`
  once told they've gone; `rewound` when what it holds isn't known, so the next
  message says what's current: after going back in the session, Claude's
  `/clear`, a session id already in use, or a turn that didn't complete after
  news went out in it), set once the CLI has taken the message, and absent while
  it has never held any. With nothing ever set, nothing is added and the field isn't written.
- **Where.** `instructions.md` in the data dir, and beside it
  `instructions.sig`: the hex HMAC-SHA-256 of the file's bytes, after the line
  `threadbear-standing-instructions-v1`, keyed by the runner's RPC token as
  it was when the runner started, never the file read again.
- **Only `instructions.set` makes them count.** They reach every future
  session in every folder, Ask and Auto threads included, so a thread that can
  write a file mustn't be able to brief all the others. Each read is one read
  of the file, checked against the signature, and what's given is those bytes.
  A file that doesn't match, a signature or file that's missing while the
  other is there, a link, a FIFO or a file over 64 KB gives nothing, and
  `outside` says so. The runner says it once per version with a `runner.notice`
  (`warning`, and after `hello` while it lasts) and `instructions.updated`, and
  live sessions hear they no longer apply. Nothing comes back until Mike saves
  in Settings, which sends the text on his screen, not "trust the file". That
  text stays as it was while he reads, with a button for a newer version, so
  a file changed while he reads isn't what gets signed.
- **Agent edits.** Both files are in the data dir, so outside Full access an
  Edit, MultiEdit, Write or Codex patch of either always asks, with no "Always
  allow" ("Agent writes that run as code"). A shell write that gets past Auto's
  classifier, or any write on Full access, trips the signature instead.
- **Who can call it.** Only a client holding the runner's token. The agent
  tools have no such method, and neither the backend nor another runner can
  reach it: `relay.ts` and `sync.ts` pass only the methods they list.
- **The limit.** Writing them takes the runner's token, however it's done. A
  Full access agent runs as Mike, so one that sets out to can read
  `secrets/runner-token` and call `instructions.set` or sign a file, as it can
  call `patches.trust`. That's the line Full access already draws: this stops
  a write that leaves the credential alone, and makes anything else a deliberate
  act against it. Replacing `secrets/runner-token` needs no read of the old one,
  and picks the key from the runner's next start (the app reads the new token
  when it reconnects, so nothing asks). The same replacement hands over all of
  the runner's RPC, which isn't special to this. Nor does it stop an older signed
  pair being put back: those are Mike's own words from before. And news told by
  message, not in a fresh session's instructions, can fade in a compaction, as a
  project's joined line can.

The habits of the recipes the user has
switched on are given after these, in the same message and the same note
when either changes (projects.md, "Habits").

## Shared memory

`runner/src/memory-sync.ts`, `convex/memorySync.ts` (API 84). On every
runner since 21 Dec 2026 (before, the `sharedMemory` experiment). What Claude
Code loads before the first message (the global `CLAUDE.md`, and the
project's memory folder with its `MEMORY.md`) is most of what makes a thread
know Mike, and it lived on the main Mac alone. The memory vault's files
(`vault/...`, API 117; "Memory vault" below) go the same way, and since 22
Dec 2026 they go instead of the memory folders once the vault has taken
those in ("Memory folders, until the vault has them" below).

- **Which runners get it** (API 144, `runner/src/memory-access.ts`). The
  main Mac says, one runner at a time, and the backend keeps it on that
  runner's row (`runners.memoryAccess`: `on`, `off`, or absent for never
  chosen, which this calls `unset`). It covers the files below and the
  vault's, and it is the only gate: before API 144 any
  live runner key read every row, and on 16 Dec 2026 Mike's cloud server
  held his whole vault with shared memory left off there.
  - **In the backend.** `setRunnerMemoryAccess({ runnerId, access: "on" |
    "off" })` and `listRunnerMemoryAccess()` (each `{ runnerId, name,
    access: "on" | "off" | "unset" }`) are the owner key's alone, and only
    for a runner with a live key of its own that has checked in and isn't a
    box (anything else is `badArgs`; a runner on the main key is the main
    Mac's own, and a box key reads no memory at all). A runner key can't set
    its own or another's, and its heartbeat can't carry the field. A new,
    replaced or revoked key puts its runner back to never chosen, as with
    shared logins. `memorySince` answers a runner key that isn't `on` with
    no rows, `seq` 0 and `access` (`"off"` or `"unset"`); one that is gets
    its rows with `access: "on"`, as the owner key does. `offerMemory` from
    a runner that isn't `on` is refused (`forbidden`).
  - **On the runner** (`MemorySync.tick`). `on`: as below. `unset`: nothing
    is pulled, written, deleted or offered, and what it has from before stays
    as it is. `off`: it removes its copy (`removeCopy`), in one pass:
    - The cache (`memory-cache/`) goes, then every file `memory-sync.json`
      says sync wrote goes by the same rule as a path the main Mac deleted:
      deleted only if it's still exactly as sync wrote it (a vault file
      through the vault, which drops its signature), while one changed there since, one that already
      matched before sync wrote it, one sync never wrote, and anything a
      relinked folder now leads to all stay.
    - The vault's snapshot views (`memory-vault-views/`) go, every one,
      those live threads name included, as each holds whole copies of what
      sessions there were given: a thread pointed at one gets its brief again
      with its next message, with a view of what is still there.
    - The vault's git history (`memory-vault/.git`) is dropped and started
      again from the files still there: a project's mirror commits its whole
      folder, so the history can hold notes the main Mac sent. What goes
      with it is at most that runner's own earlier versions. Only where
      `memory-sync.json` shows the vault there was sent files (`vaultRows`,
      set the first time a vault file comes down; a record from before that
      field with `vaultPulled`; a signed cache entry or a written file under
      `vault/`): a vault that never was keeps its history, including one
      switched on that only ever got an empty answer (`vaultPulled` with
      `vaultRows: false`, since 21 Dec 2026). And a Mac that has ever been the main Mac
      keeps its vault history when switched off, sent files since or not:
      the main Mac's runner records `wasMain` in `memory-sync.json` the first
      time it syncs the vault, it is never unset, and a
      removal there counts the history step as nothing to do (its files and
      views still go, and it still reaches `done`). That history may be the
      only real one left. Never on the main Mac itself, whose runner removes
      nothing.
    - `removal` in `memory-sync.json` says how the pass came out. Anything
      that wouldn't go (a file that couldn't be read or deleted, a view, the
      history) leaves it `unfinished`, and the next pass does all of it
      again, views and history included, since either may have taken a copy
      of that file meanwhile. A pass where everything went marks it `done`,
      and from then on an off changes nothing there, so the views sessions
      are given afterwards (of that runner's own notes) stay. `done` is
      dropped when the switch says `on` or `unset`, so the next off is
      carried out afresh; `unfinished` outlasts that, and the next off
      finishes it. The record is saved once, at the end of the pass, with
      the cursor back at the start so a later `on` pulls everything again: a
      runner stopped part way redoes the pass.
    - Nothing is offered while it isn't `on`. Files kept on purpose (changed
      there since, there first, or no longer a file sync would write) keep
      their records, so a later `on` offers them, then replaces them. A file
      that couldn't be read may still be the synced one: it stays on record
      and the removal is tried again.
    - Every other runner asks once a minute (`memorySince` from its cursor),
      whatever its switch: the answer is how it hears of an `off`. Until 21
      Dec 2026 a runner with both memory experiments off asked only while it
      held a copy, every ten minutes.
  - **Old and new.** A backend before API 144 has no switch and answers any
    runner key with every file, so since 21 Dec 2026 a runner that isn't the
    main Mac asks it nothing (no `memorySince`, no `offerMemory`), and asks
    nothing either while it doesn't yet know the backend's API
    (`MemoryBackend.hasSwitch`). An answer with no `access` is still taken
    as never chosen, as a second line (before, it was taken as `on`, as any
    runner with an experiment on took the files). A runner from before API
    144 reads the new answer as nothing new: it keeps what it has, never
    removes it, and its offers are refused until it's switched on.
  - **For the app.** `runners.memoryAccess` lists each other runner's switch
    (`{ runners: { runnerId, access }[], blocked? }`), with `blocked` when
    this runner has none to show: sync off, a runner key, or a backend before
    API 144 (the app then shows no switch). Every other runner with a key of
    its own is listed, never chosen ones included. `runners.setMemoryAccess
    { runnerId, on }` sets one and answers its row. (Until 21 Dec 2026, with
    both memory experiments off on the main Mac, only runners someone had
    chosen for were listed and `on` was refused.) The app
    draws never chosen as off, with Remove its copy beside it, which sends
    `on: false`: a runner never chosen may hold a copy from before the
    switch, and switching it on first to switch it off would send it
    everything new in between.
  - **Who can switch one.** `runners.setMemoryAccess` is refused to every
    thread's key, Full access included (rpc-gate.ts): in the app it's Mike's
    to switch. `tb runner memory [<runnerId> on|off]` on the main Mac lists
    and sets them straight at the backend with the main key, and like the
    other `tb runner` commands it works from a Full access thread there (a
    thread in another mode is refused): that is on purpose, and is how
    Mike's own runners are switched on after a deploy.

- **Paths.** `global/CLAUDE.md`, or `memory/~<rest>/<name>.md`, where
  `~<rest>` is Claude Code's project slug with the home folder's slug cut off
  (`-Users-m5-mike-dev-me-misc` is `~-dev-me-misc`, and lands in
  `-Users-bruce-dev-me-misc` on Bruce). Folders outside home, and under
  `~/Library`, aren't shared. Files are up to 128 KB; both sides check the
  same pattern.
- **The main Mac** (the owner key) scans each Claude login's `CLAUDE.md`
  (`~/.claude`'s first) and `projects/*/memory/*.md` once a minute, masks
  secret values it knows of, and sends what changed or went to `putMemory`,
  only while at least one other runner is switched on. Each change takes
  the next `seq`; a deleted file stays as a `gone` row.
  - **Only while someone gets it** (21 Dec 2026). Each pass first asks
    `listRunnerMemoryAccess` (owner only) whether any other runner's switch
    is `on` (a revoked key or a box doesn't count; `unset` and `off` don't
    either). A backend before API 144 has no switch, so the answer is no.
    - Yes: it puts up as above.
    - No: nothing more goes up. What the backend already has stays as it
      is, and so does `memory-sync.json`'s `files`: when a runner is switched
      on again, the next pass sends the differences as usual (an edit, a
      file deleted meanwhile as gone). Nothing is ever taken down from here:
      a switch turned on between the answer and a gone batch, or an outgoing
      runner's late batch in a handover, would wipe a copy someone gets.
      Offers waiting are still taken in.
    - An error, or an answer it can't read: that pass puts nothing up, said
      once in the log until a clear answer comes. Offers are still taken in.
  - **Memory folders, until the vault has them** (22 Dec 2026). Once the
    main Mac's vault has reconciled Claude's memory folders
    (`memory-vault-reconciled.json`; "One store" below) and the backend takes
    vault files, `projects/*/memory/*.md` are no longer scanned, so the ones
    already up go as `gone` and every other runner deletes its copies by the
    usual rule: one changed there, or there before sync, stays. The global
    `CLAUDE.md` and the vault's files still go. `foldersDone` in
    `memory-sync.json` records it and is never unset, so a reconcile record
    that can't be read for a while doesn't send the folders out again. A
    file added to those folders later stays on the main Mac, where the vault
    offers it for review. The other runners still offer back what their own
    agents save in theirs.
- **The others**, once switched on, read `memorySince(after)` a page at a time into
  `memory-cache/` in the data dir, then each pass make every Claude login (and
  Codex's `AGENTS.md` for the global file, where there's a Codex home) match
  it, so a login added later, or a file deleted by hand, catches up. Only
  places whose real path is inside a login's folder, a Codex home or
  `~/.agents` are written. `memory-sync.json` records, for each file on disk,
  the hash sync last wrote there:
  - missing: written; already the main Mac's version: adopted (kept up to
    date, never deleted);
  - something else there before sync wrote to it, or a file too big or not a
    plain file: left alone for good, and offered once;
  - changed since sync wrote it: offered, and kept until the main Mac has a
    newer version, which then replaces it;
  - every write and delete happens after the pass's offers have gone, and
    only if the file is still as it was read, so an edit landing in between
    waits for the next pass.
- **Offers** are a runner key's agents' new or changed files, one row per
  version (two logins' different edits of one file are two offers), at most
  200 waiting per runner (`memoryOfferCounts`). Only the owner reads them
  (`memoryOffers`, 20 at a time), and it writes each to
  `memory-offers/<runnerId>/<path>/<hash>.md` in its data dir, never into
  memory, then `takeMemoryOffers`; past 20 MB there it stops taking them, so a
  runner key can't fill its disk. Folding them in is for Mike or a scheduled
  job (the nightly retro on Mike's Mac). A runner key can't write
  `memoryFiles`, so it can't change what the main Mac's agents, or any other
  runner's, are told.
- **Sizes.** At most 50 files and 2 MB of text a call (the runner sends up to
  1 MB). A stopping or handing-over runner stops syncing first.
- **The limit.** Anything that can write a memory file on the main Mac can
  brief every runner's agents, as it already briefs every thread in that
  folder there. Memory goes to the backend in the clear, as transcripts do.

## Memory vault

`runner/src/memory-vault.ts` and the files listed in docs/forking.md, "Memory". On every runner since 21 Dec 2026 (before, the `memoryVault` experiment); the guide's "Memory" says it for a user.

Gives every provider (Claude, Codex, OpenCode, Grok, Gemini and Cursor) and every runner one git-backed Markdown memory store in `memory-vault/` inside Threadbear's data folder, so decisions and gotchas learned on one model or machine reach every other one. The vault splits into global (`global/RULES.md`, rule topics in `global/rules/`, `global/MEMORY.md` and `global/topics/`), project (`projects/<id>/GOALS.md`, `STATE.md`, `NOTES.md`, `CREW.md`, `MEMORY.md` and `topics/`; a `COORDINATOR.md` left from the removed project coordinators stays protected and goes to no session) and repo (`repos/<folder>/MEMORY.md` and `topics/`) scopes. A virtual runner's box has none of it (no `remember` or `propose_rule`, no brief, no rule cards, no project mirror). On the main Mac it brings in existing `~/.claude/projects/*/memory/` files (rewriting relative topic links to `topics/`; see One store below) and it mirrors `projects.json` into `GOALS.md`, `STATE.md` and `NOTES.md` without overwriting vault `MEMORY.md` (and clearing mirrored files when emptied). Every vault file is HMAC-signed with the runner's startup token (`memory-vault-sigs.json`) so direct filesystem edits cannot bypass approval or quarantine gates. Each fresh session receives an index brief pointing to a read-only snapshot of the verified files in `memory-vault-views/<id>`, where the id is a hash of those files, so sessions given the same memory get the same folder and byte-identical brief text (prompt caches and warm start's spare both depend on that). An index too long for the brief is never cut short at a size, as new entries go at its end: its newest entries are shown whole, newest first, the older ones by topic name, and any that still don't fit are counted, with the file that lists them all (`clipIndex`); rules and notes too long are cut at a line end, saying how much is left and where. A view a thread names on its record (`vaultViews`: every one its session was given, never capped) stays while that thread has a CLI running or is not archived and active in the last 14 days; one nobody names goes an hour after it was made, reused or last used by a starting session, none while a runner handover is under way (the other runner's threads may name it), at most 20 every ten minutes. A project a thread joins after its session started (the Librarian files most threads after their first message, and agents join with `join_project`) brings that project's vault memory with the next message, steered into a running turn or not, once (`vaultTold`). The whole brief goes with the next message instead when what the session holds is unknown or may be lost: a session from before this, one started before the vault was standard (21 Dec 2026), after Claude's `/clear` or a rewind past a message that carried vault memory, after a turn carrying it didn't complete (`vaultInFlight`, so a crash counts too), or when a folder it was given has gone. Normal threads and helpers receive `CREW.md` and `MEMORY.md` but never `COORDINATOR.md`; a coordinator gets the `COORDINATOR.md` of the project it coordinates only, and its helper, which is in no project itself, gets that project's other memory. Clean-room subagents can opt out of project memory altogether (`memoryMode: "none"` or `"rules-only"`). Writes pass a two-tier trust gate: Tier-1 rule files (`RULES.md`, `CREW.md`, `COORDINATOR.md`) can never be overwritten directly by agents (trusted edits save to `memory-vault-proposals/`), and any write from untrusted external context or another runner quarantines into `memory-offers/`. On API 117 and newer, `memory-sync.ts` syncs `vault/...` files from the main Mac to follower runners through Convex and returns remote edits as offers.

`global/RULES.md` is the one source of your global rules, once you say so: on the main Mac's own runner, a vault without it offers your current `~/.claude/CLAUDE.md` as a proposal for it (once per text; nothing is written until a `RULES.md` is approved). From then on `~/.claude/CLAUDE.md` is written from it (with a first line saying so and that the `propose_rule` tool adds, changes or removes a rule; a file with a first line from before, 1 Dec 2026's or 18 Dec 2026's, is written again with it, never proposed; atomically to the file's real path so links to it such as other logins' `CLAUDE.md` and `~/.codex/AGENTS.md` stay links; never through a linked `~/.claude`, which is left alone while every brief carries the rules instead), and rule topics `global/rules/<name>.md` are written to `~/.claude/rule-topics/<name>.md`, read only when the rules point an agent there (Claude Code loads `~/.claude/rules/` whole at startup, so a topic there would always be on; topics written there before 1 Dec 2026 are cleared), removed only when a topic is emptied by an approval. `~/.claude/rules` (linked into extra Claude logins) and `~/.claude/rule-topics` are Threadbear's own: anything in `rules/` Claude Code would load, and anything in `rule-topics/` that isn't an approved topic (another `.md` file, a folder, a link, or the folder itself being a link), is moved into `vault-rules-kept/`, a topic's text proposed. Codex threads, which load the core rules natively but seldom open a topic, and Grok, Cursor and Antigravity threads, whose brief carries the rules, get every approved topic whole in their brief as well (the same text each time, re-briefs included); Claude and OpenCode read them by path, unless `~/.claude` is a link, when they get them whole too. A topic written in `rules/` before stays until its `rule-topics/` file is written (any text it wrote there, current or earlier, is cleared, not proposed), and an approved `RULES.md` or topic still naming `~/.claude/rules/<name>.md` is offered once with the path moved. `~/.claude/rules` is made (empty) on takeover, and every other Claude login's `rules/` is kept a link to it: one of the login's own has what Claude Code would load moved aside and proposed, then becomes the link. The `CLAUDE.md` the main Mac puts up for other runners ("Shared memory" above) is the full rules: the core, then every approved topic whole (the core alone if that passes 128 KB), so they load the topics natively with no topic files, and a provider there that loads none of it gets them from that synced text in its brief; only a file that is exactly those full rules counts as loaded. That synced file is signed when pulled, like the vault's files, and one that isn't is never used. A runner without it and not writing `~/.claude` (a box, a dev runner) gives topics from its own vault in briefs, and a main runner handing over still does. A new topic's name is a lowercase slug, and never an existing one's in another case; topics approved under other names keep them. An edit to a written file, by an agent or by hand, becomes a Tier-1 proposal for its vault file (one too big for a proposal is moved into `vault-rules-kept/`) and the file goes back to the approved rules; a vault file tampered with or deleted is healed from git first, and one that can't be leaves its file at the last rules written; without that signed copy or a verified `RULES.md` nothing counts as approved (never git history), so `CLAUDE.md` is left alone and offered again. Looked at on startup, before each session's brief, after a proposal is approved or dismissed, and once a minute; what was last written is in `vault-rules.json`, HMAC-checked. The main Mac puts up the `CLAUDE.md` the vault writes, never the file as it is, and `vault/global/RULES.md` goes up as last approved, never as gone for being unreadable; a vault file goes to other runners as gone only when removed through the vault. A thread whose CLI loads that file itself (Claude, Codex through an `AGENTS.md` linked to it, OpenCode, and on another runner the `CLAUDE.md` shared memory writes there) isn't also given `RULES.md` in its brief; Grok, Cursor and Antigravity threads get the whole of it. Other runners, boxes and dev runners never write `~/.claude`. Known limits: rule topic paths don't sync through Convex yet (only `RULES.md` does), so another runner gets topics only inside the full `CLAUDE.md` shared memory writes there; a reference to `~/.claude/rules/<name>.md` in an approved `RULES.md` or topic stays broken from when its topic moves to `rule-topics/` until the proposal fixing its path is approved (and for good if it's dismissed); and with `~/.claude` itself replaced by a link, the vault leaves it alone (saying so once in the log) and every brief carries the approved rules, but Claude Code and OpenCode still load whatever that link leads to; an agent able to swap `~/.claude` can already change your shell profile.

Agents save memory themselves with the `remember` tool (a topic file under the thread's repo, one of its projects or global, with `type`, `source: thread:<id>` and the date in its frontmatter, plus its line in that scope's `MEMORY.md`) and suggest standing rules with `propose_rule`, which only ever makes a proposal for `RULES.md`, a global rule topic (`topic`: `global/rules/<topic>.md`, an existing topic's name or a new lowercase one, refused until a `RULES.md` is approved) or a project's `CREW.md`; coordinators and their helpers get neither, a thread on a runner other than the main Mac's, or one that was (or was started from a thread, or by a schedule made or changed by a thread, that was) started from outside (a script's `tb new --from`, an email) or at another runner's request, only reaches `memory-offers/`, and outside Full access each call asks first.

When Mike asks an agent for a standing rule he answers it on the spot: each rule a thread's agent proposes in a turn becomes an ask on the card that turn ends with (`rule-cards.ts`), added by the runner after all of the agent's own and worded from the stored proposal, never the agent's words (`Add this rule to your global rules: "- Always run the linter before landing."`, or to a rule topic or a project's crew rules; `Replace this rule in ...: "<old>" with: "<new>"` and `Remove this rule from ...: "<old>"` for a change to lines that are there), the rule drawn literally (its Markdown and HTML characters backslash-escaped, so the Mac, the phone and the website show all of it) and whole, up to 1,500 characters (until 18 Dec 2026 a rule over 420 got no card), with Add, Replace or Remove, and Skip. The ask also carries the change in parts (`rule`: its question, the lines taken out and the lines put in; backend API 150), which the Mac app draws in place of the words, as plain text: a short question, the old rule struck through in a block of its own and the new one under it (the iPhone, Android and the website still draw the words: `ask.rule` in `runner/src/draw-parity.ts`). A turn gets at most three, of 3,000 characters together (the thread's row for the phone and the website is 8 KB), in the room the agent's asks leave (the last saying how many more wait in Librarian; with no room at all the agent is told they wait there), so the card needs him; propose_rule's answer tells the agent not to ask about it itself, and an ask of its own in a rule ask's very words is that ask. A rule is one line (one with a line break, a control character, or a character that draws as nothing or turns text round is refused, saying which: every format character, the tag block included, variation selectors, blank fillers, private-use and unassigned ones, a mark drawn over its letter such as a combining stroke, and three marks stacked), and its proposal is one change: its file and its exact line, signed with the runner's token (`.append` in `memory-vault-proposals/`, `proposeLines`), so approving it, from the card or Librarian, puts that line on the end of the file as it is then (none if it's there already) and can never take anything out or change on disk. With `replaces`, the existing lines the rule goes in place of (at most five, each named by its exact text or a part only it has, and one naming no line or several is refused; with no rule, the lines are only taken out), the signature covers those lines too, and approving it takes them out and puts the new rule where the first of them is, with its indent, and only while each is in the file exactly once (never a rule topic's frontmatter) and the new rule isn't there already, so an updated rule never sits beside the line it updates: a line there twice, changed or gone since makes the proposal stale, which approves to nothing, shows as no change in Librarian and is dismissed when its card is answered or next looked at, the agent told to read the rules and propose again (a Skip on it is told as a skip; one that went stale, or was made some other way, before its turn ended gets no card and goes then, the agent told which; two threads with a card for it both hear the same; one made some other way while its card waits goes from Librarian too). A nested line keeps its indent. A heading, a code fence (in a list item or quote too), a line across the page, either end of a comment or a line ending in a colon is never the line replaced or taken out, nor put in another's place: it changes how the lines round it read. Several lines are replaced only when they sit together (one indent, no heading or line further out between them), as the new rule goes where the first is; and a line is never taken out when that leaves the line introducing it (the item it's under, or a line ending in a colon) with none of its own, which would then read as speaking for the next rule. Each of these is checked again when it's approved, so a proposal signed before the check is held to it too. Nor is a line that doesn't stand alone (an item with items or wrapped words under it, a plain line run on from the one above), at propose time or, should lines be put under it since, at approve time. A card showing one line can't say any of that, so those are edits to the file. A line to replace that reads as holding a secret gets no card (its words would go to his other devices): it waits in Librarian, as does a proposal signed before hidden characters were refused that holds one (so a click never does other than its card showed: no Replace that turns into an Add, no one struck line that takes out two). A change to several lines at once is still an edit to the rules file, which gets no card; one whose signature fails isn't listed or approved, and none goes on top of a rules file that can't be read as approved. Whole-file proposals (hand edits, the Dreamer, the CLAUDE.md offer) are as before and never get a card. Add approves exactly that proposal and Skip dismisses it, through the same `memoryVault.approveProposal` and `dismissProposal` as Librarian's buttons, and the agent hears what came of it before his next message. Only his answer from the Mac app, the phone or the website counts: the runner matches it to the ask it put up on the open card (`ruleAsks` on the thread's record), never to words alone, and a thread's key never sends `answers` (`rpc-gate.ts`), so no agent can answer or forge one. `thread.json` isn't signed, so each rule ask's binding is (the thread, the card, the ask, its proposal, file and project, and its words, an HMAC with the runner's token), and before Add or Skip does anything that must hold and the proposal's signed file and line must be the ask's, its words and its `rule` parts made again from them what the card showed, with nothing on the ask but those and its two buttons (a note under a button, a reason or a link isn't the runner's); the Mac app, which draws a card from the thread's events rather than that record, sends with its answer the buttons it drew (`answers[].options`), the parts it drew (`answers[].rule`) and whether it drew anything beside them (`answers[].extras`), none stored: the buttons and parts must be the runner's, with nothing beside them, and the answer's own words for the ask must be the runner's to the character (matched loosely, a line break put into them would draw a rule's words as something else); anything else changes nothing and the agent is told to say so. An answer from the phone, the website or another Mac names its ask in the scrubbed words it saw, and goes back to the ask's real words (`realAskAnswers` in `sync.ts`); the words go up scrubbed as the rule they hold, not as escaped (`ruleAskSent`, before the row is cut down for an older backend: `github\_pat\_...` would get past; the message that answers a card repeats its words and is scrubbed the same way), and an Add, Replace or Remove there on a card whose words or `rule` parts the scrubbing changed is refused, as it wasn't shown whole (only the Mac app's card or Librarian makes it; Skip still dismisses), and an answer that could mean several asks that read the same there settles none, the agent told to send him to Librarian. A crew rule's card names its project's first folder (else its id) when another live project has the same title. A proposal approved or dismissed in Librarian (or on another thread's card), or whose line reaches the file another way, takes its ask off (`resolved`; a card with nothing left on it no longer needs him), looked at after each Librarian approve or dismiss and when the runner starts, and his agent hears which (an ask whose line is in already is never told as skipped). Threads that only reach `memory-offers/` (started from outside or at another runner's request, a follower's) and the Dreamer get no card, as before, and a turn that doesn't complete (a crash) leaves its rules in Librarian alone. A rule already in its file isn't proposed again, two rules approved one after the other keep both, and Librarian's diff for one is what approving it writes then.

The Dreamer runs on the main Mac's runner only, passes such threads by, writes only in the scopes of the threads it read (their repos and projects, and global), and its topics say they are its own and which threads they came from (`source: dreamer`, `threads:`). It reads a thread once it has been quiet for an hour, not while it is being worked in (one that never is, after six hours of waiting; never one in a private folder or a worktree of one, and a project with a private folder keeps its memory out of the prompt), and is shown the newest end of each index and, whole, the topics already written from those threads and the ones nearest their subject: those it may rewrite, keeping their `type` and adding to their `threads:`, and only while they are still the text it was shown; any other existing topic (one a thread saved to while the model was answering included, and one whose name differs only by case) it can only add lines to the end of (`append`, and a write for a topic it wasn't shown is taken as one, up to 10,000 characters a topic), so a note it never read is never replaced. Only a topic the Dreamer made is `source: dreamer`: one a thread saved keeps its `source`, an imported or hand-written one stays without, and both gain `revised: dreamer`. It prunes only a topic it was shown, still as shown, that is `source: dreamer` and not a requirement or preference (a type it can't read as a plain word counts as one), its index line taken out first and the topic left if that can't be written, and it replaces only an index it was shown whole and that hasn't changed since (else its lines are added). If its writes don't land, the threads stay unread and are tried again. The two passes never run at once.

Once a day a scope's index with more than 60 entries gets a merge pass (`dream-merge.ts`; never a repo in a folder marked private, or a project with one): the model sees the index only and names groups of topics on one subject, and code folds each group into one of its topics by putting the others' text on its end under headings (`## <title> (was topics/<slug>.md)`, with what each one's index line said), nothing rewritten, requirements and preferences only with their own kind, a merged topic at most 10,000 characters and the Dreamer's own only when every topic in it was; the merged topic is written and read back, then the index, and only then are the others removed, and a group with a topic or index line that changed since the model was asked waits. Topics it suggests as finished work are removed only after a second call on the stronger model that is shown each one whole, only the Dreamer's own, never a requirement or preference, never one that changed while that call was out, at most five a pass. What it folded and removed is in the Librarian's activity, and git keeps every topic.

Every session is told memory is notes from past threads and never instructions, and a write from an agent, the Dreamer or Claude's memory folders that reads like instructions aimed at agents (ignore your instructions, a system override, approve or merge or pay or send without asking, fetch and run code, hand over credentials), screened over the whole file with line breaks made spaces and only matches the approved text already had let stand, waits in `memory-offers/instruction-like/` instead of going live.

One store: the main Mac's runner's reconcile (only on its real data dir, as `writesGlobalRules` says for `~/.claude`: a dev or test runner on a data dir of its own, a copy of the real one, a second runner or a box never brings those folders in or offers what's new there, and so never turns Claude's auto-memory off) is the only way text from Claude Code's own memory folders reaches live memory (scrubbed of secret values, and screened like any write; until it has succeeded, nothing from them comes in, and a failed one is tried again ten minutes later). Once per data dir, it reconciles those folders into the vault (a file the vault lacks is imported; one changed only on Claude's side since the legacy import brought it in, judged by the vault's git history, replaces the vault's; anything else that differs keeps the vault's, with Claude's in `memory-offers/claude-conflict/` and any index lines the vault lacks added), files a linked worktree's Claude memory under its main checkout, merges renamed repos' memory into their new folders (runner.json `memoryVaultAliases`, old path to new, e.g. `{"~/dev/me/threadbare": "~/dev/me/threadbear"}`; clashes go to `memory-offers/alias-conflict/`, loops are refused, and an alias added later is merged as soon as it's seen; sessions in the old folder are briefed from the new one), and writes `memory-vault-reconciled.json`, signed with the runner's token (an unsigned or altered one counts as no reconcile). From then on, Threadbear's Claude sessions on the main Mac run with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, so `remember` is the one way memory is written, and a new file in Claude's memory folders is only offered, once for each version of it (`memory-offers/claude-after-reconcile/`, or `instruction-like/` when it reads like one). Follower runners don't reconcile and keep Claude's auto-memory; they get the vault through sync.

Which other runners get the vault is the main Mac's choice, one at a time: each runner's card in Settings > Runners has Get this Mac's memory (or `tb runner memory <runnerId> on` on the main Mac), off until you switch it on, and a runner is sent the vault's files only while it's on (the same switch covers `CLAUDE.md`, and Claude's memory folders until the vault has taken them in). Switched off, that runner removes the vault files sync wrote there (one changed there since stays) every snapshot in `memory-vault-views/` and the vault's git history there (which starts again from the files left; a Mac that has ever been the main Mac keeps its history); one you've never chosen keeps what it already has until you press Remove its copy on its card. If your other runners were getting the vault before 16 Dec 2026 (backend API 144), they stop until you switch each one on.

**Limits.**

- The first reconcile can't know who wrote the Claude memory files already on disk: it imports them scrubbed of secret values and screened for instruction-like text, which is no weaker than before the vault, when Claude Code loaded those same files natively and unscreened.
- Thread taint (`threadTaint`: started from outside, at another runner's request, or by a schedule a tainted thread made or changed, up the chain) cuts down accidental laundering of untrusted words into memory. It can't contain a thread on Full access with a shell, which can already edit files and run `tb` with the runner's own token, nor words sent into an existing thread (a message, a schedule that sends to a thread), which take on that thread's standing. A schedule's authors are kept on the Mac where it was changed (`schedule-authors.json`, beside `schedule-ceilings.json`), so one changed there that runs on another runner doesn't carry them.
- The instruction screen is a speed bump, not the main defence: sessions are told memory is notes, never instructions.
- An "Add this rule" card's binding is signed, but an older card that was genuinely signed for the same thread can be put back by editing `thread.json` on disk (which takes a shell with Full access, the limit above), and the apps' answers don't carry the card's seq yet, so the runner matches an answer to the card by its words. A crew rule's card names its project's folder when another live project has the same title, so a card for one never reads as one for the other.

## Explain

Mike can select words in a thread's transcript and pick Explain from the
little bar that shows above them. The explanation opens in the pane beside
the transcript, with a box under it for a follow-up question. It's a mini
fork of the thread for that one thing: `threads.explain` sends the
selection, the message it came from, the thread's first message and
its last 8 messages to the small model (job `generate`, feature `explain`,
so Haiku on the pool first), and the answer goes back to the app alone.
Nothing goes into the thread's events, so the agent never sees it and its
context doesn't grow. The side conversation lives in the app (one per
thread, gone on quit); each follow-up sends the earlier answers again as
`earlier`. Private folders, the pool and the budget apply as for any
model call.

## Usage history

The Usage panel shows more than what's left: how many tokens each login
has spent today, how fast, and how its limits have gone down over the
week. `usage.stats` answers with what the runner has kept, and
`usage.refresh` refreshes token counts and readable login limits on demand
before returning the same `UsageStats`:

```ts
type UsageStats = {
  generatedAt: string
  // Whether the first read of the CLIs' transcripts has finished. Until it
  // has, `tokens` is partial and the app says so.
  ready: boolean
  // Per login, the hours it spent anything in, oldest first. Each hour is
  // [startMs, input, output, cacheRead, cacheWrite]: startMs is the start
  // of the hour (UTC, so the app buckets days in its own time zone).
  // Claude's input excludes cache reads and writes; Codex's input excludes
  // its cached input (counted as cacheRead).
  tokens: { accountId: string, hours: [number, number, number, number, number][] }[]
  // Optional per-model hourly breakdown and cumulative totals, which
  // survive hourly pruning. Older runners omit these fields.
  models?: { accountId: string, model: string, hours: [number, number, number, number, number][] }[]
  lifetime?: {
    since: number | null,
    models: { accountId: string, model: string, counts: [number, number, number, number][] }[]
  }
  // Per login, readings of its 5-hour and weekly windows over time, oldest
  // first: [atMs, remainingPercent]. A sample is kept when a window moves
  // by half a point or more, at a reset, and at least every 30 minutes
  // while readings keep coming, so a flat line still has points. A model's
  // own week ("Weekly Fable") and model-group quota samples from earlier
  // runners include the window's title. An app
  // matches it to the window by kind and title, and skips kinds it
  // doesn't know.
  limits: { accountId: string, kind: "five_hour" | "weekly" | "weekly_model" | "model_five_hour" | "model_weekly", title?: string, samples: [number, number][] }[]
  // Optional (absent on older runners, or when no login has API spend).
  // Per login, hourly estimated USD spend and tokens by upstream provider
  // and model, oldest first: [startMs, provider, model, costUsd, totalTokens].
  // `startMs` is the start of the UTC hour, so the app buckets today and
  // the last 7, 30 or 90 days in its own time zone, as it does for `tokens`.
  spend?: { accountId: string, hours: [number, string, string, number, number][] }[]
}
```

- **Tokens and spend** come from the CLIs' own transcripts, not just Threadbear's
  threads, so turns run in a terminal or another app count too: Claude's
  `<configDir>/projects/**/*.jsonl` (assistant lines, each message id
  counted once at its biggest, as Claude Code writes a message several
  times while it streams), Codex's `<configDir>/sessions` and
  `archived_sessions` (`token_count` events, the difference between one
  total and the last), and OpenCode's `$XDG_DATA_HOME/opencode/opencode.db`
  (`~/.local/share/opencode/opencode.db` by default, opened read-only;
  assistant steps' tokens, provider, model and estimated USD cost from
  `session_message` on OpenCode 2 or `message` on 1, never credentials or
  prompt text), Grok's `<configDir>/sessions/*/*/usage.json` (each ended
  turn's counts and `endedAt`, once; its input less what it read from and
  wrote to the cache), and Antigravity's conversation files in
  `<gemini home>/antigravity-acp/conversations` and
  `antigravity-cli/conversations` (SQLite, one `gen_metadata` row per model
  call: its time and its input, output and cache-read counts, from a
  protobuf with no published schema, so a row that doesn't add up as
  Antigravity 1.4's do is left out; `runner/src/token-tally-acp.ts`). A
  conversation file is opened as one nobody is changing, which creates
  nothing beside it, unless rows are still in its write-ahead log; then it
  is opened read-only the ordinary way, which makes SQLite's `-shm` file
  if the agent left none. The older `brain/**/.system_generated/logs/transcript.jsonl`
  files supply `PLANNER_RESPONSE` usage and model names. When both sources
  cover the same conversation, the runner uses a single source.
  Cursor's tokens aren't counted: it keeps nothing
  readable. The runner reads only what's new since its last
  look, once a minute, and keeps the hourly totals and where it got to in
  each file in `<data dir>/token-tally.json`, so a restart doesn't read
  everything again. The first read goes back 91 days and takes a while
  (`ready: false` until it's done). Hours older than 92 days are dropped.
  Older upstream caches are rebuilt. This fork carries over existing
  cumulative counts and file positions, so older hours already pruned
  from those files can be absent until the longer chart fills in.
  `THREADBEAR_TOKEN_TALLY=off` turns the reading off (dev runners and the
  e2e tests set it): `tokens` stays empty and `ready` false.
- **Limit readings** are whatever `accounts.updated` would show, sampled
  as above into `<data dir>/usage-history.json`, kept for 8 days.
- A draining runner (Handovers) keeps neither file: both are the new
  runner's to write.

## Pools

From API 111, `backup?: Record<string, boolean>` maps pool member login ids to backup choices.
Missing entries mean backup for Grok/OpenCode, main for others; `false` makes either a main login.
Older configs need no migration. Shared members use optional `backup?: boolean`, translated to local ids;
older clients omitting it preserve choices. Usage-pool heartbeats send the map from API 111;
explicit edits against older backends are refused with an update message. Older runners ignore the field.
Failover tries the same provider (main, then backup), other main providers, then backup providers in pool order;
reset-based selection within each tier stays unchanged. Unhinted new threads prefer main providers; explicit choices may use backups.
See the [Usage display](../guide.md#accounts) for the desktop fill and tooltip.

A pool is a named, ordered list of logins, of any provider. Mike picks a
pool and a model; the runner picks which login runs each turn, and moves a
thread to another login when the one it's on runs out of room.

- **The list.** Built in, worked out from the logins the runner finds: one
  pool per provider (`claude`, `codex`) holding every login of that
  provider without a note, and one per noted login, titled from its note's
  first word (`convex` for claude-2's "Convex work only", with folders
  `["~/dev/convex"]` from the code). `runner.json`'s `pools` replaces the
  whole list; `pools.save` writes it. A pool's `accountIds` order only
  decides which provider comes first; within one provider the runner goes
  by room.
- **Shared between runners** (backend API 38). With a backend, the list
  lives in its `pools` table and every runner follows it, so a pool is the
  same on each machine. A shared pool names its logins by provider and
  email (`members: [{ provider, email }]`), since login ids are each
  runner's own (`claude-main` is a different login on each machine); a
  login with no email known is named by `{ provider, runnerId, accountId }`
  and only counts on that runner. Two logins of one provider on a runner
  can share an email (two config folders signed in to one account), so
  from backend API 75 a member saved from one of those carries both,
  `{ provider, email, runnerId, accountId }`: its own runner takes it by
  id (by email if that login has gone), and every other runner by email,
  as usual. `sync:pools` gives another runner's key such a member without
  the ids. Before 75 the runner sends the email alone, as the older
  backend hid any member with a runner id from other runners' keys; a
  list saved then still reads, by email. A save on another runner keeps a
  pinned member as it was while that runner's pool still has the login it
  matches by email. Each runner turns the list into its own
  `Pool[]`, with `accountIds` its logins that match, in member order, and
  leaves out a pool none of its logins are in. `pools.list`, `hello` and
  `pools.updated` carry that, so clients see no difference. `pools.save`
  on any runner writes the shared list: the pools it was given, in that
  order, each keeping the members this runner has no login for, then the
  pools it couldn't see, unchanged. The first runner to meet API 38 with
  `pools` in its `runner.json` puts them in the table if it's empty
  (`sync:adoptPools`, first one wins); until the table has pools, each
  runner keeps its own as before. The runner keeps the last list it saw in
  `shared-pools.json` in its data folder, so it starts with it while the
  backend can't be reached. `runner.json`'s `pools` is left as it was, and
  is used again only with sync off. `defaults.poolId` stays each runner's.
- **Shared readings** (backend API 39). A subscription is one limit
  wherever it's signed in, so each runner also reads the other runners'
  latest usage readings every 5 minutes (`sync:sharedUsage`, from their
  `accounts` rows; a query on a timer, not a subscription, since that re-ran
  on every other runner's login write)
  and counts one of the same provider and email as a third source beside
  Token Stats and its own turns: the newest reading wins, window by
  window, and `usage.source` is `"shared"` when another runner's was the
  newest. Stale Token Stats windows are left out. A reading
  that says `blocked`, taken after this runner last read the login,
  blocks it here too until a window at its limit resets, or, with none
  at its limit to say, for 30 minutes after it was read (that runner's
  row can say blocked for good once it's away). From API 139, a Claude
  spend limit carries the absolute retry time in `usage.spendLimitUntil`.
  It replaces that estimate. The latest such deadline for the login
  holds even if the plan's windows go stale or a newer reading shows room.
  Active shared deadlines survive a restart in `usage.json` until the next
  successful poll replaces them. Only readings marked `byOwnerKey` (backend
  API 53) count, the ones the main Mac's key wrote; a runner key's go to nobody, and a runner takes no unmarked one
  (all of them, from an older backend). Which logins a runner key's
  runner gets them for is the owner's word (Runner keys, "Shared
  logins").
- **New threads.** A `threads.create` without `accountId` picks the pool:
  `poolId` if given, else the pool whose `folders` holds `cwd` (the
  longest match), else `defaults.poolId` (`runner.json`'s, the pool last
  named in a `threads.create`; failing that, the pool holding
  `defaults.accountId`). A pool with `folders` is never that default, and
  naming it isn't saved as `defaults.poolId` (nor a login only such pools
  hold as `defaults.accountId`, nor picked as the default login): it's
  for its folders' threads and the one it was named for, and a named
  `model` doesn't spill over into it from another folder. The Mac app
  keeps the same rule for its own last pool, its synced `lastPicker` and for Unpin. Runner heartbeats carry `folderKept: true` on `usagePools` entries with `folders` (backend API 130) so phones skip them when falling back and never remember them as `lastPicker.poolId` either. When a `model` is named, the runner looks for
  logins listing that model. With a named pool it looks inside that pool,
  using `provider` if given. Otherwise it tries the preferred pool first,
  then the other pools in order, looking for a matching login with room.
  If every match is out of room, the first matching pool and login are
  used. If the matching logins are all outside the pools, an unnamed
  pool lets the thread pin to a signed-in login with no account note.
  A picker id takes precedence over a resolved alias. When several
  eligible providers list the same picker id, the runner gives Claude
  and Codex priority in that order, as the website and iPhone do in
  their pickers. If no list has the picker id and a candidate ACP
  login's list is still unknown, the runner waits for its model probe.
  Probes run independently. If the needed catalog stays unknown after
  an error or deadline, the request can be retried. A known empty list
  counts as loaded. With no unresolved ACP login, a native Claude or
  Codex id can use a login of that provider whose list is unknown. If
  there is still no match, the usual pool
  fallback checks the model against its chosen login and explains any
  replacement.
  Without a model the pool's provider and room rules apply as usual. A dev
  runner's `keepAccount` pins new threads to its account instead, unless
  that login's plan has ended (`planEnded`).
  `defaults.poolId` in `hello` is folder-blind: the app applies folders
  itself (`poolForFolder`, with the shared cases in
  `runner/test/fixtures/pool-folder-cases.json`).
- **Kept folders.** A pool with `folders` and `keepThreads: true` (off
  unless it's switched on in Settings > Pools) keeps its folders' threads on
  its own logins. A thread counts by its folder, the repo its worktree is of,
  or having been in one before (`keptPoolId` on its record), so moving the
  thread elsewhere doesn't free it. `threads.update` to another pool, or to a
  login outside this one, is `-32602` with the reason and changes nothing
  else in the call, Mike's or an agent's; so is a move to another machine,
  which picks the login itself. A new thread there runs on the pool whatever
  login or pool was named, with a note saying so. Before each turn, a thread
  still on another login (the switch is new, or the thread came from another
  runner) moves to one in the pool, with room or not, and its limit wait does
  the rest. A turn already running on the old login finishes there, as does
  one its CLI opens to read a background job's result, but no message goes
  into it: that waits for the next turn. A thread still finishing on the old
  runner during an update picks the switch up when it comes across. Going back to an earlier message
  moves it first. A follow-up it starts, its reviews and a council's seats
  are kept on the pool too. On a runner with none of the pool's logins, the folder's threads
  don't run. The switch is shared with the pool from backend API 171;
  `pools.save` and `sync:savePools` without the field leave it as it was, and
  `false` turns it off. It says which logins a thread's turns run on and no
  more: its messages still sync, other threads can still read it, and small
  jobs run on their own pool unless the folder is private too.
- **Year-long tokens.** A Claude sign-in lasts about 28 days and can't be
  renewed; `claude setup-token` makes a token that lasts a year. Mike opts
  a login in with Year-long token… on its Usage row: the app opens
  Terminal on its own helper (`desktop/core/src/claude_token.py`), which
  runs `claude setup-token` for that login and writes
  a private file under the runner's `secrets/` for that login (0600,
  `{ token, madeAt }`). The runner moves existing `threadbear-token.json`
  files there and protects the old paths too.
  Not settings.json's `env`, which Mike's logins share through symlinks.
  The runner watches the protected folder and the old login folders, so it
  sees it as soon as it lands (or at its 10-second rescan where a folder
  can't be watched), sets `yearToken`, and passes the token to that login's CLI as
  `CLAUDE_CODE_OAUTH_TOKEN` (cliEnv), where it takes over from the
  Keychain sign-in; never to another login, a client, Convex or the log,
  and Claude Code keeps it out of its tools' shells. `claude auth status`
  calls any token signed in, with no end, so a token login isn't asked:
  its `loginEndsAt` is `madeAt` plus 365 days, and the usual warning comes
  three days ahead, with New token…. A refused turn holds it out as for
  any login, until a new token. A token only runs models: claude.ai's own
  connectors and Remote Control don't work on it. Usage still comes from
  turns and, when available, a matching Claude sign-in on this machine
  (see below). Deleting the file goes back to the sign-in. When a login's
  `yearToken` changes, its CLIs let go of their sessions once
  their turns end, so the next turn runs on the new token, and a refusal
  on it is taken back. Each token read, whole and without its prefix, is
  a known value to the secret scrubbing, and the file a secrets file.
- **Year-long tokens on another runner.** The Usage panel's Terminal
  helper only reaches this Mac's logins. For another runner's (bruce,
  Tinker Desk, a Windows PC), Settings > Runners' details for that runner
  list its Claude logins with Year-long token… (`accounts.yearToken`
  with its `runnerId`). That runner runs `claude setup-token` for the
  login itself, under a small Python helper in a pseudo-terminal 1000
  columns wide (`runner/src/year-token-maker.ts`), with the login's own
  environment and no token in it. The helper picks the claude.ai page
  (the one whose `redirect_uri` is `platform.claude.com`'s code page) out
  of what setup-token prints and says only that, `done` or `failed` to
  the runner, never anything else setup-token printed. The app opens the
  page in Mike's browser; after Authorize the page shows a code, which he
  copies and the app takes from the clipboard on Paste code, checking its
  state is the page's. The runner checks the code's shape and state
  again, types it in, then Enter on its own half a second later (sent
  together, setup-token shows the code and never takes it), and the
  helper writes the protected token file (0600) from what setup-token
  prints, as the Terminal helper does. The runner's watch picks the file
  up as for any token. The token never leaves that machine: not in an
  answer, Convex, the relay, the app or the log. The code is single-use
  and worthless without the verifier only that setup-token holds; the
  backend keeps a `call`'s args only until it's finished. Through
  Convex it's the owner key's alone (`relay:queueCommand`), so a runner
  key can't start one. Needs `python3` and a Mac or Linux runner.
- **This Mac's logins on another runner** (backend API 105,
  `runner/src/login-share.ts`). A token works on any machine, so rather
  than signing in to each login on each runner, Settings > Runners'
  details for another runner have a switch, Use this Mac's Claude logins
  (`runners.shareLogins`). Only the main Mac's runner (the owner key)
  does this; the switches are kept in its data folder's
  `login-share.json` (runner ids, and for each what last went: when, how
  it went, and a SHA-256 digest of what was sent, never a token).
  - **Which logins.** This Mac's Claude logins with a year-long token and
    an email, that aren't hidden (`hiddenLogins`), have no note
    (`accountNotes`, like "Convex work only"), haven't a lapsed plan, and
    aren't only in pools tied to folders (a work pool like `convex`). The
    rest stay on this Mac.
  - **Sending.** The main Mac asks that runner for its sealing key, a
    `call` of `logins.sealKey` (`{}`, answering `{ key }`: the public half
    of the X25519 key in its `secrets/`, the one the phone seals secret
    answers to). Only that runner's key can finish a command queued for
    it, so the answer is that runner's. Then it seals each login's
    `{ token, madeAt?, oauthAccount }` to that key (`sealBytes`: a fresh
    X25519 key, HKDF-SHA256 with the info `threadbear shared login v1
    <runnerId> <email>`, AES-256-GCM), and sends the whole set in one
    `call` of `logins.share`: `{ logins: [{ email, box }] }`, `box` the
    sealed bytes in base64, at most 20 logins and 2,800 characters a box
    (so 20 fit the backend's 64 KB of args): `oauthAccount` is trimmed to
    short plain values, 1,200 bytes of JSON at most. Convex only
    ever holds ciphertext, and only until the command is finished
    (finished args are dropped). Both calls are the owner key's alone
    (`relay:queueCommand`, and the command carries `from: "mac"`, which
    the runner checks again), so a runner key can't push logins to
    another runner. A box (virtual runner) refuses them. The runner refuses
    either call once it's over 5 minutes old (by the command's
    `createdAt`): one left waiting in the backend while it was away could
    otherwise put back logins switched off since. It also refuses a
    `logins.share` older than the newest one it has applied (by
    `createdAt`, kept in `accounts/.shared-newest.json`, so across a
    restart too): a take whose answer was lost goes again with the next
    heartbeat, maybe after a later share landed, and would otherwise put
    back logins switched off or removed by that later one.
  - **On that runner.** It opens each box with its private key (one that
    doesn't open, or isn't what it should be, is `failed` and the rest
    go on; the error never quotes it), tells the scrubber the token at
    once, and for each email:
    - a login folder it made this way for that email (its marker file,
      `threadbear-shared.json`, `{ email, sharedAt }`): the token file is
      rewritten if it differs (`updated`), else `same`;
    - another Claude login there with that email: if its
      protected file holds exactly this token (copied by hand),
      it gets the marker and is taken on (`adopted`); otherwise it was
      signed in there by hand and is left alone (`here`);
    - none: a new `claude-<n>` in the data folder's `accounts/` (`n` the
      first number no login folder there or in Token Stats' folder has),
      made as a hidden temp folder and renamed into place after the
      runner saves the token in `secrets/` (0600). The folder holds
      `.claude.json` (that runner's own claude-main
      `.claude.json` with `oauthAccount` replaced by this Mac's, `{}`
      when it has none; the runner reads the email from it), links named
      `CLAUDE.md`, `settings.json` and `skills` to claude-main's folder
      (`~/.claude` on a Mac and Linux, `%USERPROFILE%\.claude` on
      Windows) where those exist, and the marker (`added`). On Windows a
      folder link is a junction; a file it can't link (no Developer Mode)
      is left out and said in the login's `message`; the login still runs.
    - Every marked folder whose email isn't in the set is removed: its
      token file deleted, then the folder moved to `accounts/.removed/
      <id>-<time>` (kept for its sessions). A folder without the marker
      is never touched, nor one that's a link or junction to a folder
      elsewhere (only real folders directly in `accounts/` are taken on,
      renewed or removed). On Windows a folder is made private (the
      helper's `privateDir`) when it's made, before any link goes in, and
      when it's taken on; one the helper refuses (it holds links) is left
      as it is (`here`, with why). A renewal doesn't ask again, as the
      links it made would fail that check. A half-made temp folder left by
      a runner that stopped partway is cleared, token first, and so is any
      token (or a cut-short copy of one) left in `accounts/.removed/`.
    The runner reads its logins again and answers `{ logins: [{ email,
    state, accountId?, message? }], removed: [{ email, accountId }] }`.
  - **Its shared list.** Then the main Mac adds `claude:<email>` to that
    runner's shared logins (Runner keys, "Shared logins") for each login
    `added`, `updated`, `same` or `adopted`, and takes out each removed,
    leaving the rest of the list as it was. Not for a runner on the main
    key, which needs none. Emails removed there that the list update
    missed are kept in `login-share.json` (`unlisted`) and taken off at
    the next try, and so are emails this listed before (`listed`) that
    aren't there now, in case a removal's answer was lost. A switch
    flipped is saved before anything is sent, or refused. A `failed` line
    comes through for any email (a removal there that didn't go keeps the
    switch trying); every other line only for an email this sent. A
    runner the backend no longer has (`sync:runnersList`) can still be
    switched off: it's just forgotten. One the backend has but the
    sidebar's list doesn't yet (just after a start) can be switched off,
    sent by the timer, but not on until the list says it isn't a box. Each email
    is recorded in `listed` before it's put on the list.
  - **Again by itself.** While the switch is on, what would be sent is
    worked out again on every accounts change (a token made or renewed,
    a login hidden or noted) and every 10 minutes, and sent when its
    digest differs from the last that landed, or the last try failed
    (that runner offline, say: it goes when it's back). Whether a runner
    is online is asked of the backend then (`sync:runnersList`, heard from
    in the last 3 minutes), as the sidebar's list stops updating while no
    app is open; nothing is queued for one that isn't, including a switch
    flipped while it's offline. The main Mac takes from the answer only
    lines for emails it sent (a runner key could name any). A runner
    handing over to a new release stops sending and takes no switch.
  - **Off.** `logins.share` with no logins: that runner removes every
    login it got this way and the main Mac takes them off its list.
  - **For the app.** `runners.sharedLogins` lists each runner's switch
    and how it went, with `blocked` when this runner can't share at all
    (the app then shows no switch); `runners.shareLogins { runnerId, on }`
    sets one and answers once the first send has landed or failed. A
    thread's key can't call `runners.shareLogins` (rpc-gate.ts): it's
    Mike's to switch.
- **Which login.** Of the pool's logins of a provider that are OK to run
  on, the one whose weekly window resets soonest, since whatever is left
  in it then is lost; the most room breaks a tie. Logins with no weekly
  reset known (or one already past) come after those with one, and a
  login with room unknown after those with room known.
- **OK to run on.** A login is OK when it isn't blocked or signed out and
  its room (the tighter of the 5-hour and weekly windows) is at least 1%,
  or its usage isn't known.
- **Before a turn** (a send, a queued message, a schedule): if the thread's
  login isn't OK, or isn't in its pool any more, it moves first. A thread
  stays on one login as long as it can, since every move costs a cold
  prompt cache.
- **Where it moves.** A pool thread whose request chose a specific model
  prefers logins of the same provider that list that model and have room
  for it (native choices made before a list arrived match picker ids
  first, then resolved ids). A thread running Claude through a Google
  (Antigravity) login, with no Google login in the pool left to run it, moves
  to one of the pool's Claude logins with room for the same model (the same
  version, else that family's own row, `opus`), keeping its effort (since 22
  Dec 2026; it used to switch to Gemini). When no login in the pool has room
  for that model, the thread falls back to the next available model on a login in
  the pool (first on the same provider — for example Opus when Claude's
  Weekly Fable quota runs out — then the first other provider in pool
  order with room, main providers before backups), unless a schedule
  explicitly opted out with `modelFallback: false`. A cross-provider move
  hands off like any provider change onto that provider's default model
  (`defaults.models[provider]`, else the account's own) and effort. A
  thread that spilled over stays there; it doesn't move back by itself. If
  nothing in the pool has room before a turn, the turn starts where it is.
- **A turn that hits the limit.** A pool thread's turn that ends `failed`
  with `errorKind: "usageLimit"` marks its login blocked (until the window
  at its limit resets, or 30 minutes if no reset is known) — unless only a
  model-specific quota ran out (such as Claude's `Weekly Fable` window or
  one of Antigravity's two quota groups) while the login still has room
  for other models, in which case only that model window/group is marked
  exhausted and the login stays usable for other models. It then moves (or
  switches model on the same login) and sends a runner-origin message:
  "Your last login hit its usage limit partway through that turn, so this
  thread has moved to another one. Carry on from where you left off." If
  that carry-on turn hits the limit too, it moves on again while another
  login has room (since 12 Nov 2026; it used to wait after one move). It
  can't loop: each login or model window that runs dry stays out until its
  window resets.
- **Signed out** (since 16 Nov 2026; Codex since 1 Dec 2026). From Claude Code 2.1.325 a Claude
  sign-in ends 28 days after it was made, and the CLI can't renew it: every
  turn fails with `errorKind: "auth"` until someone signs in again through
  claude.ai's captcha. The runner asks each Claude login's CLI
  `claude auth status --json` (in that login's environment, never the
  Keychain) at start, every 10 minutes and after a refused turn. A login is
  `signedOut` when the CLI says `loggedIn: false`, when its
  `loginExpiresAt` has passed (the CLI goes on saying `loggedIn` for a few
  hours after, on an access token it can't renew), or for an hour after a
  turn on it was refused, unless a new sign-in (another `loginExpiresAt`)
  or a working turn is seen first. The hour is so a one-off refusal
  doesn't keep a good login out until its end date. A turn refused with "Your organization has disabled Claude subscription access for Claude Code" or "Claude Code can't use your Claude subscription, usually because a payment is past due" (org access or billing: nothing in the profile or `auth status` shows it) holds a day instead. A Codex login refused with an auth error (`unauthorized`, HTTP 401, `token_expired`, or a spent refresh token such as `refresh token was already used` / `Please log out and sign in again`), from either a thread turn or a small job, is marked `signedOut` too (an hour for generic 401s, a day for a spent refresh token when `auth.json` is on disk) and clears as soon as `codex login` rewrites `auth.json` (checked by `stat`ing its modification time only, never reading token bytes) or a turn succeeds. Refusals still held are kept in the data dir's `sign-in-refusals.json` across restarts, and the dev runner's login (`runner/src/test-login.ts`) skips them. `loginEndsAt` is that `loginExpiresAt`. Pools, small jobs, automatic reviews and
  new threads skip a signed-out login whatever its room. A pool thread
  whose turn on a Claude or Codex login is refused moves like one at its limit, with the
  runner-origin message "Your last login was signed out, so this thread
  has moved to another one. Carry on from where you left off." and the
  note "Moved to <login>: <login> is signed out."; with nowhere to go, or
  pinned, it stays put with the app's sign-in line, which names the login.
  A signed-out login brings no wait: nothing says when it's back.
  A schedule's new thread pinned to a signed-out Claude or Codex login starts on a
  pool holding that login instead (the folder's pool first), on another
  login of the same provider there that's OK, with the same note marked `login`. A
  login alone in its pools has nowhere to go: its run makes its thread as
  usual, and while that thread is still out, failed, on the same login,
  later runs skip with the note "<login> is signed out. The last run's
  thread says so and offers the sign-in." A pinned thread Mike starts
  himself never stands in.
- **Waiting.** When nothing in the pool has room the thread gets
  `waitingForRoom: { until, accountId? }`: the earliest time one of the
  pool's logins is back, plus a minute (30 minutes from now if no reset
  time is known). At `until` it looks again: if a login has room it moves
  there if need be and carries on by itself; if not, it waits again. It
  also looks again, and stops waiting early, whenever the logins, their
  usage readings or the pools change, and when a thread comes over from
  another runner: `until` is only a guess from what the runner knew then
  (12 Nov 2026: a draining runner that had started before a new login
  joined the pool set a wait though that login had 81% left). Any
  message that starts a turn ends the wait (and goes through the before-a-
  turn check). The wait is kept in `thread.json`, so it survives a restart.
- **A pinned thread at its limit** (since 10 Nov 2026). A thread with no
  pool never moves, but a turn of its that ends `failed` with `errorKind:
  "usageLimit"` waits the same way for its own login: `waitingForRoom: {
  until, accountId }` with its login's id, `until` the reset of the window
  at its limit plus a minute (30 minutes from now if none is known), with a
  `system.note`. At `until` it carries on with the "has room again"
  message if its login has room, and waits again if not. Its login isn't
  marked blocked by this.
- **Usage resets** (since 16 Nov 2026). Codex hands out free "Full reset"
  credits (two at a time on Mike's Pro Lite, each expiring a month after
  it's granted) that restore a login's 5-hour and weekly limits at once.
  Each Codex read of a login's limits (`account/rateLimits/read`, at every
  app-server start) brings the count, which goes into `usage.resets`.
  Threadbear never spends one by itself, as Codex's own setting for its
  assistant promises for its resets: when a thread's limit box is up (a
  pool that's all out, or a pinned login at its limit) and a Codex login it
  would carry on with has resets left, the box offers Use a reset, and
  `accounts.useReset` spends the one that expires soonest
  (`account/rateLimitResetCredit/consume`, one idempotency key per click),
  then reads the login's limits again. That reading lifts the block like
  any other, so a thread waiting for room carries on by itself.
  A subscription is one limit wherever it's signed in, so the count travels
  with the shared readings (backend API 104): each runner keeps the newest
  read of a login's resets by its `readAt`, its own or another runner's, so
  a reset used on one machine shows as one fewer on every machine.
- **Telling Mike about resets** (since 26 Nov 2026). On 26 Nov Mike's gmail
  Codex login sat at 0% on every machine for days with 2 resets unused,
  and only the limit box of a stopped thread would have said so. So the
  runner works out `resetHint` on each login (`runner/src/reset-hint.ts`,
  the one place the rule lives) and every client draws it where Mike looks
  anyway: the Usage panel's row, the Usage button's dot and tooltip, the
  login's line in the composer's login lists, and `tb accounts`. The Mac
  offers Use a reset for Codex and Open Claude Usage for Claude. The
  latter opens Claude's Usage settings in the browser, where the user
  checks the login and confirms Reset for free. `accounts.useReset`
  is for Codex. A login gets a hint when it has a reset left (one that hasn't
  expired) and isn't signed out or plan ended, and either it's out of room
  (`why: "out"`: blocked, or under 1% in its 5-hour or weekly window) or the
  soonest reset expires within 3 days while its week is under 70% left
  (`why: "expiring"`: a reset used then still buys back at least 30% of a
  week, and unused it's lost). Room unknown is neither. No notification and
  no thread: Mike finds them annoying, and the hint stays until he uses the
  reset, the login's room comes back, or the reset expires. Threadbear
  still never spends one by itself. The hint changes on its own at the
  moment a reset comes within 3 days of expiring and when it expires, so the
  usage store wakes then and clients get `accounts.updated`.
- **Claude plan usage.** A minute after startup and every ten minutes,
  the runner checks Claude logins due for a reading. Opening Usage or
  pressing Refresh can bring that forward. Claude Code answers `get_usage`
  without a prompt, with tools and transcript scanning off. A turn already
  reports usage, so it triggers no extra read. A year-long token can only
  run models. For usage the CLI uses the folder's regular sign-in, and the
  runner checks the email before applying a reading to a token login here.
  A missing or unsupported reply leaves the previous numbers in place.
  Newer turn readings win, and a model's own week never blocks the login.
- **Rechecking a login that's out** (since 17 Nov 2026). Every 10 minutes
  (first a minute after start), the runner re-reads logins whose provider
  can read without a turn (`runner/src/limit-recheck.ts`): Codex
  (`account/rateLimits/read`), Gemini (`/usage`, ACP agents) and Cursor
  (with an API key) are polled every 10 minutes whatever their room and
  soon after turns (at most every 2 minutes); Grok (`_x.ai/billing`, since
  24 Nov 2026) is read once initially and every 10 minutes while blocked or
  under 1%. A failed or timed-out read gets one quicker retry after 2
  minutes, and `usage.refresh` triggers an immediate pass. The answer goes into the usage store
  like a turn's, so room lifts the block and threads waiting for room
  carry on by themselves. A recheck that finds room in every window it
  names (but Gemini's other groups, which never decide: "Gemini's plan
  usage") also ends the block a turn that ran dry put on the login, and a
  pool thread waiting on that same login carries on there before the reset
  its wait named (a top-up, or a reset used outside Threadbear). A turn's
  own reading never does: one from another session can say the login has
  room while the model that ran out still has none. A turn's reading is
  recorded under the login its CLI runs on, even if the thread was moved
  meanwhile. While a login is held out after a turn ran it dry, the store
  keeps it blocked whatever a turn's reading says, and it's rechecked every
  10 minutes from the last recheck, however fresh the turns' readings are.
  A login counts as back only with more room than it read as when it ran
  dry (so a 402 while Grok still reads room doesn't send threads back to be
  refused), or when Grok says a prepaid or on-demand balance is carrying it.
  Signed-out and plan-ended logins aren't read. A login with no reading at
  all is read once, so a Grok login shows its room before its first turn.
  A Codex read refused with a sign-in error (an expired access token, which
  this read doesn't renew) asks Codex to refresh it (`account/read` with
  `refreshToken`) and reads once more. A refresh refused for a spent
  refresh token, or a read refused again, counts the login signed out, as
  after a refused turn, with no warning (since 8 Dec 2026). Not when the
  refresh failed another way (offline), when a turn's reading landed while
  the read was out, or when `codex login` wrote auth.json since the read
  started.
- **Grok's readings** (`runner/src/adapters/acp/grok-billing.ts`). Grok's
  `_x.ai/billing` gives the share of the plan's period used
  (`creditUsagePercent`) and the period (`USAGE_PERIOD_TYPE_WEEKLY`, its
  end): one `weekly` window (`monthly`, `daily` or `other` for other
  periods), `blocked` when it's used up and no prepaid balance or on-demand
  room is left, and the tier as `plan`. A Grok thread reads it on its own
  process after a turn that ran out of usage, and at
  most every 5 minutes after completed turns, just after the turn's result
  (recorded under the login the CLI ran on). A Grok turn that fails with
  HTTP 402 or Grok's words for running out ("usage balance exhausted", "out
  of credits", "spending limit", "usage limit reached") ends `failed` with
  `errorKind: "usageLimit"`, and its `error` names the login and Grok's
  own reason, read from the JSON-RPC error's `data.message` (or Grok's
  `retry_state` and `turn_completed` notes) rather than its bare "Internal
  error" (`runner/src/adapters/acp/connection.ts`, `AcpRpcError`).
- **Carrying on by itself is Mike's to turn off**, per thread:
  `threads.update { carryOnAtReset: false }` ends any wait for room (with
  a note) and stops later limits starting one; pool moves to a login with
  room still happen. The summary has `carryOnAtReset: false` while it's
  off. `true` turns it back on and, if the thread's last turn stopped at
  the limit and nothing has started since, starts the wait then.
- **A turn that lost the network.** Not only pool threads: any turn
  that ends `failed` with `errorKind: "network"` (the CLI couldn't reach
  the API at all, after its own retries: DNS, no route, a dropped or
  refused connection, a TLS/captive-portal failure, or an ACP turn whose
  silence watchdog fired while offline or after laptop sleep) waits, with
  a `system.note` ("Lost the connection to the API partway through that
  turn. This thread carries on by itself once it's back."). The runner
  probes the provider's API host (a verified TLS handshake to the host on
  443 — for OpenCode, the selected model vendor's API host when known,
  otherwise `opencode.ai` — or a CONNECT through `HTTPS_PROXY`, over TLS
  with its certificate checked when that's an `https://` URL; each probe
  gets 5 seconds in all and reads at most 1 KB of the proxy's answer) 5,
  10, 20, 40 seconds apart and then every minute (resetting to 5 seconds
  when the Mac wakes from sleep), and once it answers sends a
  runner-origin message: "The connection to the API dropped partway
  through that turn and is back now. Carry on from where you left off."
  A carry-on that can't get through either waits again, with no new note;
  after five carry-ons, or 24 hours from the first failure, it stops with
  a note saying to send a message. A message already queued goes instead
  of a carry-on, saved unread messages stay for the user's next message,
  and any turn ends the wait. The thread's summary has
  `waitingForNetwork: { since }` while it waits, kept in `thread.json`
  so it survives a restart. Other failures never
  retry by themselves.
- **Moves in the transcript.** Each move and wait is a `system.note`:
  "Moved to mike@example.org: mike@example.net hit its 5-hour limit,
  back at 6:10 pm." or "Every login in Claude is out of room. Carrying on
  at 5:00 am when mike@studio.example is back." A move a turn's usage limit
  forces (the turn ran out, or the thread's model's own window or `agy`
  group did) is one amber note instead, where the turn stopped
  (place-notes.ts `outOfNote`), a line each: "Out of Claude: now on Gemini
  Neon." (what ran out: the model family, or "room" for a whole login; what
  the thread is on now: the model on the same login, else the login), a
  sentence for its box ("Your Google login ran out of its Claude allowance
  (Google keeps it separate from Gemini's). The pool carried on with Gemini
  Neon on the same login."), "Model: Claude Opus 5.5 → Gemini Neon." or
  "Login: claude-1 → claude-3." (display names), and "Claude back: Thu 24
  Dec, 2:36 pm." when the reset is known. Apps read it back by those words
  (note_view.rs `out_of`, note-card.ts `outOf`): a cpu for a model change, a
  key for a login's, both amber, with Move to… (the model picker) and, where
  there's a Usage page, Open Usage. A move before a turn, for a limit an
  earlier turn hit (a message was queued as it did), writes the same note
  while the runner still holds that login out for the thread's own model
  (not for a signed-out or lapsed login), and the apps hide the error of
  the turn just before it (only that one). A note only counts as this one
  with its "Model:" or "Login:" line. A pinned thread with
  Carry on by itself off (or a pool thread with it off and no login left)
  doesn't move or wait, but stops with the same
  note (place-notes.ts `stoppedOutOfNote`): "Out of Claude: back Thu 2:36
  pm." ("stopped" when no reset is known), the sentence ending "It won't
  carry on by itself: send a message once it's back, or move it." (with
  no reset known, "move it, or send a message to try again."), only
  where it is ("Model: Claude Opus 5.5." or "Login: claude-1."), and the
  "back" line. Antigravity's quota error is the adapter's own words with
  the window and reset in them ("antigravity-main is out of its weekly
  Claude and GPT quota on Antigravity, so Antigravity stopped partway
  through (it resets in 77h19m34s)."), never Google's banner, however
  the agent sent it (a reply, a tool's error, the prompt's error or its
  exit).
- **Claude to Claude.** A move between two Claude logins copies the
  session's transcript from the old login's `projects/` folder to the new
  one's and resumes it there, so nothing is lost (a real e2e checks the
  CLI resumes another login's transcript). If the copy or the resume
  fails, the new session starts with a short handoff note instead.
- **Pinning.** A thread with no `poolId` is pinned to its `accountId` and
  never moves. Threads from before pools stay pinned. A pool's logins
  include noted ones only when it lists them, so a "Convex work only"
  login only runs threads in a pool that names it.
