# Runner protocol (v1)

The app and the runner talk JSON-RPC 2.0 over a WebSocket at
`ws://127.0.0.1:8797/rpc`. One JSON object per WebSocket text message.
Both sides must ignore unknown fields and unknown event types so either can be
upgraded first. Times are ISO 8601 strings in UTC. Ids are strings.
Strings are always well-formed: the runner sends half of a character past
U+FFFF (a cut through an emoji, a `\ud83e` escape on its own) as U+FFFD, since
strict JSON parsers (serde_json, Swift's) refuse the whole message over it.

Readers keep valid fields and list entries when another field or entry has
the wrong type. An unreadable identity drops that row. Routing and authorization
fields also fail closed when recovery would change the account being used or
hide what a Trust action or reply button permits. A missing login never selects
a fallback login or guesses its credential folder. Reply buttons need exactly
one readable action object; an unreadable action drops that button rather than
becoming a different action. A run's command and folder stay required and
nonempty. Other runners deliberately redact start/send briefs and destination
ids: those may be empty strings, since a press routes by the owning thread and
button ids to the runner's stored action.
Decode diagnostics name
only the type or position, never values or user text. A failed, empty or partly
unreadable local thread list is not evidence that previously listed threads were
deleted: clients keep those rows and must not run missing-thread cleanup.
Other runners' indexes carry `ready`: a fully readable remote list that is
ready may be empty after the last remote thread or runner was removed. Older
runners omit `ready` once a list has arrived.

## Auth

The token is the contents of
`~/Library/Application Support/Threadbear/secrets/runner-token`. It
never travels: the client proves it has it, and the runner proves the same
back, so the client knows it reached the real runner before it trusts
anything it's told. Whoever holds the port while the runner is down (another
account on the Mac can bind 127.0.0.1:8797 then) learns nothing it can use.

1. The client connects with no `Authorization` header. The runner's first
   message is
   `{"jsonrpc":"2.0","method":"auth.challenge","params":{"version":1,"nonce":"<64 hex>","port":8797}}`:
   32 fresh random bytes for this connection, and the TCP port it listens on.
2. The client picks its own 32 random bytes and sends, as its first message,
   `{"jsonrpc":"2.0","id":1,"method":"auth.prove","params":{"nonce":"<client's 64 hex>","proof":"<64 hex>"}}`,
   where `proof` is HMAC-SHA256, keyed with the token's UTF-8 bytes, of
   `"threadbear-rpc-auth-v1 client\n" + runnerNonce + "\n" + clientNonce + "\n" + server + " " + port`
   (lowercase hex throughout). `server` is `primary` for the runner's main
   server, the one on its port that every client talks to, and `drain` for
   a draining runner's own (Handovers), which only a primary taking over
   from it means to reach. `port` is the one the client dialed when it
   dialed a loopback address, and the challenge's `port` otherwise (behind a
   proxy, where the dialed port is the proxy's).
3. The runner answers `{"result":{"proof":"<64 hex>"}}`: the same HMAC of
   `"threadbear-rpc-auth-v1 runner\n" + runnerNonce + "\n" + clientNonce + "\n" + server + " " + port`,
   with its own kind of server and its own listening port.
   The client checks it (constant time) before it sends or reads anything
   else, and closes the socket when it's wrong or missing.

The two strings differ so neither side's proof can be played back as the
other's, and each side's fresh nonce means an old proof is no good on a new
connection. A client never sends the token or a bearer header, not even to a
server that doesn't send a challenge: it closes instead and says the runner
didn't prove itself (an impostor could just as well pretend to be an old
runner).

The last line binds the proofs to the connection. Something holding the
runner's port while it's down could pass a challenge on from a real runner
on another port (a draining one, say) and pass the client's answer back;
without it, that would leave it holding a connection the runner had let in.
With it, the client's proof is for the port it dialed (or, on another Mac,
for a `primary`), and the runner on the other port, or a draining runner,
works out a different one and closes the socket. Nothing protects the
messages after auth beyond that (no encryption on loopback); the binding is
what keeps a relay from getting that far.

**Before the challenge (old clients).** A runner still takes the two ways
clients used to authenticate, so an app or `tb` older than the challenge
keeps working while it updates: `Authorization: Bearer <token>` on the
upgrade request (no challenge is then sent), or a first message
`{"jsonrpc":"2.0","id":1,"method":"auth","params":{"token":"..."}}`. Both
send the token itself, which is what the challenge is for; accepting them
leaks nothing by itself. They can go once nothing older than 5 Nov 2026
connects: Mike's Mac app restarted onto a build with the challenge, and
every release a runner might still hand over from (bruce's and the cloud
runner's included) newer than that. One exception in this release relies on
them: a new runner taking over from a draining runner whose `drain-<pid>.json`
has no `"auth": "challenge"` (one that predates it) connects to it with the
header, because that runner can't answer a challenge and the file, in the
runner's own data dir, says so; no server can talk a client into it. Even
then the header only goes over a connection whose other end, as `lsof`
sees it, is an open file of that pid, a process of the same user: the
draining runner closes its server before its drain file goes, so its port
can be someone else's while its pid lives on. Anything else counts as the
draining runner gone.

**A thread's own key.** A thread's CLI gets `THREADBEAR_THREAD_KEY` in its
environment, never the runner's token: HMAC-SHA256, keyed with the token's
UTF-8 bytes, of `"threadbear-thread-key-v1\n" + threadId`, lowercase hex. `tb`
in a thread answers the challenge with the key in place of the token, and adds
`"threadId"` to `auth.prove`'s params. The runner works the key out from the
id, so it keeps nothing per thread and a key only ever names its own thread.
`tb` falls back to the token only when it's pointed at another runner's data
dir (a dev runner) or when it has no key. A
thread that started before this (an older runner's CLI still finishing a turn)
has none either, and its older `tb` carries on as before until its next start.

The connection then belongs to that thread: every request is checked against
what the thread can do at that moment (`runner/src/rpc-gate.ts`), by the same
rules as its threadbear tools ("Raising access"). A thread on Full access
isn't limited. Any other gets the reads, and the writes that
don't reach past it: a thread or schedule at most as high as its own
(`permissionMode` is filled in with the caller's when left out), a message to
a thread no higher, lowering its own mode or that of a thread no higher,
renaming, snoozing or archiving another thread, moving a thread no higher (`unconfine` is forced false, which an
older runner across a handover reads as an agent's move). Anything else
is refused with `-32060`, whose message says which tool to use instead. Unknown
methods are refused too. In particular it can't answer a card
(`approvals.respond`, `plans.approve`, `secrets.answer`), press a button, run
an action, trust a patch, set instructions, delete a thread, restart the runner
or change settings; these all need the Mac app or a thread with Full access.
`auth.whoami` (any authenticated client) says who the runner took the caller
for: `{}` for its owner, or `{"threadId", "mode", "limited"}`.

**Who's really calling.** A key can be got round by wiping it from the
environment and reading the token file, so the runner doesn't only go by what's
presented. After auth it finds the process at the other end of the connection
and walks up its parents; if one is a thread's CLI, the connection is that
thread. On Windows the runner's helper (`runner/src/win32-helper.ps1`)
answers in place of `lsof` and `ps`, and a parent that started after its
child isn't counted: Windows keeps a dead parent's id as its children's
parent id and gives the id to the next process. The process is the one `lsof` shows holding a socket named exactly
client address and port `->` the runner's address and port: never one that
only shares the client's port number (another loopback address, or a socket
whose far end uses that number), which could be another thread's (Daybreak
finding 137). The lookup can only lower what a credential gets: the owner
token from under a thread's CLI is that thread, but a thread's key is already
a thread, so a lookup naming a different thread (a key lifted from another
thread's environment with `ps eww`) closes the connection with 4403 before
any request runs, as does one whose socket is held by processes under two
threads. So the token in a thread's shell is worth no more than the thread's
own mode, and another thread's key used from under a thread is worth nothing.
A key used from a process the lookup can't place (one that started a new
session, or a lookup that failed or took over 3 seconds) is taken at its word,
like the token below. A client that isn't under
a CLI (the app, a terminal, a patch's action, the runner's own jobs) is what it
says it is. If the lookup fails (no `lsof`, or it times out), the runner goes by the credential.
A process that has lost its parents (a `nohup`, a backgrounded subshell) still
counts if it's in a process group a thread's tool command ran in, as the
registry has noted them. One that deliberately starts a new session and reads
the token can still pass as the owner, which is why outside Full access
Claude's file and shell tools are denied the runner's `secrets` folder as well;
that deny is defence in depth (`SECURITY.md` says what's out of scope). A
draining runner's own server applies all of this too. `tb runner`
uses this Mac's keys from disk, so the runner never sees them: from a thread they
need the real runner to say it isn't limited. A CLI started by a runner older
than this has no key and isn't recorded with its thread, so it keeps the old
`tb` until its next start.

**No browsers.** An upgrade with an `Origin` header is turned away with HTTP
403 before anything else is looked at. Browsers always send one on a
WebSocket and the runner's own clients (`tb`, the apps, another runner)
never do, so a web page that can reach `127.0.0.1` can't take the slots
below and keep them out (Daybreak finding 146).

**Limits before auth.** Until a connection has authenticated, a frame is at
most 64 KiB (more closes it with 1009), there are 3 seconds to finish, and
anything but `auth.prove` or `auth` (a binary frame, bad JSON, a wrong
proof) closes it with 4401, cut off a second later if it doesn't answer the
close; a frame over the limit, or any other protocol error, is cut off at
once. At most 16 connections may be waiting to authenticate at once,
refused ones counting until they've gone; the next upgrade is turned away
with HTTP 503. An
upgrade with an `Authorization` header that's wrong is turned away with HTTP
401 before it becomes a WebSocket. Once authenticated, a frame can be up to
64 MiB (what the runner accepts; what it sends, like a big
`threads.events` page, has no such limit).

## Types

```ts
// cursor, opencode, antigravity and grok: ACP agents, where their CLIs are
// installed and logged in (see "ACP agents")
type Provider = "claude" | "codex" | "cursor" | "opencode" | "antigravity" | "grok"

// What a provider is called and can do, from `hello`. A client asks this
// rather than comparing provider names, so a provider it has never heard of
// still gets the right menus.
type ProviderInfo = {
  id: Provider
  name: string          // "Claude": in notes and menus
  cliName: string       // "Claude Code": the program, in notes about its versions
  loginCommand: string  // run in a Terminal to sign a login in ("claude auth login")
  effort: "claude" | "codex" | "none" // which effort levels it offers: Claude's,
                        // those plus Codex's ultra, or none of Threadbear's own
                        // (Grok: "codex", each model's effortLevels narrowing it)
  autoMode: "classifier" | "asks"     // Auto: a classifier judges each action, or
                        // it behaves like Ask (Codex)
  rewind: boolean       // can go back to an earlier message
  smallJobs: boolean    // can run small jobs (titles, summaries)
  usageReadings: boolean // reports how much room a login has
}

type Account = {
  id: string            // "claude-main", "claude-1", "codex-main", "codex-1", ...
  provider: Provider
  title: string         // Claude: the email when known, else the id. Codex:
                        // "Codex · <email>", so an app that only reads title
                        // can tell it from a Claude login with the same address
  configDir: string
  defaultModel?: string // full id of the model a thread with no model runs on
                        // ("claude-fable-5-1"): the account's own setting
                        // (Codex: config.toml's model, else the model list's
                        // default), corrected by the first turn the runner
                        // sees. Absent until the runner knows
  models?: ModelChoice[] // what the account's CLI offers, in its own order,
                        // once the runner has asked it (a few seconds after
                        // it starts). Codex: its model list without hidden models
  defaultEffort?: EffortLevel // the account's own level (Codex: config.toml's
                        // model_reasoning_effort). Absent: each model's own
  email?: string        // the bare address, when known
  plan?: string         // "Max", "Team", "Pro Lite"
  note?: string         // Mike's own note for the account ("Convex work only")
  usage?: AccountUsage  // absent when nothing is known (and from older runners)
  signedOut?: boolean   // Claude: no turn can run on it until someone signs it
                        // in again (see "Signed out" under Pools). Pools skip it
  loginEndsAt?: string  // Claude: when this sign-in ends and can't be renewed
                        // (28 days after signing in, from Claude Code 2.1.325).
                        // Clients warn a few days ahead
  yearToken?: { madeAt?: string } // Claude: runs on a year-long token
                        // Mike made for it, not its 28-day sign-in ("Year-long
                        // tokens", below). madeAt is when; loginEndsAt is a
                        // year on. The token itself is never sent
  planEnded?: boolean   // Claude: its paid plan has lapsed. The CLI's cached
                        // claude.ai profile (oauthAccount in the login's
                        // .claude.json, fetched again at most daily while the
                        // CLI runs on it) says organizationType claude_free,
                        // or a Pro or Max plan with billingType none (a lapsed
                        // Max still cached as claude_max). The free plan has
                        // no Claude Code. Its plan and usage are
                        // left out (a stale reset would promise room that
                        // isn't coming). Pools and the default account skip
                        // it; clients say "Plan ended", and offer no sign-in
                        // or reset for it
}

// "ultra" is Codex's multi-agent level. Claude never offers it.
type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultra"

type ModelChoice = {
  id: string            // what to send as `model` ("opus", "claude-fable-5-1[1m]", "gpt-6-luna")
  model: string         // the full id it runs as ("claude-opus-5-5")
  title: string         // "Opus 5.5"
  description?: string
  effortLevels?: EffortLevel[] // absent when the model takes no effort level
  defaultEffort?: EffortLevel  // the model's own level, when the CLI says (Codex)
}

type UsageWindow = {
  kind: "five_hour" | "weekly" | "weekly_model" | "model_five_hour" | "model_weekly" | "daily" | "monthly" | "allowance" | "other"
  title: string         // "5-hour", "Weekly", "Weekly Fable", "$250 allowance"
  remainingPercent: number // 0 to 100, may be fractional
  resetsAt?: string
  detail?: string       // "$132.79 left"
}

type AccountUsage = {
  windows: UsageWindow[]
  readAt: string        // when the newest reading in it was taken
  source: "tokenStats" | "live" // where the newest reading came from: Token
                        // Stats' limits.json, or the account's own turns
  stale?: boolean       // Token Stats hasn't written for 15 minutes and
                        // there's no live reading since
  blocked?: boolean     // the provider says this login is at its limit
  notice?: string       // Token Stats' own note ("64,390 credits · 2 limit resets available")
  resets?: { available: number, nextExpiresAt?: string } // Codex: the usage
                        // resets it has left, from its last read (Pools,
                        // "Usage resets"); left out once the soonest has expired
}

type CliStatus = {
  provider: Provider
  path: string          // the binary new sessions start
  managedBy: "threadbear" | "cli" | "none" // Codex: Threadbear's own copies;
                        // Claude: its own installer; "none": codexPath set by
                        // hand, never updated
  installedVersion?: string // what new sessions start on
  latestVersion?: string
  canUpdateNow?: boolean // an ACP agent: no version feed, so the row offers an
                        // update on demand (`clis.update`) and never updates by itself
  status: "current" | "behind" | "held" | "unknown" | "missing"
  policy: "auto" | "notify" | "off"
  inUse: { version: string, threadIds: string[] }[] // versions live sessions run
  previousVersion?: string  // Codex: the kept version "Go back" returns to
  checkedAt?: string
  hold?: { version: string, reason: string, missing?: string[],
          threadId?: string, investigating?: boolean } // why an
                        // update wasn't installed by itself ("the app-server
                        // protocol changed", with what it lost). A protocol
                        // hold starts a thread that looks into it (threadId;
                        // investigating while it's open), and is checked
                        // again once per runner start, so the landing that
                        // fixes it installs the version by itself
  update?: {            // the latest update, while it runs and after
    state: "waiting" | "running" | "succeeded" | "unchanged" | "failed"
    targetVersion?: string
    waitingFor?: string[]
    finishedAt?: string
    message?: string
  }
}

// A named, ordered list of logins (see Pools).
type Pool = {
  id: string            // "claude", "codex", "convex", or a slug Mike made
  title: string         // "Claude"
  accountIds: string[]  // in order; may mix providers
  folders?: string[]    // ~ allowed; a new thread under one starts on this pool
  icon?: string         // an SF Symbol name Mike picked ("leaf"); absent, the app picks one
  builtIn?: boolean     // from the code default, not runner.json
}

type ThreadStatus =
  | "idle"              // no turn running (CLI may or may not be live)
  | "starting"          // CLI spawning or resuming
  | "running"           // a turn is in progress
  | "waiting"           // blocked on an approval or a question
  | "error"             // last turn failed; can still send
  | "stopped"           // runner restarted mid-turn

type ThreadSummary = {
  id: string
  title: string
  cwd: string
  accountId: string     // the login it runs on now (a pool thread's can change; see Pools)
  poolId?: string       // the pool that picks its login. Absent: pinned to accountId
  waitingForRoom?: { until: string, accountId?: string } // every login in its
                        // pool is out of room; it carries on by itself at
                        // `until`. accountId: the login it's waiting on
  carryOnAtReset?: false // Mike turned off carrying on by itself after a
                        // limit (Pools, "Waiting"). Absent: on
  waitingForNetwork?: { since: string } // its last turn couldn't reach the
                        // API; it carries on by itself once the runner
                        // reaches it again (Pools, "A turn that lost the
                        // network"). since: when the line first went
  provider: Provider    // always the account's provider
  model?: string        // undefined means the account's default
  effort?: EffortLevel  // undefined means the model's own level
  modelInUse?: string   // full id the CLI ran the last turn on, once one has run
  effortInUse?: EffortLevel // the level the CLI reported for the last turn
  permissionMode: "full" | "ask" | "auto" | "plan"  // "plan": Plan first
  status: ThreadStatus
  live: boolean         // a CLI process is attached right now
  needsYou: boolean     // waiting, or a turn finished after lastSeenSeq
                        // that didn't end with needs "nothing", with no
                        // sub-agents still working (Needs you)
  needs?: "you" | "nothing" // what the last completed turn said; absent
                        // when it said neither (see Needs you)
  asks?: OpenAsk[]      // that turn's asks, when needs is "you"
  asksSeq?: number      // seq of the turn.completed they came with
  createdAt: string
  updatedAt: string
  lastActivityAt: string
  snoozedUntil?: string
  snoozedUntilRestart?: true // hibernating until the runner next starts;
                        // snoozedUntil is then 9999-12-31T00:00:00.000Z
  snoozedUntilRelease?: true // with snoozedUntilRestart: only a start on
                        // another release than the one it went to sleep on
  wakeWhen?: { said: string, topic?: string, pending?: true, agent?: true }
                        // hibernated in Mike's words (Hibernate in words);
                        // only while snoozedUntil is set. `agent`: its own
                        // agent set it (end_turn's snooze); with an
                        // "unlanded" loose end it's waiting to land, and
                        // the sidebar puts it under Running
  waitingOn?: { threadId, title, until?, done?: true }[] // hibernating until these
                        // threads finish (end_turn's waitFor); only
                        // while snoozedUntil is set
  awaitingAppRestart?: true // hibernating until the Mac app restarts onto
                        // what this thread landed (wait_for_app_restart);
                        // only while snoozedUntil is set. With an unfinished
                        // waitingOn, the sidebar puts it under Running.
  startedBy?: { kind, label, icon?, threadId?, threadTitle?, why? } // who
                        // started it when Mike didn't (Who started a thread)
  detached?: true       // a thread another thread started that doesn't
                        // nest under it in the sidebar (Nested threads)
  asked?: string        // Mike's last message to it, one line, <= 140 chars
                        // (What Mike last asked)
  keywords?: string     // the librarian's search words, lowercase and
                        // space-separated, <= 200 chars (Search)
  woke?: { at: string, since?: string } // came back from hibernating by
                        // itself (its time, a restart, a topic) at `at`,
                        // put away at `since` when known; only until Mike
                        // looks (threads.markSeen) or sends to it. The wake
                        // also adds a system.note ("Woke up after
                        // hibernating for a day.") Mirrored to the phone's
                        // row from backend API 13
  archivedAt?: string
  archivedBy?: "mike" | "agent" | "threadbear" // who archived it; only
                        // while archivedAt is set (Who archived a thread)
  archiveVerdict?: "worked" | "didntWork" | "notNeeded" | "didntNeedToSee" | "gladISaw" | "notSure" // how it went, Mike's
                        // pick from the done card's Archive menu
  starredAt?: string    // Mike starred it, at this time: it stays in the
                        // Starred section above the Inbox, hibernating or
                        // not, oldest star first. Kept while archived, when
                        // it's under Archived, so bringing it back stars it
  onOldRunner?: true    // finishing a turn on the runner that handed over
                        // (Handovers); moves across when the turn ends
  preview: string       // last assistant text, one line, <= 140 chars
  lastSeq: number       // seq of the newest persisted event
  lastSeenSeq: number
  nativeSessionId?: string
  contextTokens?: number
  contextWindow?: number // the model's context window, when the CLI reports it
                        // (Claude: its result's modelUsage, for the session's model)
  costUsd?: number      // total for the thread so far, if known (Codex reports none)
  panels?: Panel[]      // from the folder's patches (see Patches); absent when there are none
  actions?: Action[]    // likewise
  hooks?: Hook[]        // likewise
  patches?: PatchInfo[] // the patches that apply to the folder; absent when there are none
  background?: BackgroundTask[] // what the live CLI is still running in
                        // the background: sub-agents and shell jobs
                        // started with run_in_background, Monitor and the
                        // like, and ones just finished whose result the
                        // agent hasn't read yet. Absent when there's none.
                        // Set during a turn too; between turns it's the
                        // sign the thread is still being worked on
  subagents?: Subagent[] // the sub-agents the agent has started, foreground
                        // and background: the newest 20, oldest first.
                        // Absent when it has started none
  projects?: ThreadProject[] // the projects the thread is in (see Projects),
                        // oldest first. Absent when it's in none
  highlightsAt?: string // when its highlights last changed other than by a
                        // new event: a pin, a removal, the librarian's
                        // brief (see Highlights). A client fetches
                        // threads.highlights again when this or lastSeq moves
  sample?: true         // one of the tour's sample threads (threads.samples):
                        // made up, and threads.send refuses it
  worktree?: ThreadWorktree // the thread has a git worktree of its own
                        // (see Worktrees). Absent when it doesn't, or once
                        // it was removed
  schedule?: { id: string, title: string } // the schedule that started the
                        // thread (see Schedules), with its title as it was
                        // then. Absent for one a person or agent started
  panelRequest?: PanelRequest // a panel the agent asked to show Mike,
                        // waiting for him to look at the thread (see
                        // Showing panels). Absent when there's none
  share?: ThreadShare   // who else can read it on the website (see
                        // Sharing). Absent until it's first shared
}

// A thread's own worktree, as its summary shows it (see Worktrees).
type ThreadWorktree = {
  branch: string        // "thread/ab12cd34"
  mainCheckout: string  // the checkout with main checked out, where it lands
  path: string          // the worktree's root folder
}

// A project a thread is in, as its summary shows it.
type ThreadProject = {
  id: string
  title: string
  by: "mike" | "agent" | "librarian" // who put it there
  pinned?: boolean      // Mike put it there (or an agent was told to): the
                        // librarian won't take it out
  at: string            // when it was put there
  why?: string          // why it's there, a short line: the librarian's
                        // reason ("Shortlists photos for the calendar
                        // entry"), newest look's wins. Highlights shows it
                        // behind the project's ⓘ
}

type Action = {
  id: string            // "<patch>.<slug of the title>": "reseed.reseed-dev-db"
  title: string
  kind: "command" | "prompt" | "url"
  command?: string      // kind "command": run by `actions.run`, in `folder`
  prompt?: string       // kind "prompt": sent to the thread as a message by `actions.run`
  url?: string          // kind "url": an http or https page (normalised). The
                        // client opens it itself, on the device it was pressed
                        // on: no RPC, nothing in the transcript. The phone
                        // gets these through Sync (`links`) An older
                        // client reads the unknown kind as a command and
                        // calls `actions.run`, which opens it on the runner's
                        // Mac and answers `{ ok: true, durationMs }`
  patch: string
  folder?: string       // where the command runs: the project folder the
                        // patch came from. Absent: the thread's own folder
  projectId?: string    // the project whose folder gave it (see Projects)
  note?: string
  icon?: string         // an SF Symbol for the chip: the action's own `icon`,
                        // else its patch file's; absent: the client's default
  badge?: number        // see Patches, "Live state"
}

type Hook = {
  id: string            // "<patch>.<slug of the title>"
  title: string
  on: "turn.end"        // when it runs: after a turn the agent completed (not one it was interrupted in, or failed)
  command: string       // run in `folder`, as an action's command is
  exec?: string         // for a patch trusted by its hash: what the runner
                        // really runs, `command`'s script by absolute path
                        // (see "Trusting a folder's patches"); show `command`
  edited?: string       // only after a turn that edited a file matching this glob, relative to `folder` ("**/*.ts")
  tell: "failures" | "always" | "never"  // when its result is sent to the agent as a message (see Patches)
  patch: string
  folder?: string       // as Action's; a hook from a project folder only
                        // sees edits inside that folder
  projectId?: string
  note?: string
}

type PatchInfo = {
  id: string            // "convex", "xcode", or a patch file's name without its extension
  source: "builtin" | "home" | "project" | "claude" // claude: the thread
                        // folder's Claude Code settings, listed only while
                        // they're waiting (see "Trusting a folder's Claude
                        // Code hooks"); a client that doesn't know it shows
                        // it as a project's
  file?: string         // the module, for home and project patches
  folder?: string       // set (with projectId) when it came from one of
                        // the thread's projects' folders rather than its
                        // own: the folder holding `.threadbear/`, or a
                        // built-in's project folder
  projectId?: string
  error?: string        // the file couldn't be loaded, and gives nothing until it's fixed
  untrusted?: "new" | "changed" // a project's patch file that isn't trusted yet, so
                        // wasn't loaded and gives nothing: "new" when nothing
                        // from its folder is trusted, "changed" when an earlier
                        // version was (see "Trusting a folder's patches")
  hash?: string         // with untrusted: the version patches.trust would trust
  helpers?: string[]    // with untrusted: the local files it imports or names
                        // (absolute), whose text the hash covers too
  editsAsk?: string     // a patch that loads without a hash runs something
                        // Threadbear can't follow, so threads in Ask and Auto
                        // ask before every file edit: which, why, and what to
                        // change (see "Agent writes that run as code")
}

type Panel = {
  id: string            // unique within the thread: "convex.dashboard", "xcode.simulator"
  title: string         // the tab's label
  kind: "url" | "image" | "list" // a page in a web view, a picture the runner
                        // draws on request, or rows the runner gets from the
                        // patch on request (see Patches)
  url?: string          // kind "url": the page; also what Open in browser opens
  icon?: string         // an SF Symbol name for its button on the right-hand
                        // rail; absent: the client picks one by kind
  patch: string         // the patch it came from: "convex", "xcode"
  projectId?: string    // as Action's
  note?: string         // one line about it: the deployment, the project
  convex?: {            // the built-in Convex panel for a cloud deployment:
    deployment: string  // its name, "happy-otter-123"
    deploymentUrl: string // "https://happy-otter-123.convex.cloud": only
                        // ever the deployment's own <name>[.<region>].convex.cloud,
                        // as it's handed a deploy key and comes from an env
                        // file a cloned repo writes; any other URL, a custom
                        // domain included, gets no `convex`
    team?: string       // "mike" and "walkies": what `convex dev` notes
    project?: string    // after CONVEX_DEPLOYMENT in .env.local, if it did
  }                     // a client that knows it shows Convex's embedded
                        // dashboard with panels.convexKey (see "The Convex
                        // panel"); one that doesn't shows `url`
  from?: string         // a panel button's (see Reply buttons): the folder
                        // whose patch it is, as the thread isn't there
}

// One row of a `list` panel (panels.render).
type PanelItem = {
  title: string
  detail?: string       // grey, under the title, up to two lines
  url?: string          // a click opens it in the browser, or the panel if Mike set "Default"
  path?: string         // a click previews the file in the pane
  icon?: string         // an SF Symbol name
  tone?: "attention" | "failed" | "warning" | "working" | "done"
                        // each its own shape and a colour a red-green colour-blind
                        // eye tells apart (issue #67): an orange circle, a rose
                        // diamond, a yellow triangle, a turning blue arc, a blue
                        // tick; absent: plain. A client that doesn't know a tone
                        // draws the row plain
  section?: string      // a heading over this row and the ones after it with the same
                        // section, drawn where it changes ("Waiting · 1"); at most 80 characters
  trailing?: string     // short and faint at the end of the title's line, like a date
                        // ("5d"); at most 24 characters
  toggle?: {            // a switch drawn as an icon at the end of the title's line, lit
                        // when on and faint when off; a press sends panels.toggle. Only
                        // on rows of a panel whose patch has a `toggle` function (see
                        // Patches, "Row toggles"); dropped from any other panel's rows
    id: string          // what panels.toggle hands back; at most 200 characters
    on: boolean
    icon?: string       // an SF Symbol name; absent: "power"
    title?: string      // its tooltip ("Auto-fix #812"); at most 80 characters
  }
}

// A grouping above folders that carries goals, state and notes forward
// (see Projects).
type Project = {
  id: string            // "p_" and 8 hex characters
  title: string
  folders: string[]     // absolute paths, in the order patches load from them
  goals: string         // a few lines: what it's for, what done looks like
  state: string         // a few lines: where it's up to, what's next
  notes: string         // markdown: decisions, gotchas, commands, links
  links: ProjectLink[]  // the places Mike goes for it, at most 8 (see
                        // Projects, "Links"); [] from a runner before them
  createdBy: "mike" | "agent" | "librarian"
  createdByThread?: string // the thread whose agent or look made it
  titleBy?: "mike" | "agent" | "librarian" // who last named it; absent
                        // on older projects, where createdBy stands in
  createdAt: string
  updatedAt: string
  stateUpdatedAt?: string
  archived?: boolean
  icon?: ProjectIcon    // absent until the librarian has found or picked one
  parentId?: string     // the project it's a part of (see Projects,
                        // "Parts"); absent for a project of its own, and
                        // from a runner before parts
  threadCount: number   // threads in it, put away ones included
  lastActivityAt?: string // its newest thread's lastActivityAt
}

// A place Mike keeps going back to for a project: its live site, admin
// page, dashboard, store listing or repo.
type ProjectLink = {
  title: string         // short: "Live site", "Admin"; the host when not given
  url: string           // http or https
}

// A project's icon: a picture, else an SF Symbol (see Projects, "Icons").
// A client that can't draw either shows the title's first letter.
type ProjectIcon = {
  image?: ImageRef      // a copy in the runner's data dir (project-icons/),
                        // PNG at most 256 px, or SVG ("image/svg+xml")
  symbol?: string       // an SF Symbol name, when there's no picture
  from?: string         // the file the picture was copied from
  by: "mike" | "agent" | "librarian" // librarian: found by itself and kept
                        // up to date; mike or agent: chosen, and left alone
                        // until set back to automatic
  updatedAt: string
}

// What the librarian (see Projects) is doing, has done and will do next.
type LibrarianStatus = {
  state: "idle" | "working" | "paused" | "off"
  reason?: string       // state "off": why ("Needs a small-jobs pool to run
                        // on", "Every login in Claude is out of room",
                        // "Model calls are off")
  paused: boolean       // Mike paused it; looks wait in the queue
  current?: LibrarianJob & { startedAt: string } // the look under way
  queue: LibrarianJob[] // what it will look at next, soonest first
  recent: LibrarianEntry[] // what it did, newest first, the last 50
  looksToday: number
  spentTodayUsd: number // always 0 (it runs on the pool); kept for older apps
  skippedToday?: number // quiet catch-ups skipped without a model call
  tokensToday?: number  // tokens in and out, every look and icon pick
  notionalTodayUsd?: number // what the pool's calls would have cost on
                        // the API; they use logins' room, not money
}

type LibrarianReason =
  | "first-message"     // a new thread's first message came in
  | "first-turn"        // a thread's first turn ended
  | "new-folder"        // a turn edited files outside the thread's projects' folders
  | "moved"             // the thread changed folder
  | "catch-up"          // more turns since its last look (at most hourly)
  | "asked"             // librarian.run, or a backfill
  | "notes"             // a project's notes went past 12,000 characters and
                        // were rewritten shorter (an entry only: threadId is
                        // "", projectIds has the project; the old notes are
                        // kept in <data dir>/project-notes, the last 5 each)

type LibrarianJob = {
  threadId: string
  threadTitle: string
  reason: LibrarianReason
  why: string           // the reason in words: "Edited files in ~/dev/me/poddle"
  dueAt: string
}

type LibrarianEntry = {
  id: string
  at: string
  threadId: string
  threadTitle: string
  reason: LibrarianReason
  outcome: "joined" | "created" | "updated" | "left" | "nothing" | "skipped" | "failed"
  text: string          // "Put it in Threadbear", "Made Poddle and put it there",
                        // "Threadbear's state", "No key", the model's error
  projectIds?: string[]
  reasons?: Record<string, string> // why it joined each project, by id; only
                        // on a look that filed the thread somewhere
  why?: string          // that look's line overall
  costUsd?: number
}


// A sub-agent the thread's agent started (Claude's Agent tool). The runner
// follows it from the CLI's task events, so it changes while it runs: each
// change sends thread.updated. `threads.subagent` reads what it did.
type Subagent = {
  id: string            // the CLI's id for it (its task id)
  itemId?: string       // the tool.call that started it, in the thread
  parentId?: string     // the sub-agent that started this one, when it was
                        // started by a sub-agent rather than the thread's agent
  description: string   // its brief's title: "Review the runner changes"
  agentType?: string    // "general-purpose", "Explore", "fork"
  model?: string        // the model it runs on, from its own replies
                        // ("claude-opus-5-5"); absent before its first one.
                        // The latest reply's, as a fallback can take over
  effort?: string       // its effort level ("high"), filled in once
                        // threads.subagent has read its transcript
  status: "running" | "completed" | "failed" | "stopped"
                        // clients treat a status they don't know as stopped
  background: boolean   // the agent carried on while it ran
  activity?: string     // while running, what it's doing in the CLI's own
                        // words ("Running npm test")
  summary?: string      // once finished, what it reported, one line, <= 200 chars
  toolUses?: number     // tool calls so far
  startedAt: string
  endedAt?: string      // set once it's no longer running
}

type BackgroundTask = {
  kind: "agent" | "shell" | "monitor" | "other" // a sub-agent, a shell
                        // command, a Monitor, or anything else the CLI
                        // runs in the background (a workflow). Clients
                        // treat a kind they don't know as "other"
  description: string   // the CLI's own words: the sub-agent's brief, the
                        // command. May be empty
  finished?: boolean    // true once it has finished and the agent is about
                        // to start a turn of its own to read its result
                        // (the runner counts it for up to 15 s, until that
                        // turn starts)
}

type ImageRef = {
  path: string          // absolute path on this Mac
  mediaType: string     // "image/png", "image/jpeg", "image/gif", "image/webp"
  width?: number
  height?: number
}

type Schedule = {
  id: string
  title: string         // for lists; default the first line of text
  text: string          // the message it sends each time
  at?: string           // a one-off: when it runs
  cron?: string         // or repeating: a 5-field cron ("0 9 * * 1-5"), or
                        // @hourly, @daily, @weekly, @monthly, @yearly
  timezone?: string     // IANA zone the cron is read in; absent means the
                        // Mac's own zone, whatever it is at the time
  whenText: string      // "Weekdays at 9:00", "Once, Tue 28 Oct at 15:30":
                        // the runner's words for at/cron, for every client
  threadId?: string     // sends to this thread. Absent: starts a new thread
                        // each time, with the settings below
  cwd?: string          // new-thread settings, as in threads.create
  accountId?: string    // pins each thread to this login
  poolId?: string       // or this pool picks the login each run (see
                        // Pools); never both. Neither: the folder's pool,
                        // as threads.create picks it
  model?: string
  effort?: EffortLevel
  permissionMode?: "full" | "ask" | "auto" // absent: the runner's
                        // defaults.permissionMode when it runs, else full
  defaultMode?: "full" | "ask" | "auto" | "plan" // set by the runner on a
                        // new-thread one with no permissionMode that runs
                        // here: the mode it inherits. Absent for another
                        // runner's, whose default isn't known here. An Ask or
                        // Auto thread raising a schedule's mode is checked
                        // against this; one not known counts as Ask for
                        // raising it and Full for what its runs reach.
                        // Never stored.
  paused: boolean
  createdAt: string
  updatedAt: string
  createdBy?: string    // the thread whose agent made it; absent for a person
  nextRunAt?: string    // absent while paused, or once a one-off has run
  finishedAt?: string   // a one-off that has run (kept for 7 days, then dropped)
  runs: number          // how many times it has sent its message
  lastRun?: {
    at: string
    outcome: "sent" | "skipped" | "failed"
    threadId?: string   // the thread it sent to or started
    note?: string       // why it was skipped or failed
  }
  runnerId?: string     // the runner it runs on (see Schedules, "Runners").
                        // Absent from a runner whose schedules are its own
                        // file: then it's that runner
  runnerName?: string   // that runner's name, as runners.list has it
  runnerIcon?: string   // and its icon (RunnerInfo.icon)
  runRequestedAt?: string // a schedules.run for it waits for its runner
}

// A runner Threadbear knows of, from the backend (runners.list).
type RunnerInfo = {
  id: string
  name: string          // "m5", "bruce": the Mac's hostname by default
  icon?: string         // an SF Symbol for its Mac: "laptopcomputer",
                        // "macmini", "macstudio", "macpro.gen3" or
                        // "desktopcomputer", from the model macOS names
                        // (runner/src/machine.ts), or sync.icon in
                        // runner.json. Absent from a runner before icons;
                        // a client draws a symbol it lacks as the desktop
  online: boolean       // heard from in the last 3 minutes
  lastSeenAt?: string
  self: boolean         // the runner answering
  // What its last heartbeat said, for the app's Runners panel. Absent from
  // an older runner.
  version?: string      // RUNNER_VERSION
  release?: string      // the release it runs (release.ts), when it runs one
  startedAt?: string    // when that runner process started
  draining?: boolean    // an old release finishing its threads in a handover
}

// The runner's settings, as the Settings window shows them. Everything here
// is kept in runner.json except the key, which only the runner ever reads.
type Settings = {
  defaultCwd: string    // where a new thread starts when it names no folder
  idleMinutes: number   // a CLI with no turn for this long is released
  maxLiveCLIs: number   // most CLIs kept live at once
  followMain: boolean   // build and restart onto main by itself; a change
                        // takes effect when the runner next restarts
  bulletReplies: boolean // a turn's reply is end_turn's bullets; false: the
                        // agent's own message (see "The summary")
  oneReply: boolean     // end_turn first, then the agent's message as the
                        // reply (see "Needs you", One reply); on by default
  labReview?: boolean   // review a code change on the other provider
                        // before the thread is done (Review by another
                        // lab); on unless runner.json has labReview: false.
                        // Absent from an older runner, where it was an
                        // experiment, so a client shows no switch
  labReviewers?: { provider: Provider, model?: string, effort?: EffortLevel }[]
                        // who reviews, in order (Settings > General > Code
                        // review > Every change): the first of another lab
                        // with a login that has room, on its model and
                        // effort when it names them. A provider may come
                        // more than once on different models.
                        // runner.json's labReviewers, else Codex then Claude.
                        // Absent from an older runner: no list to show
  labPanel?: { provider: Provider, model?: string, effort?: EffortLevel }[]
                        // the review panel (Code review > Big or risky
                        // changes), which reviews a big or risky change all
                        // at once (Review by another lab); [] for none.
                        // runner.json's labPanel, else the entries of an
                        // older runner.json's labReviewers ticked
                        // panel: true. Absent from an older runner, which
                        // sent those ticks in labReviewers instead
  labPanelLines?: number // lines of code that make a change big (150)
  keepAwake?: boolean   // keep the Mac out of idle sleep while threads
                        // work (keep-awake.ts); on by default, sent only by
                        // a runner on a Mac, so clients show no switch
                        // without it
  bringIn: number | "important" | "off" // a fork: how often a thread starts
                        // to bring in Mike's releases, in days (1 to 365;
                        // 5 by default), only for important ones, or never
                        // (runner.json releases.bringIn; "Mike's releases")
  spareWeek?: boolean   // a thread suggesting work when a login's week is
                        // about to go unused (runner/src/spare-week.ts);
                        // runner.json spareWeek, on unless false. Absent
                        // from an older runner: clients show no switch
  fullSync: boolean     // full sync, as runner.json's sync.full says; it
                        // takes effect when the runner next starts
                        // (docs/full-convex.md; `tb settings full on|off`)
  models: {
    pool: string | null      // the pool whose Claude logins answer small
                             // jobs; "claude" by default, null: none, so
                             // no titles or librarian
    privateFolders: string[] // folders (and everything under them) whose
                             // text is never sent; "~/" paths as written
  }
}
```

## Events

### Design reviews

`show_options` gives the calling thread a durable review of pictures,
videos and pages. It returns
promptly, with the review's id and the `review:<id>` link that opens it
from an ask or a message (see Needs you); the agent may finish its turn
while Mike reviews the options.
The app shows a compact card outside work groups. Opening it opens a
resizable, modeless window that steps through every shot of every option,
then shows the options side by side, with the options to tick, one reply
box and Send down the right; arrival never steals focus.

An option can have several shots (its overview, a state mid-interaction, a
detail) and a live `url`. Agents used to pass extra shots as options of
their own (A2, A3) that couldn't be picked; Mike also picked more than one
or none, and answered most reviews in the thread in his own words (4 Nov
2026), hence several picks, `none` and `reply`.

It's only for options that are seen: images, videos, page designs. A
thread put a research shortlist in one as a page of text per option, and
Mike found comparing words there pointless (20 Nov 2026), so the tool and
the instructions send options in words to the reply instead.

`recommended` is the agent's own pick, marked with a star and "Recommended" in the rail and
over its picture, worded as an asks card marks `suggested`. Both notes are
inline markdown. Mike, 7 Nov 2026: the note was drawn raw in grey, so
backticks showed, nothing stood out, and "I'd pick C" sat halfway through
a paragraph.

```ts
// pickedIds lists every pick in the review's option order, only when there
// are two or more; pickedId is always the first pick, for older clients.
// Clients send pickedIds (it wins over pickedId); a client that sends only
// pickedId still works. none: none of them will do, never with picks.
// images: pictures pasted into the reply, each placed by a [Picture N] in
// reply, as a message's are (see Reply pictures, below).
type ReviewDraft = { pickedId?: string, pickedIds?: string[], notes: Record<string, string>, reply?: string, images?: ImageRef[], none?: true }
// media: a video (video/mp4, video/quicktime) or an HTML page (text/html)
// the window plays or shows in place of image, which is then its still.
type ReviewShot = { title?: string, image: ImageRef, media?: ImageRef }
type DesignReview = {
  id: string
  title: string
  note?: string        // markdown (bold, code, links), drawn in the text colour
  recommended?: string // the option id the agent would pick: marked with a star and "Recommended", as on an asks card
  options: {
    id: string          // stable within this review
    title: string
    note?: string
    reference?: boolean // can have notes, cannot be picked
    image: ImageRef     // the first shot: a copy owned by the thread, never the source path
    shots?: ReviewShot[] // every shot in order, image first; only when more than one, the one has a title, or it has media
    url?: string        // http(s): where it runs live
  }[]
  status: "pending" | "answered" | "cancelled" | "superseded"
  revision: number     // optimistic concurrency for saves and submission
  createdAt: string
  updatedAt: string
  draft: ReviewDraft
  response?: ReviewDraft
  replyTurnId?: string
}
```

The following RPCs take full thread/review IDs. Unknown IDs are errors.

| method | params | result |
|---|---|---|
| `reviews.create` | `{ threadId, title, note?, options: { id, title, path?, shots?: { path, title? }[], url?, note?, reference? }[] }` | `{ review: DesignReview }` |
| `reviews.get` | `{ threadId, reviewId }` | `{ review: DesignReview }`; `reviewId` may be the start of one (8 or more characters) that names only it, among every review the thread has |
| `reviews.list` | `{ threadId }` | `{ reviews: DesignReview[] }` pending reviews only, oldest first |
| `reviews.save` | `{ threadId, reviewId, revision, draft: ReviewDraft }` | `{ review: DesignReview }` |
| `reviews.respond` | `{ threadId, reviewId, revision, draft: ReviewDraft }` | `{ review: DesignReview, turnId?: string }` |
| `reviews.cancel` | `{ threadId, reviewId, revision }` | `{ review: DesignReview }` |

Creation validates the whole request and imports supported files before
publishing the card. A shot's `path` is a picture (PNG, JPEG, GIF, WebP), a
video (MP4 or QuickTime, by its header) or a page (`.html`/`.htm`). Agents
had to hand Mike stills of clips that only made sense moving (6 Nov 2026).
A video or page is copied in as the shot's `media`, and its still, made by
Quick Look on a Mac or ffmpeg for a video elsewhere (a plain dark card when
neither can), is its `image`, which thumbnails and older clients show. A
page comes in a folder of its own with the files it names (`src`, `href`,
`url()`, a stylesheet's own) from its folder down, at most 100 files and
50 MB; never anything above its folder, nor other pages it links to. The
Mac window shows the page the way the side pane does: scripts off, nothing
loaded from outside, and Open in Browser for a page with scripts. A video
loops. On the stage it has controls and plays with sound; side by side
with the others in the grid it's muted. Paths can be absolute, home-relative or
relative to the thread's folder. An option's shots are `path` then
`shots`, or `shots` alone; it needs at least one. Limit: 12 options, 8
shots each and 40 in all, each image at most 25 MB, video 200 MB and page
5 MB (videos and pages 500 MB in all), nonempty unique option
IDs and titles, title/note at most 200/4000 characters, `url` http or https.
Draft notes are at most 4000 characters per option and the reply 8000;
unknown option IDs, picks of reference options and `none` with picks are
invalid. A response needs a pick, `none`, a reply, a picture or a nonblank note.
Saving an empty draft is allowed. The agent's message reads `Picked A.
<title>.` or `Picked A + D. <title> + <title>.`, or `Picked none of them.`,
then the reply as written, then any notes. With a pick, a last paragraph
names the pickable options passed over (`Passed over: B. <title>; C.
<title>.` and a fixed sentence, `PASSED_OVER_TAIL`), so the agent doesn't
later offer one as a new follow-up. The Mac, phone and GPUI apps read that
wording back for Mike's bubble (`ReviewAnswer`), leaving the passed-over
paragraph out, so change them with it.

Reply pictures: a picture pasted or dropped in the window's reply box is a
chip, as in the thread's box, imported with `media.import` and sent in the
draft's `images` with `[Picture N]` markers in `reply` (Mike, 17 Nov 2026:
the box was plain text, so a pasted screenshot went in as its file path).
At most 20. Save and respond take only pictures in the runner's `inbox/`
(what `media.import` made) or ones already kept with the review, never a
link, and copy each into `media/<thread>/reviews/<id>/reply/` under a name
from its contents, so a draft outlives the inbox's week, saving the same
picture again keeps one copy, and a retried answer naming the inbox copy
is the same answer. The saved draft names those copies, and the window
takes them in place of its own. Pictures alone are an answer. The agent's
message carries them as its `images`.

Every change persists a `review.updated` event with `{ review: DesignReview }`.
An option's `url` is an http or https page; the Mac app drops any other
(a `file:` URL, another app's link) as it decodes one, whatever runner
sent it, and Open live opens only a web page.
Its stable card ID is the review ID; later snapshots update that card in
place even when the original event is outside the loaded transcript page.
`ThreadSummary.pendingReviews?: number` counts pending reviews and makes
`needsYou` true even after mark-read, turn-end and runner restart. It does
not hold a CLI open or prevent an update. Cancelling closes the request
without sending an agent message. A message from Mike in the thread
(from the app or the phone, not one sent by the runner, a schedule or
another thread's agent) supersedes every pending review there: he often
answers in the thread instead of the window. Each becomes `superseded`,
read-only like a cancelled one, with no agent message. Closing a window only keeps the draft.
The thread header can open pending reviews from `reviews.list`, including
requests older than the transcript's loaded event page; Mike does not need
to scroll back through earlier turns to find what still needs an answer.

Save and submit reject a stale revision with `-32602`; the client reloads
and preserves its unsaved text for retry. Answered/cancelled reviews are
read-only. Retrying an identical response to an answered review returns
the original result and never sends twice; a different response is an
error. The runner durably queues the submitted reply with its review ID
and structured response, alongside readable text naming the review and
each option. An idle agent resumes; a busy one receives it after its turn.
The queue survives restart. The response and queue are persisted together
before acknowledging submission. `user.message` may include `reviewId`
and `reviewResponse: ReviewDraft`; these identify the review that prompted
the reply. The same fields accompany queued replies on disk.

An internal delivery marker is saved after the CLI's `session.send` accepts
the reply. A crash between that call and the marker may replay the reply
after restart (at-least-once dispatch). Repeated `reviews.respond` requests
with the same response never add another reply.

Both Claude and Codex receive `threadbear.show_options` through the shared
MCP tool definitions, bound to the calling thread. Its schema matches
`reviews.create` without `threadId`; it returns the review ID and explains
that the choice/notes will arrive as a later message. The existing URL
patch panels are independent of these review windows. Reviews take
pictures, videos and pages, with a live `url` per option opened in the
browser; overlays are deferred.

#### Reviews on the phone

Backend API 86 adds `phone:designReviews(token, threadId, reviewId?)` and
`phone:respondReview(token, threadId, reviewId, revision, draft)`. Both queue
commands on the owning runner. Without an id the first returns pending
review titles (`{ reviews: [{ id, title }], truncated? }`); with an id, or
the start of one as a `review:` link gives, it returns that review, pending
or not (`{ review }`). `phone:command` carries the result, as JSON text
for the phone to parse (a draft's notes are keyed by option id, which
Convex can't take as an object key). The runner must
be online to read or answer a review. Responses use `reviews.respond`,
including its revision checks and idempotent retry behavior.

What the phone gets of a review has no paths in it: each shot's still is
named by an opaque `src` (`review:<reviewId>:<sha256 of its path>`), and the
draft or response is only `pickedId`, `pickedIds`, `notes`, `reply` and
`none`. A draft's pasted pictures (`images`, paths on the Mac) stay there,
and an answer from the phone keeps them. The answer's `notes` go as a list,
`[{ id, text }]`, as an option's id can be any text and Convex refuses an
object key that isn't plain ASCII or starts with `$`; the runner rebuilds
the draft from those fields alone.

A review's stills go up only when the phone opens that review: the
runner queues them as the `designReviews` command with an id runs, as reply
pictures at seq 0 whose `src` and `path` are both the opaque source, and `phone:reviewImages(token,
threadId, sources)` follows them as they arrive (`phone:images` leaves them
out). Only a file in the review's own media folder that isn't a link
goes (a moved review's paths are the other runner's word). One over the
reply-picture limit (10 MB) or in a format the phone
doesn't take is shrunk to a JPEG first, and one that can't be sent at all
comes with `preview: false`, so the phone says so rather than waiting.

The phone's Reviews sheet opens from the pending-review button or a
`review:<id>` link. It shows reference and recommended options, each shot's
still, multiple picks, none, per-option notes and a reply. HTML and video
originals stay on the Mac; the phone labels their stills. Loading and
failed submissions keep the user's draft. A stale revision reloads the
review and requires another deliberate send. Older backends keep the
Mac-only explanation.

### Reply buttons

Standard since 11 Nov 2026 (it was the `replyButtons` experiment). Mike asked on 7 Nov 2026
for buttons partway through a long reply (the Daily brief's "Needs
attention" lines) that start a background thread with a brief the agent
wrote, or send a message to a thread that's already going, so he can set
jobs off as he reads without typing. He picked a tool that makes the
button over a link that carries the brief: the runner checks the folder,
login and target thread when the button is made, so a mistake reaches the
agent while it can still fix it, not Mike as a dead button the next
morning, and the brief lives in the thread rather than in the reply's
text.

The thread's agent calls `add_button`,
which stores a `ReplyButton` on the thread and returns its link,
`button:<id>`. The agent puts `[title](button:<id>)` in its reply where
it belongs; the apps draw that link as a button. A button the reply never
links isn't shown anywhere. Nothing runs until Mike presses it.

```ts
type ReplyButton = {
  id: string            // 8 lower-case letters and digits, unique in the thread
  title: string         // what the button says, at most 60 characters
  createdAt: string
  turnId?: string       // the turn that made it
  // Exactly one of start, send and panel.
  start?: {             // a new thread, as create_thread would make it
    text: string        // the brief, at most 20,000 characters
    title?: string
    cwd: string         // checked to be a folder when made
    accountId?: string  // checked to be a login when made
    poolId?: string     // checked to be a pool when made
    model?: string
    effort?: EffortLevel
    permissionMode: PermissionMode
    why?: string
  }
  send?: {              // a message to a thread of this runner's
    threadId: string    // checked to exist, and not to be this thread
    threadTitle: string // its title when made
    text: string        // at most 20,000 characters
  }
  panel?: {             // another folder's patch panel, opened beside this thread
    cwd: string         // the folder, checked when made
    panelId: string     // its web panel's id there, checked when made
    title: string       // its title then: "YouTube"
  }
  pressed?: { at: string, threadId: string } // the thread it started, or the one it messaged; a panel button's own thread, at its last press
  failed?: { at: string, error: string }     // the last press failed; it can be pressed again
}
```

| method | params | result |
|---|---|---|
| `buttons.press` | `{ threadId, buttonId }` | `{ button: ReplyButton }` Starts the thread or sends the message, once. A button already pressed returns as it is, with nothing run again, so a dropped reply or a second click (or a press from the phone and the Mac) never fires twice. A press that fails (the folder has gone, the target thread was deleted) is saved as `failed`, and the error comes back as `-32602`. A panel button is the exception: every press opens its panel again (below) |
| `buttons.list` | `{ threadId }` | `{ buttons: ReplyButton[] }` every button the thread has, oldest first |

**Panel buttons.** Mike asked on 18 Nov 2026 for the Daily brief's "Go
through comments" to open the YouTube patch's panel (from
`yt-channel-manager`) rather than start a thread, as he'd write his
comment replies there. A patch's panels only show for threads in its
folder, so `add_button`'s `panel: { folder, panel }` names a folder and one
of its web panels, by id or title, found as a thread there would have
them (a list panel, which the runner renders for a thread in that folder,
is refused). Pressing it adds that panel to the pressing thread's
`panels`, from then on, and asks for it to be shown as `show_panel` does
(a `panelRequest`), on every press: it opens a panel rather than doing a
job, so it's never spent, and the agent hears nothing of it. The panel's
`badge` and `summary` run in its folder whenever the thread's patches are
read, as for that folder's own threads, which is what starts a patch's
server (the YouTube patch's badge starts its page's). Its `id` is
`<panelId>@<8 hex of its folder's hash>` and it has `from`, its folder,
so nothing takes the thread for one of that folder's (the YouTube page
lists the threads that have its panel as ones to ask in). Its url's
`{threadId}` is left empty, for the same reason: the page sees no thread
of its own, and the YouTube page then offers its recent threads and New
thread for Ask Claude. A thread's newest press of each panel counts, so
a brief that makes the same button every day still has one panel. A
folder that has gone by the press fails it; a panel that isn't there
once the patches are read again (its patch broke, or its `when` hid it)
is saved as `failed` after the press. Only this runner's apps show it: the
phone and the website get start and send buttons only, so a panel
button's link is drawn there as its words.

Every change persists a `button.updated` event with `{ button }`; clients
keep the latest per id, as for reviews, and redraw any link to it. A
press marks the started thread as started by this thread (`startedBy`
`{ kind: "thread", label: "Button" }`) and its first message, or the message
sent, begins with the usual `[Sent by the agent in the thread ...]` line,
as the agent wrote the words and Mike only chose to send them.

The thread whose reply had the button hears of the press before Mike's
next message to it: a line from Threadbear naming each button pressed
since, the thread it started or messaged and the start of what it sent,
so its agent doesn't send the same job again (on 8 Nov 2026 the Daily
brief did, after Mike pressed RSVP yes and then said go ahead in his
reply). The line is kept on the thread (`presses` in thread.json, the
last 20) from the press, so it outlives the button. Read from disk (a
moved thread's thread.json is the old runner's), only well-formed notes
are kept, at most 220, each line at most 2,000 characters. Every list and
object in a record that the runner walks is put in the shape it expects
as it's read (`normaliseRecord` in store.ts: a `queue` that isn't a list
is empty, entries of the wrong kind go, a wait needs a thread id), a
record whose folder isn't a string is rebuilt, and every step of a start
that goes through the threads (recovery, summaries, stopped work, waits,
owed reviews) takes them one at a time: a thread that throws is said in a
notice and left as it is, rather than stopping the runner. A turn that doesn't
complete (a failure, Stop, a restart part way) hears it again, so does a
fresh session that replays the message, and so does an edit back past
the message that carried it. A run's press already tells the agent how
its command went, so it isn't in that line.

Safety. Only a thread's own agent can make its buttons: `add_button` is
bound to the calling thread like the other threadbear tools, and there's
no RPC that makes one. Pressing (Mike's click on the Mac, phone or
website) is the only thing that runs one. A thread that isn't in full
access can't make a button for more than it has: a new thread's
`permissionMode` defaults to the maker's and can't be above it, and a
message to a thread with more access is refused (send_message, which
asks first, is for that). A thread keeps its last 200 buttons.

Run on the card (asks carrying a `run` command with a Run button) was
taken out on 14 Nov 2026. `end_turn` ignores an ask's `run`, a button left
over from it (one with `run` and neither `start` nor `send`) refuses a
press, and clients ignore `run` on an ask. Backend API 71 still lets an
ask carry it, for rows written then.

On the phone and the website (Sync, backend API 59), pressing calls
`phone:press({ threadId, buttonId })`, which queues a `press` command with
`{ buttonId }` for the thread's runner; the runner calls `buttons.press`
and finishes the command with the thread it started or messaged as
`resultThreadId`, so `phone:command` hands the phone its id to open.
Each mirrored assistant message carries the state of the buttons its text
links, in the order it links them (`buttons?: { id, title, kind: "start" |
"send", target?: string, pressedThreadId?: string, failed?: string }[]`;
`target` is the new thread's folder name or the messaged thread's title,
and never the brief or message itself). A `button.updated` that presses or
fails a button sends the row that links it again (found among the thread's
recent events after a restart), and the backend changes only its
`buttons`. A link whose id the row doesn't carry is drawn as its title. A
shared page draws every button link as its title: whoever it's shared
with can't press Mike's buttons, and the share query doesn't return
`buttons`. The phone draws the buttons a line ends with as real buttons
after its words, and one partway through a line as a link that presses it.

Every persisted event has an envelope:

```ts
type Event = {
  seq: number           // 1, 2, 3 ... per thread, no gaps among persisted events
  ts: string
  threadId: string
  turnId?: string
  type: string
  // ...type-specific fields below
}
```

Persisted event types (stored in `events.ndjson`, returned by `threads.events`):

| type | fields |
|---|---|
| `user.message` | `text`, `images: ImageRef[]`, `answers?: AskAnswer[]` (the open card's asks it answers, as `threads.send` gave them: for showing, the agent only gets `text`), `origin?: "runner" \| "schedule" \| "phone"` (`runner` when the runner sent the message by itself, such as the resume after a restart; `schedule` when a schedule sent it, with `scheduleId`; `phone` when it came from the phone through the Convex mirror (Sync), and the agent then gets it after a line saying so and whether the user is at the Mac, though `text` keeps what was typed; absent for anything a person or client sent), `wakeReason?: string` (only with `origin: "runner"`: what happened, in a few words, such as "The Threadbear GPUI app restarted onto daabd88f7"; a turn the runner's message started gets the same "14 h later" divider as one background work woke, saying this, or "Threadbear woke it" without one, unless a "Woke up" note already said so), `scheduleId?`, `editOf?: number` (the seq of the message this one replaced, see Editing a message) |
| `assistant.text` | `itemId`, `text` (complete markdown for that block), `summary?: true` (the turn's summary, written by the runner from `end_turn`; see "Needs you"), `givesWay?: true` (on a summary, with bullet replies off: see "The summary"), `narration?: true` (Claude sent this as a narration block, whose text reaches the runner only as a short summary of what the agent wrote, not its words: see Transient events), `final?: true` (with one reply, the agent's message after `end_turn`, the turn's reply: see "Needs you", One reply). A later `assistant.text` with the same `itemId` replaces the earlier one where it stands |
| `reasoning` | `itemId`, `text` (summary) |
| `tool.call` | `itemId`, `name` (raw tool name), `kind` (`command` \| `read` \| `edit` \| `write` \| `search` \| `web` \| `mcp` \| `task` \| `todo` \| `image` \| `other`; `image` is image generation), `title` (one line, e.g. "npm test" or "Edit src/a.ts"), `input` (object, large strings truncated to 16 KB) |
| `tool.result` | `itemId` (matches the call), `ok`, `text` (truncated to 64 KB), `truncated`, `blobPath?`, `images: ImageRef[]` |
| `edit.diff` | `itemId`, `path`, `hunks: {oldStart, oldLines, newStart, newLines, lines: string[]}[]` (lines start with " ", "-" or "+"); sent after `tool.call` for Edit/MultiEdit/Write when the runner can compute it. One event per file: a tool that changes several files (a Codex patch) has one per path. A later `edit.diff` with the same `itemId` and `path` replaces that file's diff; a new path adds one |
| `approval.requested` | `approvalId`, `itemId?` (absent for a subagent's tools, which have no `tool.call`), `name`, `title`, `input` (a command, and every argument of an MCP tool or a file edit, whole: a call with one longer than 16 KB is refused with no card; other strings cut as in `tool.call`), `options: ("allow" \| "allowAlways" \| "deny")[]`, `reason?` (why it's asking, when Claude's CLI says: Auto's safety check couldn't clear the call, a rule or a hook asks; never the permission mode itself. Clients show it under the title. A call the CLI refuses without a card, such as one Auto's check stops, is a `system.note` saying why, when it gives a reason). A subagent's card (no `itemId`) needs no turn: it can come with no `turnId`, and it outlives the turn it came in ("A subagent's card") |
| `question.requested` | `approvalId`, `itemId?` (absent for a subagent's), `questions: {question, header?, multiSelect, options: {label, description?}[]}[]` |
| `secret.requested` | `approvalId`, `itemId?`, `label`, `reason`, `placeholder?`: an agent's `ask_secret` (Secrets). Answered with `secrets.answer`, never `approvals.respond` |
| `approval.queued` | `approvalId`, `calls: {itemId, name, title, input}[]`: the agent's other tool calls from the same reply that are waiting behind this card and expected to ask too, in order, each with its input as a card would show it. A later one replaces the list (it grows as more calls stream in). A client that doesn't know it shows the card on its own, and each queued call asks with a card of its own later ("Queued calls") |
| `approval.resolved` | `approvalId`, `decision` (`allow` \| `allowAlways` \| `deny` \| `answered` \| `expired`), `message?` |
| `plan.updated` | `entries: {text, status: "pending" \| "in_progress" \| "completed"}[]` |
| `plan.proposed` | `itemId`, `text` (Markdown): a "Plan first" plan waiting for Mike (see "Plan first") |
| `plan.resolved` | `itemId`, `decision` (`go` \| `revise`): it was approved, or sent back for another go |
| `turn.started` | `turnId`, `wokeBy?: {kind, description}[]`. A turn the agent starts by itself (a background task finished) has no `user.message` before it. `wokeBy` is on such a turn when background work finishing started it: each task that had finished since the last turn, `kind` as in `BackgroundTask` (`agent` \| `shell` \| `monitor` \| `other`), its `description` possibly empty. Clients mark the time between that turn and the one before it in the transcript (a "6 min later" divider, Mike 3 Nov). A `user.message` after `turn.started` was sent while the turn ran and went into it |
| `turn.completed` | `turnId`, `outcome` (`completed` \| `interrupted` \| `failed`), `durationMs`, `costUsd?` (Codex turns have none), `usage?` (Claude: `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}`; Codex: `{inputTokens, cachedInputTokens, cacheWriteTokens?, outputTokens, reasoningTokens}`), `error?`, `errorKind?` (`usageLimit` \| `contextWindow` \| `auth` \| `network`, when a failed turn's cause is known, so a client can offer the fix without reading `error`), `needs?` (`you` \| `nothing`), `asks?: Ask[]`, `next?: string[]` (with `nothing`: suggested follow-ups), `needsFrom?` (`tool` \| `text`): what a completed turn said it needs from Mike (Needs you), `review?: LabReviewLedger` (on the turn that answered a review by another lab's findings: see that) |
| `asks.ticked` | `asksSeq`, `ticked: number[]` (indexes into that turn's `asks`, the whole set now ticked). Outside any turn. The latest one for an `asksSeq` is that card's ticks |
| `system.note` | `text` (e.g. "Resumed session", "Compacted the conversation", "Patch reseed added: action Reseed dev DB."), `wake?: true` on a background task's notification that went into the running turn, which the agent reads at its next step (see "Once a turn, or once a message"), `login?: true` on a note about the thread's login running out: its move to another one, its wait for room, or that wait being called off (Pools, "Moves in the transcript"), `savedMessage?: true` when an early Stop saved a message for the next send. Login and saved-message notes go up to the backend (Sync, "Messages"), so other Macs, the phone and the website show them |
| `error` | `message` |
| `action.run` | `actionId`, `patch`, `title`, `command`, `ok`, `exitCode?`, `text` (what it printed, truncated to 64 KB), `truncated`, `durationMs`, `trigger?` (`"turn.end"` when a hook ran it, `"worktree.setup"` for a new worktree's `setup`, `"worktree.teardown"` for an archived thread's worktree `teardown` (see Worktrees); absent for a chip or `tb run`). A command that `actions.run` or a hook ran; outside any turn unless one was running, in which case it carries that `turnId` |
| `thread.rewound` | `fromSeq`, `toSeq`, `files: { undone: string[], failed: { path, reason }[], how: "checkpoint" \| "diffs" \| "none" }`. Mike edited the message at `fromSeq` (see Editing a message): every event from `fromSeq` to `toSeq` (inclusive, always this event's `seq` - 1) is gone from the conversation, and clients hide them. Outside any turn. The edited message comes next, as a `user.message` with `editOf: fromSeq` |

Transient events are only sent to subscribers, never persisted, and carry
`seq` of the last persisted event (they don't consume a number):

| type | fields |
|---|---|
| `assistant.text.delta` | `itemId`, `text` (append) |
| `reasoning.delta` | `itemId`, `text` (append) |
| `tool.output.delta` | `itemId`, `text` (append, for long-running commands if available) |

When an item completes, its persisted event (`assistant.text`, `reasoning`)
replaces whatever the deltas built up. That can be of the other kind: Claude
at times sends its reply as a thinking block signed as narration, which
streams as `reasoning.delta` and lands as `assistant.text` with the same
`itemId` (it is the reply, so end_turn counts it). A client lets the text
take the streaming reasoning row's place.

A narration block's text is not the agent's words: with summarised
thinking (the only kind the CLI offers besides none) the API sends a
short summary of it, in the agent's voice ("I've laid out the full
setup steps..."), and the words themselves never reach the runner. On
29 Oct 2026 a numbered walkthrough reached Mike as one such paragraph,
twice (thread 66935d23). So that event carries `narration: true`. An
`end_turn` with no summary bullets, whose turn replied only in
narration, is accepted, and its
result asks for the whole message again as ordinary text with nothing
after it (a text block followed by no tool call is never narration);
the runner keeps that text, which it otherwise drops after an accepted
`end_turn`, and persists it with the summary's `itemId` and no
`narration`, so it takes the summary's place. Readers that list a
thread's messages keep only the last `assistant.text` of an `itemId`.
The Convex mirror keys messages by seq, so the phone and website show
the summary and then the reply.

## Requests (app to runner)

| method | params | result |
|---|---|---|
| `hello` | `{ client: string, version: string, build?: { commit, short, tree }, pid?: number }` (`build`: the Mac apps' own builds, see App restarts; a draining runner's link to the primary says `client: "threadbear-drain"` with its `pid`, for the log) | `{ runnerVersion, protocol: 1, accounts: Account[], providers?: ProviderInfo[], pools?: Pool[], defaults: { cwd, accountId, poolId?, model?, models?: { claude?, codex? }, efforts?: { claude?: EffortLevel, codex?: EffortLevel }, permissionMode?: "full" \| "ask" \| "auto" }, clis?: CliStatus[], updates?: RunnerUpdates, experiments?: string[] }`. `providers` is what each provider this runner knows is called and can do, in its own order (`ProviderInfo` above; absent from older runners, when a client uses what it knows of Claude and Codex). `experiments` is the ids of the experiments on for this runner (docs/experiments.md), read at each `hello`, so the app shows what belongs to one (the Projects page's decisions for `projectDecisions`) from its next connect. `updates` is under Runner updates; `pools` and `defaults.poolId` under Pools. `defaults.accountId` is the account a `threads.create` with no `accountId` uses: the one with the most room among the last-used account's provider (skipping blocked ones, ones under 1% and ones with a note), worked out again as usage changes; a client keeps its own copy of the rule rather than asking again. `defaults.models[provider]` is the model a new thread on that provider gets when it names none (`runner.json`'s `defaults.models`; a dev runner sets the cheapest); `defaults.model` is the same for Claude, kept for older apps. Absent means the account's own default (`accounts[].defaultModel` names it, when known). `defaults.efforts[provider]` likewise for effort; absent means the model's own level. `defaults.permissionMode` is the mode a `threads.create` with none starts on, and the one the app's new-thread composer starts on and goes back to after each send (`runner.json`'s `defaults.permissionMode`, read at startup; `"plan"` or anything else there is ignored). Absent means `"full"`: setup writes `"auto"` into the `runner.json` it makes for a new install, and an install from before has none. A client that doesn't know the runner's (an older runner, or another runner reached through the backend) starts on `"full"`. `runnerVersion` is `<package version>+<release id>` when the runner runs from a release, else `<package version>+source` `client` is `threadbear-mac` for the Swift app and `threadbear-desktop` for the GPUI one; either counts as the app being open (the GPUI one not for a browser panel, which only the Swift app has) |
| `threads.list` | `{ include?: ("inbox" \| "snoozed" \| "archived")[], ids?: string[] }` (default `["inbox"]`; a value the runner doesn't know is left out; `ids` keeps only those threads, unknown ones left out; an older runner ignores it, so pick yours out of the answer) | `{ threads: ThreadSummary[] }` newest activity first |
| `threads.search` | `{ query: string, limit?: number }` | `{ threads: ThreadSummary[] }` matches title, preview and `keywords` across all threads, archived included (Search) |
| `threads.create` | `{ text: string, images?: ImageRef[], cwd?: string, accountId?: string, poolId?: string, model?: string, effort?: EffortLevel, permissionMode?: "full" \| "ask", title?: string, worktree?: boolean, startedBy?: { kind, label, icon?, threadId?, why? }, detached?: true, projectIds?: string[], serviceId?: string, warmId?: string }` | `{ thread: ThreadSummary }` (the first turn starts straight away). `warmId` is one `threads.warm` gave this connection: the thread is made under it, and takes the CLI started for it when its settings still match (see Warm start below). `serviceId` starts it on a virtual runner instead (Virtual runners, "Starting from the Mac"). `confined: true` is refused (see Sandboxed threads (taken out)). `projectIds` (New Thread on a project's page) puts it in those projects before its first turn, pinned as Mike's, so that turn already has their brief; an unknown project is `-32602` and makes no thread. In a repo that asks for worktrees (see Worktrees) the thread gets one of its own before its first turn; `worktree: false` starts it in the folder as it is. The thread's `provider` is its account's. With no `model`, the thread gets `defaults.models[provider]` from `hello`, or `defaults.model` for Claude, or else the account's own default. With no `effort`, `defaults.efforts[provider]`, or else the model's own level. With no `permissionMode`, `defaults.permissionMode`, or else `"full"`; the runner's own threads (bringing in releases, fixing a failed update, a note about this Mac) always name `"full"`. See "Models and effort across providers" |
| `cloudTokens.make`, `cloudTokens.set`, `cloudTokens.useMac`, `cloudTokens.list` | `{ login }`; `{ login, token }`; `{ login }`; `{}` | A virtual runner's cloud token for a Claude login (Virtual runners, "Cloud tokens on the Mac"): made with `claude setup-token` here (up to 10 minutes, waiting on Mike in the browser), pasted, or this Mac's year-long token for that login. `{}` once set; `list` answers `{ tokens: { login, madeAt, setAt, state }[] }`, never a token |
| `threads.samples` | `{ cwd: string, remove?: boolean }` | `{ threads: ThreadSummary[] }`. The app's first-run tour's sample threads (`runner/src/samples.ts`): made up exchanges written as finished turns with no CLI, in `cwd` (the app's `~/ThreadbearThreads/Welcome`, where it writes an example patch), with `sample: true`; the first needs you, with a card of asks, and one is left unread. Asking again deletes any there are and makes them afresh (writing the patch again if it's gone, and trusting it as written). `remove: true` deletes them all, archived and hibernating ones too, and returns none. `threads.send` to a sample is `-32602` |
| `threads.send` | `{ threadId, text, images?: ImageRef[], answers?: AskAnswer[], origin?: "phone", runnerId?: string \| null }` | `{ turnId }`. `runnerId` is the runner the client shows the thread on (`null` for this Mac's own): given, the primary refuses the message with `-32031` when it would reach any other runner (a thread still on the runner it's moving from, say), rather than passing it on; absent, it's routed as before, except that a message for another runner's thread is refused the same way while this runner knows of a move of it under way (an older app may have shown it as already moved). `text` can place the `images` among its words with `[Picture N]` markers (Pictures in a message). `origin: "phone"` is only for a phone command the primary passes on to a draining runner (Sync, "Commands"), so the message keeps its origin there; any other `origin` is `-32602`. If a turn is running and its CLI is live, the message goes into that turn straight away (a `user.message` under the running `turnId`, which is returned): the agent takes it at its next step, or right after its reply if that was already finishing, and the turn doesn't complete until it has been answered. If the thread was moved to another login (usually another provider) during the running turn, a message from Mike (or the phone) doesn't steer into the old CLI: the turn is stopped (`system.note` "Stopped here so <model> can take over.") and the message starts the next turn on the new login, with the handoff, as T3 Code does. If the agent is waiting on a card for its own tool call (an approval or a question, with an `itemId`), a message from Mike declines that card first (`approval.resolved` with `deny` and a `message` telling the agent he wrote instead), as the CLI reads nothing else until the card is answered; a background subagent's card is left open. Otherwise (the CLI is still starting or leaving, messages are already waiting, a move or fresh CLI is due on the next turn, Stop has been pressed, or the turn was opened only for a card) the message is queued and starts its own turn when the running one ends |
| `threads.interrupt` | `{ threadId }` | `{}`. Stop ends the turn. Claude reports which user inputs it queued, started and cancelled. An input it never started is saved, including pictures, with a `system.note`; one it started is a deliberate cancel, even at zero tokens. With no receipt support, the fallback saves only a turn with no model output and zero input/output tokens, or one whose CLI never became ready. Saved inputs persist across restarts and precede the next ordinary user message in one model input, with pictures renumbered. Stop alone never retries them. `/clear` discards them; other slash commands and scheduled messages leave them saved. Editing a message discards saved rows in the cut history, and restores earlier saved rows when the edit cuts the input that carried them. A move to another runner drops automatic replay state (the original messages stay in its history). Missing pictures are marked unavailable; recovery only reads pictures inside this thread's own media folder |
| `threads.edit` | `{ threadId, seq, text, images?: ImageRef[], stopBackground?: boolean, runnerId?: string \| null }` | `{ turnId, rewound: { seq, fromSeq, toSeq, files } }`. `runnerId` as for `threads.send`. Replaces the message at `seq` and carries on from there (see Editing a message): stops any turn, cuts the conversation back to just before it, undoes the agent's file changes since, and sends `text` as a new turn. Answers once the new turn has started, which can take a few seconds. `-32602` with the reason when the message can't be edited; `-32020` while another edit of the thread is under way or the runner is handing over; `-32050` while the thread has background work running and `stopBackground` isn't `true` (see Editing a message) |
| `threads.update` | `{ threadId, title?, titleBy?: "mike" \| "agent", cwd?, accountId?, poolId?: string \| null, provider?: Provider, byAgent?: boolean, model?: string \| null, effort?: EffortLevel \| null, permissionMode?, snoozedUntil?: string \| null, archived?: boolean, archivedBy?: "mike" \| "agent" \| "threadbear", verdict?: "worked" \| "didntWork" \| "notNeeded" \| "didntNeedToSee" \| "gladISaw" \| "notSure", starred?: boolean, carryOnAtReset?: boolean, carryOn?: boolean, detached?: boolean }` | `{ thread: ThreadSummary }`. `detached` takes a thread out from under the thread that started it in the sidebar, or (`false`) puts it back (Nested threads). `carryOn` with an `accountId` on a thread whose last turn stopped at its login's limit carries on there at once with the runner's own carry-on message, rather than waiting for one from Mike (the limit box's Continue now on, since 12 Nov 2026); otherwise it's ignored. Since 13 Nov 2026 any move to another login (`accountId` or `poolId`) on an idle thread whose last turn stopped at a limit carries on the same way without `carryOn`, unless `carryOnAtReset` is `false` or the call is an agent's (`byAgent: true`, which the thread-key gate, `update_thread` and `move_thread` set, as the thread may have more access than the agent); a pool move picks a login of the provider it names (`provider`, which only goes with `poolId`: the menu's column), else of the named `model`'s, else of the thread's own, even when the thread's current login is in that pool (with none of that provider's logins free, the pool's usual pick, which may be the other provider's); an idle move with nothing to carry on gets a `system.note` ("<model> takes over from your next message."). `archivedBy` and `verdict` go with `archived: true`; see "Who archived a thread". `starred` sets or clears `starredAt`; starring a thread that's already starred keeps its place, and neither stops a turn. A `title` is Mike's unless `titleBy` is `"agent"` (the `update_thread` tool, unless the agent says Mike asked for it). Once Mike has named a thread, an agent's different title is `-32602` and nothing in the call changes, and no model title replaces it. `snoozedUntil` is an ISO time, or `"restart"` for until the runner next starts (any start: a planned restart, a crash, a reboot), when the thread wakes before the restart's resume is sent, so a thread put away while its own restart waited is still carried on. `"release"` is the same but only a start (or taking it over from a draining runner) on another release than this runner's wakes it, so a crash or a restart on the same build leaves it asleep (`snoozedUntilRelease`); a runner from a source checkout has no release to tell apart, so there it is `"restart"`. `update_thread`, `end_turn`'s `snooze` and `tb snooze` take it too. Snoozing or archiving releases the CLI (and archives a Codex thread in Codex too). Changing account or cwd takes effect on the next turn; an account change during a turn says so in a `system.note` ("<model> takes over from your next message, which stops this turn."), see `threads.send`. A model or effort change reaches a live Claude CLI straight away (`null` goes back to the default); on Codex it applies from the next turn, with a `system.note` if a turn is running. A folder change on the same Claude account copies the native session's transcript to the new folder and resumes it; on the same Codex account the session carries on in the new folder from the next turn. Otherwise (or if that fails) it starts a new native session with a handoff note: the thread so far under a 16,000-character budget (runner/src/handoff-history.ts, after T3 Code's): messages, tool calls with a little of their output, edited files and errors; the last user message, the last reply and the first message first, then newest to oldest, with gaps marked and a pointer to `read_thread` for the rest. An account of the other provider switches `provider`, resets `model` and `effort` to that provider's defaults unless the same call sets them, and clears the thread's "Always allow" rules. `model` and `effort` are checked as in "Models and effort across providers". `accountId` pins the thread to that login (clearing `poolId`). `poolId: null` pins it to its current login; a pool id puts it in that pool, and moves it onto one of the pool's logins at once (from the next turn) if its current one isn't in it; an unknown one is `-32602`. A move from one Claude login to another copies the session's transcript into the new login's config folder and resumes it there, as a folder move does |
| `threads.retitle` | `{ dryRun?: boolean, threadIds?: string[] }` | `{ threads: { threadId, from: string, to?: string, reason?: string }[] }`. Gives a model title to every thread, archived and snoozed included, whose title is still its first message's first line and that nobody has named (`titleSet`); see "Titles" under "Settings and models". One entry per such thread: `to` when it was renamed, `reason` when it wasn't (no key, private folder, over budget, renamed meanwhile). With `threadIds`, those threads whatever their title (a poor model title can be asked for again), still never one named by hand. The model also gets the start of the thread's first reply. `dryRun` lists them without asking the model (`tb retitle`) |
| `threads.delete` | `{ threadId }` | `{}`. Stops the thread's CLI and moves its folder to `trash/` in the data dir (a Codex thread is archived in Codex too). Every client gets `thread.deleted` |
| `threads.events` | `{ threadId, afterSeq?: number, beforeSeq?: number, limit?: number }` (default: the newest 500) | `{ events: Event[], firstSeq, lastSeq, inProgress: { itemId, type: "assistant.text" \| "reasoning", text }[] }` |
| `threads.heldBody` | `{ threadId, seq }` | `{ state }`. Another runner's thread only: one tool's output from the backend (see "Other runners' threads through the backend") |
| `threads.subscribe` | `{ threadId, afterSeq?: number, relaySeen?: [number, number][] }` | `{ events: Event[], inProgress: { itemId, type, text }[] }` (everything after `afterSeq`, and the text streamed so far for items still streaming), then pushes `thread.event` notifications. Deltas pushed after the reply carry on from `inProgress` |
| `threads.unsubscribe` | `{ threadId }` | `{}` |
| `threads.subagent` | `{ threadId, subagentId }` | `{ subagent?: Subagent, events: Event[] }`: what the sub-agent has done so far, read from the CLI's own record of it, as events (`user.message` for its brief, then `assistant.text`, `reasoning`, `tool.call`, `tool.result`, `edit.diff`) numbered from 1, with no `turnId`. Read again for more while it runs: thread.updated says when it has done something. `subagent` is absent once the thread's list has dropped it. `-32006` when there's no record of it (an older thread, or the CLI cleaned it up) |
| `threads.markSeen` | `{ threadId, seq }` | `{ thread: ThreadSummary }` |
| `threads.tickAsk` | `{ threadId, asksSeq, index, ticked: boolean }` | `{ thread: ThreadSummary }`. Ticks or unticks one of the open card's asks (Needs you), with an `asks.ticked` event. Sends nothing to the agent. `-32602` when `asksSeq` isn't the open card's or `index` is out of range |
| `threads.share` | `{ threadId, access: "off" \| "link", newLink?: boolean }` | `{ thread: ThreadSummary }`. Whether anyone with the link can read the thread on the website (see Sharing). `newLink` makes a fresh slug, which stops the old link. Another access is `-32602` |
| `approvals.respond` | `{ threadId, approvalId, decision: "allow" \| "allowAlways" \| "deny" \| "answered", message?: string, answers?: Record<string, string>, queued?: Record<string, "allow" \| "deny"> }` | `{}`. `queued` answers calls from the card's `approval.queued` list, by `itemId`, in the same click ("Queued calls"); ids not on the list are ignored, as is the whole of it from the phone or another Mac's view (`remote`). `allowAlways` on a card that didn't offer it counts as `allow`. `allowAlways` allows matching requests for the rest of this thread only; it never changes the thread's permission mode or saves anything in the project. With `answered`, the app sends the chosen answers in one line as `message` too: the runner keeps it in `approval.resolved` (only `answers` goes to the CLI), so the transcript can show what was chosen |
| `plans.approve` | `{ threadId, itemId }` | `{}`. Go ahead on a waiting plan (see "Plan first"); `-32602` if that plan isn't waiting |
| `secrets.answer` | `{ threadId, approvalId, secret?: string, decline?: true }` | `{}`. Answers a `secret.requested` card (Secrets). The runner never logs, emits or mirrors `secret` |
| `media.import` | `{ path: string }` | `{ image: ImageRef }` copies a file into `inbox/` and reads its size; HEIC becomes JPEG and TIFF or BMP becomes PNG |
| `patches.trust` | `{ threadId, files: { file, hash }[] }` | `{ trusted: string[] }`. Trusts those versions of the thread's waiting patch files (each a `file` its `patches` lists with `untrusted`, and the `hash` given there), then every thread's patches are read again, so the answer comes once they have been. The `claude` entry's file trusts the folder's Claude Code settings the same way. `-32602` for a file the thread isn't waiting on, or one whose hash has moved on since (look again). See "Trusting a folder's patches" |
| `actions.run` | `{ threadId, actionId }` | For a prompt action, `{ turnId }`: its prompt was sent as a message (as `threads.send`). For a url action (only an older client calls it for one), `{ ok: true, durationMs }` once the page is opened on the runner's Mac, with nothing in the transcript. For a command action, `{ ok, exitCode?, durationMs, seq }` once the command has finished, with its output in the transcript as the `action.run` event at `seq`. The command runs in the thread's folder through a login shell with the thread's variables (`THREADBEAR_THREAD_ID` and the rest) and is stopped after 10 minutes. `-32602` for an action the thread doesn't have, `-32020` while the same action is still running |
| `panels.render` | `{ threadId, panelId }` | `{ image?: ImageRef, items?: PanelItem[], note?: string }` draws an `image` panel or fills a `list` panel now. For `xcode.simulator`, a screenshot of the booted simulator (`xcrun simctl io booted screenshot`), written to the same file each time under the thread's `panels/`; with no device booted (or another failure) there's only `note`. For a `list` panel, the rows its patch's `items` function returned (at most 200), or `note` with the error when it threw or took over 20 seconds. Slow: it waits for the screenshot or the function. `-32602` for a panel the thread doesn't have |
| `panels.toggle` | `{ threadId, panelId, toggleId, on }` | `{ items?: PanelItem[], note?: string }`. A list panel row's switch was pressed: calls the `toggle` function of the panel's patch with `{ id: toggleId, on }` and the same context as `items`, then fills the panel again and answers as `panels.render` does, so the row shows what the patch now says. A throw or a call over 20 seconds is `-32000` with its first line ("Couldn't switch it: ..."). `-32602` for a list panel the thread doesn't have, one whose patch has no `toggle` function, or an `on` that isn't a boolean. The app shows the new state at once, takes no more presses of that switch until the answer, and puts it back if the call fails |
| `panels.convexDeployments` | `{ threadId, panelId, refresh?: boolean }` | `{ deployments: { deployment, deploymentUrl, label }[], note?: string }`. The configured cloud deployment and the project's Development and Production deployments, resolved through the runner's own Convex CLI, run in the project's folder, with read-only queries of `process.env.CONVEX_CLOUD_URL`. Duplicate names are combined; `note` explains unavailable choices. Cached for one minute; `refresh` bypasses the cache. Makes no deploy keys and changes no project settings. `-32602` for a missing or non-cloud panel |
| `panels.convexKey` | `{ threadId, panelId, deployment?: string, renew?: boolean }` | `{ deployment, deploymentUrl, adminKey }`, a deploy key for a panel with `convex`, for Convex's embedded dashboard. `deployment` defaults to the panel's configured deployment; any other name must be one returned by `panels.convexDeployments` for this panel's project. The runner makes it the first time (`convex deployment token create` in the project's folder, with the runner's own Convex CLI, so an older `convex` package in the project doesn't matter, on Mike's Convex CLI login) and keeps it in `secrets/convex-panels/<deployment>.json`; `renew` deletes that one from Convex and makes a fresh one. A kept key is first checked with the deployment's `/api/check_admin_key` (only at its own `<name>[.<region>].convex.cloud` address), and one Convex says no to (revoked) is replaced the same way; an unclear answer keeps it. Slow the first time. `-32602` for a panel the thread doesn't have or one without `convex`; `-32040` when the runner's Convex CLI isn't signed in (or its login expired), `-32041` when its login can't reach the deployment, otherwise `-32000` with the CLI's message, each in plain words |
| `panels.convexLogin` | `{ threadId, panelId, check?: boolean, force?: boolean }` | `{ state: "idle" \| "waiting" \| "done" \| "failed", url?, code?, message? }`. Signs the runner's Convex CLI in (`convex login --no-open --login-flow poll`), for a panel that got `-32040` (or `-32041`, with `force`, to switch accounts). Answers once the CLI prints its device page: `url` to open in the browser on the Mac the person is at (any browser can approve it, so a remote runner's sign-in works from here), `code` what that page shows. A call while one is waiting joins it. `check` only reports: poll it until `done` (then the deployment list is fetched afresh) or `failed` (`message` says why, or that it wasn't approved within the code's five minutes) |
| `threads.commands` | `{ threadId }` | `{ commands: SlashCommand[] }`: what the composer's picker offers for the thread (see Slash commands) |
| `threads.contextUsage` | `{ threadId }` | `{ usage?: ContextUsage, live: boolean, note?: string }`: what fills the thread's context, in Claude's own words, for the composer ring's popover (see Context breakdown). Asked of the thread's running CLI; never starts one. Fast (about a second) |
| `threads.warm` | `{ cwd?, accountId?, poolId?, model?, effort?, permissionMode?, worktree?, projectIds? }` (what the new-thread page's `threads.create` would send, without the words), or `{ cancel: true }` | `{ warmId?: string }`: starts a CLI for the new thread being written, so its first message doesn't wait for one to boot (see Warm start below). No `warmId` when this runner doesn't (the `warmStart` experiment off, a folder that asks for a worktree or isn't there, a project, a provider other than Claude). `cancel` stops this connection's. Refused to a thread's own connection |
| `folders.commands` | `{ cwd?: string, accountId?: string, permissionMode?: PermissionMode }` | `{ commands: SlashCommand[] }`: the same list for a new thread's box, before the thread exists: the login and folder it would start on, each defaulting as `threads.create` does. `-32010` for an unknown login |
| `threads.highlights` | `{ threadId }` | `ThreadHighlights` (see Highlights): what the thread has made, shared and pinned, read from its events since the last call and kept with the thread |
| `threads.explain` | `{ threadId, selection: string, message?: string, question?: string, earlier?: { question?: string, answer: string }[] }` | `{ answer: string, model: string }`. Explains words Mike selected in the transcript, on the small model (see Explain). `message` is the whole message they came from, as the app shows it; `earlier` and `question` are a follow-up. Writes nothing to the thread. `-32000` with the reason when no model answers |
| `threads.hibernateWhen` | `{ threadId, said: string }` (at most 300 characters) | `{ thread: ThreadSummary, until?: string, topic?: string, why: string }`. Hibernates the thread until when Mike said, in his own words (see Hibernate in words). It's away at once, with `wakeWhen.pending`, and the answer comes once the model has worked out when. `-32000` with the reason when it can't say, and the thread is back in the inbox |
| `threads.removeHighlight` | `{ threadId, highlightId }` | `{ thread: ThreadSummary }` takes one off the list for good (a pin or a found one); a later mention doesn't bring it back. `-32602` for an id the thread doesn't have |
| `threads.panelShown` | `{ threadId, requestId }` | `{ thread: ThreadSummary }`. The app has shown the thread's `panelRequest` (see Showing panels), which clears it. Another id (a newer request replaced it, or it's gone already) changes nothing |
| `threads.showPanel` | `{ threadId, panel, reload?: boolean }` | `{ available, request?, shown? }`. Queues the same request as `show_panel` when the Mac app is connected. Otherwise returns `available: false` without queuing anything. Used by `tb show-panel` and BrowserBear handoff |
| `schedules.list` | `{ threadId?: string }` | `{ schedules: Schedule[] }`, soonest `nextRunAt` first, then the paused and finished ones. With `threadId`, only the ones that send to that thread or were made by it |
| `schedules.create` | `{ text: string, title?: string, at?: string, cron?: string, timezone?: string, threadId?: string, cwd?, accountId?, poolId?, model?, effort?, permissionMode?, check?: string, checkTimeoutSecs?: number, paused?: boolean, createdBy?: string, runnerId?: string }` | `{ schedule: Schedule }`. Exactly one of `at` and `cron`. `check` (at most 2,000 characters) and `checkTimeoutSecs` (1 to 300; 60 without): see "Schedule checks" below. `accountId` and `poolId` together, or a `poolId` this runner doesn't have, is `-32602`. An `at` in the past runs straight away. With `threadId` it sends there, otherwise it starts a new thread each time (`cwd` defaults like `threads.create`'s, checked now). A bad cron or zone is `-32602` with a message saying what's wrong. `runnerId` (an id or a name from `runners.list`) puts a new-thread schedule on another runner: its folder and account are checked there when it runs, and an absent `cwd` means that runner's default. Absent, it's this runner. Needs schedules in the backend (see Schedules, "Runners"); otherwise `-32602` |
| `schedules.update` | `{ scheduleId, title?, text?, at?: string, cron?: string, timezone?: string \| null, paused?: boolean, cwd?, accountId?, poolId?: string \| null, model?: string \| null, effort?: EffortLevel \| null, permissionMode?, check?: string \| null, checkTimeoutSecs?: number \| null }` | `{ schedule: Schedule }`. `check: null` or `""` takes the check off (its `checkTimeoutSecs` stays); `checkTimeoutSecs: null` puts it back to 60. Setting `at` drops `cron` and the other way round; setting `accountId` drops `poolId` and the other way round (`poolId: null` leaves neither). The folder, login and model are only for one that starts a new thread: on one that sends to a thread they're `-32602`. A new time works out `nextRunAt` again; so does unpausing. Setting `at` on a finished one-off makes it run again then. The target thread can't be changed (make a new schedule) |
| `schedules.delete` | `{ scheduleId }` | `{}`. From a thread's key not on Full access, refused (`-32060`, pointing at `delete_schedule`, which asks on a card) when the schedule's runs have more access than the thread, it has a check, or it isn't this runner's. On such a schedule `schedules.update` refuses lowering its `permissionMode`, taking its `check` off (`null` or blank), or changing its `timezone`, `accountId`, `poolId`, `model` or `effort` too, and `threads.update` refuses lowering the mode of a thread with more access than the caller's, so none of them can be chained into a delete; pausing it is free |
| `schedules.run` | `{ scheduleId }` | `{ schedule: Schedule, threadId?: string, turnId?: string, queued?: boolean }` runs it now, as if it were due, even when paused. A repeating schedule keeps its `nextRunAt`; a one-off is finished. For a schedule on another runner it answers at once with `queued: true` and no thread: that runner runs it when it next hears (`runRequestedAt` is set until then) |
| `runners.list` | `{}` | `{ runners: RunnerInfo[] }`, this runner first, then the rest by name. Without a backend, just this runner |
| `requests.get` | `{ threadId, approvalId }` | `{ request, target?, runners, fingerprint, missingFolder? }`: another runner's request for a new thread (Asking another runner), exactly as it was filed (`relay:runnerRequest`) but for a folder starting on this Mac, which is the folder it would start in here ("The folder" there), the runner it names if this runner can find it (`{ id, name, self }`), and every runner to pick from instead. `missingFolder` is the folder as filed when it would start here and isn't a folder on this Mac. Main Mac's runner only; `-32602` for no such request on that thread |
| `requests.answer` | `{ threadId, approvalId, allow: boolean, runnerId?: string }` | `{ thread?: { id, runnerId, runnerName } }`. `allow` starts the filed request (on `runnerId` if given, else the runner it named), marks it allowed and answers its card; otherwise marks it denied and declines the card. `-32602` once the card has closed (answered, expired, declined from the phone) or the request was already answered. Main Mac's runner only |
| `runners.stats` | `{}` | `{ stats: RunnerMachineStats[] }`: each runner's latest machine figures, `{ runnerId, at, cpuPercent, cores, memUsed, memTotal, diskFree, diskTotal, load1?, uptimeSec, machine?, os? }` (bytes; `uptimeSec` is the machine's). Asking marks them wanted (`sync:watchRunnersFromMac`, at most every 20 s), so every runner reports every 10 s until nobody has asked for 45 s. The Mac app asks only while a runner's details are open in the Runners panel and its window can be seen. Empty with sync off, on an older backend, or on a runner key. A runner older than this answers `-32601`. The app leaves out a row with a figure past `setRunnerStats`'s limits, as one stored before those were checked would be |
| `remoteThreads.list` | `{ forTools?: boolean }` | `RemoteThreads`: other runners' threads for the sidebar (see "Other runners' threads"). `forTools` is a draining runner's agent tools asking the primary: it answers as for its own tools, waiting up to 3 seconds for the backend's rows (Agent tools). Empty with sync off, or before the backend (API 12) has answered. A runner older than this answers `-32601` |
| `runners.setOrder` | `{ runnerIds: string[] }` | `{}`. Mike's runner order, every runner's id with this one's: the same order the phone sets (`phone:setRunnerOrder`), which a phone's new thread follows, saved with `sync:setRunnerOrder` (backend API 58, the owner key only). It comes back as `RemoteThreads.order` in `remoteThreads.updated`. `-32602` for a list that isn't one of strings; an error on a runner key or an older backend. A runner older than this answers `-32601` |
| `files.read` | `{ path: string, maxBytes?: number, known?: { size, modifiedAt } }` | `{ path, size, modifiedAt, mediaType, data, truncated }` (`data` base64, at most `maxBytes`, default 16 MB, never over 48 MB; `truncated` when the file is longer), or `{ path, unchanged: true, size, modifiedAt }` when `known` matches the file. A file on this runner's Mac, for a Mac app showing one of its threads from another Mac (see "Other runners' threads"). `-32602` for a relative path, a missing file or a folder. With `runnerId` (another runner's), only a picture pasted into one of that runner's messages, from the backend (Other runners' threads through the backend, "Pictures in messages") |
| `files.list` | `{ path: string }` | `{ path, entries: [{ name, isFolder, hidden, size?, modifiedAt? }], truncated }` (`size` for a file only; `isFolder` follows a symlink; `hidden` is a dotfile; at most 5000 entries, in no set order, `truncated` when the folder has more; a `size` that isn't a whole number of bytes is read as none). A folder on this runner's Mac, for the side pane's folder browser on another Mac (see "Other runners' threads"). `-32602` for a relative path, a missing folder or a file |
| `schedules.preview` | `{ cron?: string, at?: string, timezone?: string, count?: number }` | `{ whenText: string, runs: string[] }`, the next `count` (default 5, at most 20) times it would run, for an editor to show as someone types. `-32602` with the reason for a cron or zone it can't read |
| `projects.list` | `{ archived?: boolean }` | `{ projects: Project[] }`, newest `lastActivityAt` first. Archived ones only with `archived: true` (then all of them) |
| `projects.get` | `{ projectId }` | `{ project: Project, threadIds: string[] }`, its threads newest activity first, put away ones included |
| `projects.create` | `{ title: string, folders?: string[], goals?, state?, notes?, links?: { title?, url }[], threadIds?: string[], parentId?: string }` | `{ project: Project }`, made by Mike (`createdBy: "mike"`). `threadIds` are put in it, pinned. Folders must exist (`-32602` otherwise). `parentId` makes it a part of that project (Projects, "Parts") |
| `projects.update` | `{ projectId, title?, folders?: string[], goals?, state?, notes?, links?: { title?, url }[], notion?: string, archived?: boolean }` | `{ project: Project }`. Replaces what's given. A new title is Mike's (`titleBy: "mike"`), so the librarian never renames it. A link that isn't http(s), or more than 8, is `-32602`. A change of folders reloads its threads' patches. `notion` is a Notion page or database address (notion.so, notion.site, notion.com, or a `collection://` data source), read straight away (see Project tasks); empty takes it off; anything else is `-32602`. `parentId` makes it a part of that project, or `""` (or `null`) its own project again (Projects, "Parts"); a parent that's itself or a part already, or a project that has parts of its own, is `-32602`, and one that doesn't exist `-32007` |
| `projects.refreshTasks` | `{ projectId, force?: boolean }` | `{ project: Project }` once its Notion board has been read again, unless it was read in the last minute (`force` reads it anyway). The project page asks when it opens. `-32602` for a project with no `notion` |
| `projects.setIcon` | `{ projectId, path?: string, symbol?: string }` | `{ project: Project }`. Mike's choice: `path` a picture on this Mac (PNG, JPEG, WebP, SVG, ICNS or ICO, copied in), or `symbol` an SF Symbol name; neither puts it back to automatic, and the librarian finds one again within seconds. `-32602` for a missing file or a name that isn't a symbol's |
| `projects.merge` | `{ projectId, intoId }` | `{ project: Project }` (the one kept). Folders and threads move over, notes are joined, and `projectId` is deleted |
| `projects.delete` | `{ projectId }` | `{}`. Its threads leave it; nothing else is touched |
| `threads.setProjects` | `{ threadId, add?: string[], remove?: string[] }` | `{ thread: ThreadSummary }`. What Mike does by hand: an added project is pinned (adding one the thread is already in pins it, which is how "keep it here" works), a removed one is remembered so the librarian never puts the thread back in it |
| `librarian.status` | `{}` | `{ librarian: LibrarianStatus }` |
| `github.pr` | `{ url, files? }` | `PrView` (see Pull requests). With `files: false`, without its files (`files: []`, `filesLater: true`). `-32602` for a link that isn't a github.com PR; gh's own error (`-32000`) when it can't be read |
| `github.prFiles` | `{ url }` | `{ files, filesError?, filesCut? }`: a PR's files alone, as in `PrView` |
| `github.prStates` | `{ urls: string[] }` | `{ states: { [url]: "open" \| "draft" \| "merged" \| "closed" } }`. A link it couldn't place is left out |
| `github.prAct` | `{ url, action, method?, body? }` | `{}` once GitHub has it, or gh's own error. `action` is `merge` (with `method` `rebase`, `squash` or `merge`), `close`, `reopen`, `comment` (`body`), `approve` (`body?`) or `requestChanges` (`body`) |
| `connectors.status` | `{ refresh?: boolean }` | `{ connectors: ConnectorsStatus }` (see Connectors). `refresh` asks the gateway's `/health` first, unless it did in the last 10 seconds; the app passes it when the Connectors panel opens. A runner from before Connectors answers `-32601` and the app leaves the panel out |
| `librarian.run` | `{ threadId?: string }` | `{ librarian: LibrarianStatus }`. Queues a look at the thread now (reason `asked`), or with no `threadId`, at every thread it has never looked at (a backfill, newest first) |
| `librarian.update` | `{ paused?: boolean }` | `{ librarian: LibrarianStatus }` |
| `pools.list` | `{}` | `{ pools: Pool[] }` (see Pools) |
| `pools.save` | `{ pools: Pool[] }` | `{ pools: Pool[] }`. Replaces the whole list in `runner.json` (`builtIn` is dropped; an empty list goes back to the built-in ones). `-32602` for a duplicate id, a blank id or title, an empty `accountIds`, or an account id the runner doesn't know. A blank or non-string `icon` is dropped. Every client gets `pools.updated` |
| `settings.get` | `{}` | `{ settings: Settings }` |
| `settings.update` | `{ defaultCwd?, idleMinutes?, maxLiveCLIs?, followMain?, bulletReplies?, oneReply?, labReview?, labReviewers?, labPanel?, keepAwake?, bringIn?, spareWeek?, fullSync?, models?: { pool?: string \| null, privateFolders? }, experiments?: { [id]: boolean } }` | `{ settings: Settings }`. Saves what's given to `runner.json` and applies it straight away, except `followMain` and `fullSync` (next restart). `experiments` sets those switches under runner.json's `experiments`, keeping the rest; `Settings.experiments` lists every one as `{ id, name, does, on }`, oldest first. `defaultCwd` must be an existing folder, `idleMinutes` at least 1, `maxLiveCLIs` 1 to 20, `pool` a pool id or `null`, each `experiments` key an experiment's id, `labReviewers` and `labPanel` each a list of `{ provider, model?, effort? }` with known providers and efforts (the same provider on the same model listed twice in one list counts once; an older app's `panel: true` entries in `labReviewers`, sent without `labPanel`, become the panel and stay in the list); otherwise `-32602` saying which. Every client gets `settings.updated` |
| `instructions.get` | `{}` | `{ instructions: StandingInstructions }` (see Standing instructions). `-32601` with the experiment off, and from an older runner: the app then shows no box |
| `instructions.set` | `{ text: string }` | `{ instructions: StandingInstructions }`. Saves and signs the text, trimmed; an empty one clears them and removes both files. `-32602` for a `text` that isn't a string or is over 20,000 characters, `-32601` as for `instructions.get`. Every client gets `instructions.updated` |
| `devices.list` | `{}` | `{ devices: Device[], site?: string, reason?: string }` (see Devices). `site` is the website's root while sync is on; `reason` says why nothing can pair when it's off |
| `devices.pair` | `{ kind: "phone" \| "browser", name?: string, days?: number }` | `{ device: Device, pairingLink?: string, signInLink?: string }`. For a phone, a one-use pairing code (see Devices) in the text the app draws as a QR code, `TBPAIR1_<base64url of url=…&code=…&key=<runnerId>:<key>>` (the `key` item is this runner's secret-box public key, see Secrets, "Trusting the key"; absent when the runner has none); no token. For a browser, a one-use sign-in code in the website's sign-in link (`<site>/#code=…`), for the app to open; no token. `days` is 1 to 365 (default 90). `-32000` while sync is off, or while the backend is older than this |
| `devices.revoke` | `{ deviceId }` | `{ devices: Device[] }`. The phone or browser is signed out at its next request. `-32602` for an id that isn't there |
| `models.run` | `{ job: "classify" \| "extract" \| "summarize" \| "generate", text: string, labels?: string[], fields?: Record<string, string>, maxWords?: number, system?: string, cwd?: string, maxTokens?: number }` | `{ ok: true, value, model }` or `{ ok: false, reason: "no-pool" \| "off" \| "private" \| "no-room" \| "timeout" \| "provider", message }`. One model call by hand (`tb models try`), on the pool like any other, with `feature: "tb"`. `maxTokens` (generate only, 1 to 8000, default 500) caps the answer, reasoning included; `classify` needs 2 or more `labels` and answers one of them; `extract` needs `fields` (name to a plain description) and answers an object of them, `null` where the text doesn't say |
| `runner.status` | `{}` | `{ version, release?, branch?, pid, startedAt, home, logFile, liveClis, running: string[], background: { threadId, tasks: string[] }[], busy?: string[], pendingRestart?: { when, reason?, release?, resumeThreadId?, requestedAt, backgroundUntil?, waitingFor: string[] }, rolledBack?: { from, at }, draining?: { pid, version, release?, since, threads: string[] }[], update?: { state, checkout?, reason?, checkedAt?, commit?, release?, logFile?, launcherChanged?, launcherReason?, followsOrigin?, followProblem? }, behindRunners?: { name, problem }[], macScreen?: { fullDiskAccess?, dialogs, dialogsSince? }, clis?: CliStatus[] }`. `running` lists the threads that are starting, running or waiting on an approval or a question; `background` the threads whose CLI is still running background shells or subagents (`tasks` describes each). A restart waits for both. `busy` is every thread a restart would wait for: those, plus a turn-end hook still running or a thread between turns (deploy.mjs `--check-idle` reads it). `branch` is the branch the release was built from. `rolledBack` is set when this release is running because `launch.mjs` went back to it from `from`, which kept crashing at startup (and nobody has activated it on purpose since). `update` is the runner following main by itself (docs/dev-tools.md): `state` is `off` (`reason` says why), `idle`, `checking`, `building`, `waiting` (`release` is built and starts on the pending restart) or `failed` (`reason` is the error; `logFile` has the build's output); `commit` is main's tip at the last check (`checkedAt`). `followsOrigin` is set while `followOrigin` is on in `runner.json` (docs/dev-tools.md); `followProblem` says what's wrong with following GitHub's main, when something is. `behindRunners` is the other runners saying that of themselves, or that their update to main failed (whose fix thread the main Mac starts, docs/dev-tools.md), on the main Mac's runner |
| `runner.restart` | `{ when?: "idle" \| "now", resume?: { threadId, text }, reason?: string, release?: string, backgroundWaitMs?: number, cancel?: boolean }` | `{ scheduled: boolean, waitingFor: string[], background?: { threadId, tasks: string[] }[], note?: string, noResume?: string, handover?: { keeps: string[] } }`. See Restarts below; `handover` under Handovers. `scheduled` is true once the restart is saved; an empty `waitingFor` means it is happening now. `background` is the background work among `waitingFor`. `release` is the release the restart should come back on (the deploy script sets it). `backgroundWaitMs` limits how long background shells and subagents hold the restart. `cancel: true` withdraws a pending restart that hasn't begun and returns `scheduled: false` (`-32020` once it has begun), with a `note` when it also put `current` back. `noResume` says why the `resume` won't be sent as things stand (the thread has already been resumed 3 times in the last hour), so whoever asked can say so rather than wait for it. A runner older than this answers `-32601` |
| `runner.profile` | `{ seconds?: number }` | `{ file, summary: { ms, busyMs, gcMs, self, own, total } }`. `tb profile`: runs V8's CPU profiler on the runner's own main thread in-process (node:inspector, no restart or debug port) for `seconds` (default 10, at most 120), writes a `.cpuprofile` to `<home>/profiles/` (the newest ten kept) and returns where the time went. Each list is `{ name, where, ms, pct }[]`: `self` the leaf frames, `own` the nearest frame of the runner's own code under each sample (so a `readdirSync` is charged to whoever called it), `total` every function on the stack. One at a time; a second gets `-32602`. The runner also logs `event loop stalled` (info, with `ms`) whenever its main thread was held up for a second or more |
| `runner.reinstall` | `{}` | `{ reinstall: RunnerUpdates["reinstall"] \| null }`. The Updates panel's Update it and Try again: the runner runs `install-runner.sh --stage` as a launchd job of its own (runner/src/reinstall.ts) straight away, stopping nothing, and says how it's going in `runner.updates`. `null` when the LaunchAgent isn't behind main. Refused to a thread's own key (rpc-gate.ts). A runner older than 14 Nov 2026 answers `-32601` |
| `clis.list` | `{}` | `{ clis: CliStatus[] }` |
| `clis.check` | `{ provider?: Provider }` | `{ clis: CliStatus[] }`. Starts a version check (both CLIs when `provider` is absent) and returns at once, with the state as it was when the call arrived; the result comes through `clis.updated` |
| `accounts.useReset` | `{ accountId }` | `{ outcome: "reset" \| "nothingToReset" \| "noCredit" \| "alreadyRedeemed", account?: Account }`. Spends one of a Codex login's usage resets (Pools, "Usage resets"): Mike's click on the limit box, never a thread's (the thread-key gate refuses it). `account` is the login after the reading taken straight after. `-32010` for an unknown login, `-32602` for one whose provider has no resets, `-32020` while a reset for the same login is still on its way, `-32000` with Codex's words when it fails. A runner older than this answers `-32601` |
| `accounts.findWork` | `{ accountId }` | `{ threadId, started: boolean, thread: ThreadSummary }`. The Usage panel's Find work for it, on a login whose week will go partly unused: starts a thread pinned to that login that suggests 2 to 4 jobs to spend the rest of its week on and asks before starting any (runner/src/spare-week.ts), whatever `Settings.spareWeek` says. While that login's last such thread is still open (not archived) it answers that one, `started: false`, rather than starting another. The app opens the thread either way. `-32010` for an unknown login. The app's, never a thread's (the thread-key gate refuses it). A runner older than this answers `-32601` |
| `accounts.recheck` | `{ accountId? }` | `{ accounts: Account[] }`. Reads the login list again and asks the Claude CLI about that login's sign-in now (every Claude login without `accountId`), rather than at the next check, up to 10 minutes away. The app calls it every few seconds while a Sign in… it opened is unfinished, so the row stops waiting as soon as Terminal's sign-in is done. `accounts.updated` follows as usual. The app's, never a thread's (the thread-key gate refuses it). A runner older than this answers `-32601` |
| `accounts.yearToken` | `{ accountId, runnerId?, code?, check?: boolean, cancel?: boolean }` | `{ state: "idle" \| "starting" \| "waiting" \| "checking" \| "done" \| "failed", url?, message?, madeAt? }`. Year-long token… for a Claude login on another runner (Accounts, "Year-long tokens", "On another runner"), with `runnerId` that runner's, through Convex as a `call` (backend API 90); without it this runner's own. With none of `code`, `check` or `cancel` it starts `claude setup-token` for the login, or joins the one already going, and answers within a few seconds: `starting` until setup-token has printed its sign-in page, then `waiting` with `url`, the claude.ai page to approve it on in any browser. `code` is what the page shows after Authorize (`<code>#<state>`, letters, digits, `-` and `_`, its state the url's own): the runner types it in and answers `checking`, then `done` (with `madeAt`) once the token is in the login's `threadbear-token.json`, or `failed` with `message`. `check` only reports (`idle` when nothing has been started, or the last one ended over 10 minutes ago); `cancel` stops it. One not finished within 10 minutes is stopped. The token is never in an answer. `-32010` for an unknown login, `-32602` for one that isn't Claude's or a code of the wrong shape or for another page, `-32020` while a code is being checked. The app's, never a thread's (the thread-key gate refuses it). A runner older than this answers `-32601`, or through Convex an error naming the method |
| `clis.update` | `{ provider: Provider, version?: string, force?: boolean }` | `{ clis: CliStatus[] }`. Starts an update and returns at once, with `update.state` `running` or `waiting`; progress comes through `clis.updated`. `version` picks a kept Codex version (how "Go back" works). `force: true` installs a held version anyway |
| `clis.setPolicy` | `{ provider: Provider, policy: "auto" \| "notify" \| "off" }` | `{ clis: CliStatus[] }` |
| `usage.stats` | `{ days?: number }` | `UsageStats` (see Usage history): each login's tokens by the hour and its limit readings over time, for the Usage panel's charts. `days` is 1 to 14 (default 8). A runner older than this answers `-32601` |

Errors use JSON-RPC error objects: `-32602` bad params, `-32004` thread not
found, `-32005` schedule not found, `-32006` sub-agent not found, `-32007` project not found, `-32010` account not found, `-32020` busy (e.g. two sends racing), `-32030` a draining runner no longer holds that thread (Handovers), `-32031` the thread isn't on the runner the request named (`threads.send`'s `runnerId`), `-32050` background work would be stopped (`threads.edit`), `-32060` the calling thread doesn't have the access for this (A thread's own key),
`-32601` a method this runner doesn't have (`clis.*` on a runner older than
them), `-32000` anything else with a readable `message`.

### Warm start

Claude Code takes about half a second from starting to its first request, and
a new thread's first message used to wait for it after Send. With the
`warmStart` experiment on (docs/experiments.md), the app calls `threads.warm`
when its new-thread page opens (⌘N or the button, not at launch), and again
when the box's settings change. The runner starts a CLI with the options that
thread would start with, under an id it keeps for the thread, and answers that
id. The app sends it back as `threads.create`'s `warmId`: the thread is made
under that id, and its first start takes the running CLI if every option still
matches (folder, login, model, effort, mode, instructions), else stops it and
starts as before.

There is one at a time, for the connection that asked: a new `threads.warm`
with other settings replaces it, and it's stopped when that connection closes
(the app quitting leaves no CLI behind), on `{ cancel: true }`, when the runner
hands over or stops, and after ten minutes unused. A thread's own connection
can't ask for one or name one.

### Models and effort across providers

The Mac app offers **Continue with Codex Sol** above the composer when the
latest failed Claude turn has the provider's safeguards refusal error and
the thread's runner has an unrestricted Codex login with room and
`gpt-6.1-sol` in its model list. This is a user action: it awaits
`threads.update` with that login and model, then `threads.send` with a
request to continue the task. The normal provider handoff carries the
history. It pins the thread to that login, leaves any draft untouched and
never switches automatically. It uses the existing RPCs and recognises the
error text for transcripts from older runners too.

The runner checks `model` and `effort` in `threads.create` and
`threads.update` against the thread's provider, and corrects them rather than
answering `-32602`, because an older app always sends a model and can't
recover from an error. (An `effort` that isn't an `EffortLevel` at all is
still `-32602`.)

- Claude models are `opus`, `sonnet`, `haiku` and anything starting
  `claude-`. Codex models are those in a Codex account's `models`, or
  anything starting `gpt-` before the list is known.
- A model of the other provider, or a Codex id that isn't in the account's
  `models` once they're known, is replaced by the provider's default, with a
  `system.note` ("sonnet isn't a Codex model, so this thread uses
  GPT-6.1-Sol").
- An effort the model doesn't list in `effortLevels` (when known) is dropped
  with a note. `ultra` on a Claude thread always is.
- An ACP agent's model counts only if that account's `models` lists it, never
  by its name, and a Claude or Codex id goes to them first. OpenCode and
  Cursor have no effort levels (`ProviderInfo.effort` is `"none"`): an
  `effort` is dropped. Grok's models list theirs (`effortLevels`, from
  `_meta.reasoningEfforts` in its `session/new`), and a thread's effort is set
  as the session's `thought_level` config option, the model's own default for
  none.

## ACP agents

Agents that speak the [Agent Client Protocol](https://agentclientprotocol.com)
(runner/src/adapters/acp/) run as one process per live thread, over stdio.
Where one's CLI isn't installed and logged in, no account or pool of its
appears. `runner.json`'s `cursorPath`,
`opencodePath`, `antigravityPath` and `grokPath` set a binary by hand; otherwise
each is found where it installs. Antigravity uses the official `agy acp` CLI
(`~/.local/bin/agy`, then PATH), with `--process-per-session` for HTTP MCP.

- **One login each**, per machine, ids `opencode-main`, `cursor-main`,
  `antigravity-main` and `grok-main` (signed in: `~/.grok/auth.json` exists,
  never opened; Antigravity is offered once installed, and its own
  authentication error asks for `agy acp --login` if needed). Antigravity
  publishes the authenticated `/usage` quotas every two minutes as model-group
  five-hour and weekly windows. Each group has a meter with its own reset time
  in the Usage panel. Quotas are model-specific, so they cannot determine
  account-wide room for pool selection. Other ACP agents have no live readings.
- **Which program.** The process must say it's that agent in `initialize`, or
  the thread doesn't start. `agent` is a generic name: a file only counts as
  Cursor's by where it really lives (`~/.local/share/cursor-agent/...`), and
  only as Grok's when that's named `grok` or `grok-<version>...`.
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
  pointed somewhere new isn't the folder its rule was for). A folder that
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
- **Antigravity** uses its own `~/.gemini/threadbear-acp` profile, with
  `--cli_dir_name .` and `--include-default-customizations=false`. Before every
  process, Threadbear writes `settings.json` there with `toolPermission: strict`
  and `agentMode: ""`: strict overrides saved allow rules and automatic modes.
  All thread modes use the agent's `default` mode except Plan first (`plan`);
  Full access is approved by the runner, never `--dangerously-skip-permissions`.
  The CLI shares its Google sign-in through its own keyring; Threadbear never
  opens credentials or changes the terminal CLI's settings. Tested with 1.5.6.
  Its ACP MCP echoes omit result bodies, so calls and results are recorded at
  Threadbear's HTTP MCP boundary, and the echoes are suppressed. This keeps
  `end_turn` and the Done/Needs you cards working without duplicate tool rows.
  MCP declarations omit per-field descriptions and dictionary schema keywords
  to keep the complete toolbox available; the original Zod schemas still
  validate every tool call at the HTTP boundary.
  Models come from ACP's model selector; thinking level uses the CLI's default.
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
  Antigravity's Update runs `agy update`; the CLI may also update itself.
- **Not offered:** rewind, steering
  (a message sent during a turn runs next).

## Notifications (runner to app)

| method | params |
|---|---|
| `thread.updated` | `{ thread: ThreadSummary }` sent to every connected client whenever a summary changes, `background` included: a sub-agent or shell job starting or finishing sends one even when nothing else changed |
| `thread.event` | `{ threadId, event: Event }` only for subscribed threads, persisted and transient |
| `thread.deleted` | `{ threadId }` sent to every connected client when a thread is deleted |
| `accounts.updated` | `{ accounts: Account[] }` sent to every connected client when the account list or what the runner knows about an account changes: a login appears or goes (checked every 10 seconds), its `models` once the CLI has been asked, its `defaultModel` once a turn has shown it, or its `usage` (Token Stats' `limits.json` changed, or a live reading moved a window by a point or more). The first change goes out at once, then at most one every 5 seconds, always ending on the latest list. Replaces the list from `hello` |
| `pools.updated` | `{ pools: Pool[] }` sent to every connected client after `pools.save`, and when a change in the login list changes the built-in pools. Replaces the list from `hello` |
| `clis.updated` | `{ clis: CliStatus[] }` sent to every connected client when a CLI's status changes (a check finished, an update started, moved on or ended). The latest list wins |
| `schedules.updated` | `{ schedules: Schedule[] }` sent to every connected client whenever any schedule changes (made, edited, run, deleted, or its thread deleted). The whole list, in `schedules.list` order |
| `remoteThreads.updated` | `RemoteThreads` sent to every connected client whenever another runner's threads, or what's known of that runner, change. The whole list, as `remoteThreads.list` |
| `projects.updated` | `{ projects: Project[] }` sent to every connected client when any project changes, as `projects.list` with `archived: true` would answer. Thread membership changes come as `thread.updated` |
| `librarian.updated` | `{ librarian: LibrarianStatus }` sent to every connected client when the librarian's status changes |
| `connectors.updated` | `{ connectors: ConnectorsStatus }` sent to every connected client when what the Connectors panel would show changes (a service signs out or back in, the gateway stops or starts answering); not when only `checkedAt` moves |
| `settings.updated` | `{ settings: Settings }` sent to every connected client when a setting or the key changes, and at most once a minute while model calls are adding to the spend |
| `instructions.updated` | `{ instructions: StandingInstructions }` sent to every connected client when they're saved, or found changed outside Settings |
| `runner.notice` | `{ level: "info" \| "warning" \| "error", message }`. Also sent straight after the `hello` result for things the client missed (startup problems, a missing `claude` binary). A missing Claude notice says only Claude turns cannot start; other providers can still run. |
| `runner.updates` | `{ updates: RunnerUpdates }` sent to every connected client when the runner's own update state changes (below). Replaces the one from `hello` |

## Runner updates

`hello` carries `updates?: RunnerUpdates`, and `runner.updates` sends it
again whenever it changes, so a client can show that the runner is
updating itself (docs/dev-tools.md, "The runner updating itself").

```ts
type RunnerUpdates = {
  // The runner following main (runner.status's update.state).
  state: "off" | "idle" | "checking" | "building" | "waiting" | "failed"
  commit?: string       // main's short commit it last saw or is building
  subject?: string      // that commit's subject line
  reason?: string       // off: why; failed: what went wrong
  // Runners that handed over and are still finishing turns (Handovers).
  oldRunners: { version: string; threads: string[] }[]
  // The LaunchAgent is behind main in a way only install-runner.sh fixes:
  // launch.mjs on main differs from the installed one, the plist still
  // runs node rather than Threadbear Runner.app, or the app was built
  // from older runner/launcher/ sources than main's.
  launcherChanged?: true
  // Which of those, in a sentence (for tb status and the Updates panel).
  launcherReason?: string
  // The checkout this runner follows, whose install-runner.sh a reinstall runs.
  checkout?: string
  // What's being done about launcherChanged (runner/src/reinstall.ts). Left
  // out while nothing is: the app offers Update it (runner.reinstall).
  // waiting: about to start (auto: the runner does it by itself, rather
  // than because Update it was pressed; from a
  // runner of 14 Nov, waiting for busy threads);
  // running: install-runner.sh --stage is going, as a launchd job of its own;
  // staged: in place, but what's running is still behind until launchd next
  // starts the job (the Mac restarting); nothing more to do until then;
  // failed: it stopped, `reason` says why and `logFile` has its output.
  // A failure is Mike's to look at (Try again); the rest sort themselves out.
  reinstall?: { state: "waiting" | "running" | "staged" | "failed"; reason?: string; logFile?: string; auto?: true }
  // Set with launcherChanged by runners whose runner.reinstall stages (from
  // 15 Nov 2026). Without it the app offers no button and says nothing
  // about it stopping nothing: the runner of 14 Nov reinstalled once idle.
  launcherStages?: true
  // This machine can't follow GitHub's main properly (followOrigin), and the
  // other runners saying that of themselves, on the main Mac's runner.
  followProblem?: string
  // This release's CEF pin is over 14 days behind stable, or the daily
  // check has failed for 3 days. Also on runner.status as webRuntimeProblem.
  webRuntimeProblem?: string
  behindRunners?: { name: string; problem: string }[]
  // Mike's releases, for a fork (below). Left out while off, except on
  // Mike's own runner once it has tagged one.
  upstream?: UpstreamStatus
  // A fork's own changes to the old Swift app not yet rebuilt in the GPUI
  // one ("Your changes to the old app", below). Left out while there are none.
  swiftChanges?: SwiftChanges
}
```

### Mike's releases

A copy of Threadbear that's someone's fork follows Mike's releases
(`runner/src/upstream.ts`, docs/setup-and-updates.md section 2.3). Every six
hours, and a couple of minutes after the release is marked good, the runner
lists `upstream`'s `release/*` tags (`git ls-remote`) and fetches only a
few of them: tag objects named for a date no later than two days from now,
the newest 20 from the newest release already kept on (passing over any it
already found unsigned) and the newest 9 before it, for their notes. They
go into a folder of their own under `<home>/runner/upstream-fetch`, never
the checkout: their objects through git's `GIT_OBJECT_DIRECTORY`, with no
ref of the checkout's changed. They're read and verified there, and only
one that verifies is copied into the checkout, as
`refs/threadbear/upstream/<date>`; the newest there is the release. The
folder is deleted when the check ends, however it ends, so a tag that
didn't verify, or a fetch cut short, leaves nothing in the checkout. Every
git command has a deadline (two minutes, five for one that talks to a
remote) and is stopped with whatever it started, and the check fails and
says so. A runner from before 7 Nov 2026 fetched every tag into
`refs/threadbear/upstream-incoming/*`, unchecked; each check deletes
anything left there. Verified
means: the tag object is `object`, `type commit`, `tag <the name it came
in as>` and `tagger` headers, a message, and exactly one SSH signature
block at the end, with no other armor at the start of any line; and
`ssh-keygen -Y verify -n git` finds that signature good, over the bytes
before it, for a principal in `<home>/upstream-signers`. It never uses
`git verify-tag`, which would hand a PGP or X.509 signature to gpg. Each
check first (before the fetch, so a failing upstream can't stop it)
removes any ref in `refs/threadbear/upstream/*` that doesn't verify (a
runner from before this check fetched straight into it). A tag object over
1 MB is never read and doesn't verify. Only tag objects
whose names are a date (`release/YYYY-MM-DD`, as Mike's runner makes
them), no later than two days from now and no earlier than the newest
release already kept, are looked at, newest first, stopping at the first
that verifies, and at most 20 not read before per check, so a flood of
tags upstream costs a check almost nothing. Each tag object's answer is
remembered while the runner runs; a read or an ssh-keygen that fails to
run fails the check instead, and is tried again next time. A name in `refs/threadbear/upstream/*` keeps the tag it verified
with: a different tag served later under that name is left out and logged. A
verified tag counts only if its commit is on upstream's `main`, fetched
with the tags into the same folder (`refs/incoming-main/main` there): a
release whose commit isn't (a side branch, or a main moved away from it)
is never kept, and one kept before is passed over. The release keys
change only through the newest release that counts
(`runner/src/release-keys.ts`): a key in its commit's
`scripts/release-signers` that isn't pinned waits a week from when this
runner first saw it (in `<home>/upstream-keys.json`), and is dropped if
the key that announced it is revoked first; then it's added to
`<home>/upstream-signers`. A key in `scripts/release-keys-revoked` is
taken out at once and kept in `<home>/upstream-revoked`, which
`ssh-keygen -Y verify` is given with `-r` on every check and which setup
honours too, but only if that release was signed with the key itself or
with one pinned after it. `release.commit` is the commit
the verified tag names, and that is what a bring-in merges. It never
changes main: bringing a release in is a thread (docs/bringing-in-updates.md).

```ts
type UpstreamStatus = {
  // off: no upstream remote, upstream is the same repo as origin, or no
  // pinned key; idle: main has the newest release; available: it doesn't.
  state: "off" | "idle" | "checking" | "available" | "failed"
  reason?: string          // off and failed: why; idle: "no signed releases yet"
  checkout?: string        // the repo it looks at (the release's checkout)
  checkedAt?: string
  release?: {              // the newest signed release, kept through a failed check
    tag: string            // "release/2026-10-30"
    commit: string
    date?: string          // the tag's, ISO. Clients show a release's day from
                           // this, in their own timezone: the name is the day on
                           // Mike's runner, a day ahead of America's afternoons
    changes: number        // commits in it main doesn't have, merges left out
    subjects: string[]     // their subject lines, newest first, at most 50
    // Commits in it with an `Important:` trailer (a security or data fix),
    // and the trailer's text; covered by the tag's signature.
    important?: { commit: string; why: string }[]
    // Each signed release main does not have, newest first: plain-words
    // notes, or its commit subjects when it was tagged without notes.
    // `date` is that tag's, as the release's own
    notes?: { tag: string; date?: string; lines: string[] }[]
    // The What's new page's cards for those releases, when upstream is a
    // repo with a page (runner/src/changelog.ts: Mike's) and the runner
    // could read its /changelog.json at this check. Not signed: something
    // to look at only, so clients fall back on `notes`, and show the notes
    // of a release missing from `releases` (its entry comes hours after
    // the tag). `picture` is always an https file on the page's site.
    changelog?: {
      page: string                // https://threadbear.mikecann.app/changelog
      releases: {
        tag: string
        link: string              // that release on the page (#2026-11-16)
        highlights: { kind: "added" | "changed" | "fixed"; title: string; text: string; picture: string; clip?: true }[]
        added: number             // its plain lines besides the cards
        changed: number
        fixed: number
      }[]
    }
  }
  // Mike's runner (runner.json releases.publish): the last tag it made.
  published?: { tag: string; at: string }
}
```

`upstream.status` returns `{ upstream: UpstreamStatus }`, and
`upstream.check` fetches first and then returns the same (`tb updates
[check]`). `runner.status` carries it as `upstream`.

After each check that finds a release main doesn't have, the runner may
start a thread to bring it in (`runner/src/bring-in.ts`), as Bring Them In
would: titled "Bring in Mike's release of 6 Nov", in the release's checkout,
full access, `startedBy` `{ kind: "runner", label: "Threadbear" }`. It does
so once `releases.bringIn` days have passed since the last one started (or
since it first looked), straight away for a release with an important commit
it hasn't acted on, and never with `"off"`. While the last thread it
started is still there and not archived, it sends that thread a message
about the newer release instead, on the same timer, so there's never more
than one. What it last did is in `<home>/runner/bring-in.json`.

Mike's runner makes the tags when runner.json has `"releases": { "publish":
true, "signingKey": "~/.ssh/<key>" }`: once an hour it looks, and tags
main's tip as `release/<local date>` (SSH-signed, its message the subjects
since the last release) and pushes it to origin, when there's no tag for
today, main has moved since the last one, main's tip is an hour old, and the
runner it's running is main's runner/, marked good and up for an hour.

### Your changes to the old app

Someone's fork may have changed the Swift Mac app (`app/`, `dock/`) before
it froze. The GPUI app is different code, so those changes can only be
rebuilt in `desktop/`, not copied (`runner/src/swift-changes.ts`).

Theirs means a commit on the checkout's `main` that touches `app/` or
`dock/` outside what the GPUI app still uses from there
(`scripts/swift-freeze.sh --gpui-shared`), isn't a merge, isn't reachable
from upstream (`refs/threadbear/upstream/*` and `refs/remotes/upstream/main`),
and doesn't share its author, author date and subject with one of
upstream's (a cherry-pick of Mike's, or a fix of theirs he took). In a copy
whose `origin` is mikecann/threadbear, or with nothing of upstream's to
compare with, it's `off` and finds nothing. A change is done once a commit
on `main` that upstream doesn't have carries a `Ports: <commit>` trailer
naming it (seven or more hex digits), or once it's dismissed. A commit that
changed `desktop/` as well as the Swift app was made in both apps at once,
so it isn't listed.

```ts
type SwiftChanges = {
  state: "off" | "ready" | "failed"
  reason?: string     // off and failed: why
  checkout?: string
  changes: {          // newest first, at most 100
    commit: string; short: string; subject: string
    date: string      // the committer's, ISO
    files: string[]   // its files in app/ and dock/, at most 12
    moreFiles?: number
    threadId?: string // an open thread rebuilding it
  }[]
}
```

The first `hello` from `client: "threadbear-desktop"` on a runner looks,
once (`<home>/runner/swift-changes.json` records it): when there are
changes it starts one thread in the checkout, titled "Bring your changes
to the new app", `startedBy` `{ kind: "runner", label: "Threadbear" }`, on
the install's default mode, that says in plain words what they changed and
asks before rebuilding anything. Later hellos look again (at most once a
minute), as do an hourly timer and each check for Mike's releases.

| Request | Params | Result |
|---|---|---|
| `swiftChanges.list` | `{}` | `{ swiftChanges: SwiftChanges }`, after looking again |
| `swiftChanges.port` | `{ commit }` | `{ threadId, thread?: ThreadSummary, swiftChanges }`: starts a thread to rebuild that one change, or returns the open one already on it. `thread` is its summary, so a client can open it before `threads.updated` reaches it. `-32602` for a commit not on the list |
| `swiftChanges.dismiss` | `{ commit, undo?: true }` | `{ swiftChanges }`: leaves it off the list from now on, or with `undo` puts it back |

"Pending" for a client means `building`, `waiting`, any `oldRunners`, or
`launcherChanged`; `failed` is worth a look too, and `followProblem` or
`behindRunners` want someone (nothing fixes those by itself). `waiting` is brief once
handovers are on: the release is built and the switch starts as soon as
the restart is asked for.

## Restarts

`runner.restart` restarts the runner without cutting a turn short.

- `when: "idle"` (the default) waits until no thread is starting, running or
  waiting on an approval or a question, and no CLI is still running
  background shells or subagents (stopping the runner stops those too).
  Then it shuts down the way it does on SIGTERM and exits 0, and launchd
  starts it again. `waitingFor` names the threads it is waiting for. A
  message sent meanwhile still starts a turn, and the restart waits for
  that turn too. Background work can go on for ever (a dev server, a
  watcher), so `backgroundWaitMs` puts a limit on it: from then on only
  turns hold the restart, and the background work it stops gets the note
  below. A thread deleted meanwhile stops holding it. Turns are never cut
  short by an idle restart. When background
  work ends while a turn is running, the thread stays busy for up to 15 s
  after that turn, since the CLI may start a turn of its own to read the
  result. Once the shutdown has begun, `threads.send` and
  `threads.create` answer `-32020` ("The runner is restarting; send again
  in a moment.").
- `when: "now"` shuts down straight away. Turns in flight end as `stopped`.
  Whenever the runner stops with background work still going, each thread
  that had some gets a `system.note` saying what was stopped.
- While a restart is pending, every client gets a `runner.notice` ("The
  runner will restart when 2 threads finish."), and clients that say hello
  get it again. Threads waiting on an approval or a question won't finish
  until someone answers, so they're counted apart: "The runner will restart
  when 1 thread finishes and you answer 2.", or "when you answer 1 thread."
  The Mac app reads these sentences (the numbers after "when" add up to the
  threads waited for), so they change together. `runner.status` shows it as `pendingRestart`. When it
  starts, the notice is "The runner is restarting now."
- The request is saved in `restart.json` in the data dir, so a crash
  before the runner is idle doesn't lose it: the next start counts as the
  restart. If the runner stops some other way while it waits (launchctl,
  a reboot), that stop counts as the restart. Asking again while one is
  pending merges the two: `now` wins, the earliest background limit
  wins, and each thread's latest `resume` is kept.
- `cancel: true` withdraws it. If it was a deploy's restart onto a release
  that `current` names and this runner isn't running, the runner points
  `current` back at its own release, so the withdrawn release doesn't
  start on the next restart of any kind; `note` says so (or, when it
  can't, that the release is still current).
- `resume` carries a thread on afterwards. On the next start the runner
  adds a `system.note` "Runner restarted: <old version> to <new version>"
  to that thread (with " (from branch X)" for a release not built on main,
  and the rollback notice below as a second paragraph if the new release
  kept crashing), then sends `text` as a new turn whose `user.message` has
  `origin: "runner"`. The text is only sent if the old runner stopped less
  than 15 minutes ago (after a crash, if that thread asked less than 15
  minutes ago), the thread isn't snoozed or archived, nobody has sent it a
  message since it asked, and the runner hasn't already resumed it 3 times
  in the last hour; otherwise there's only the note, saying why. A
  resume sent again after a crash rollback (below) replaces the one the
  crashed release sent, so it doesn't count twice.
- If the request named a `release` and the runner came back on another one
  (it kept crashing, or a later deploy replaced it), the note says so and
  the text sent starts with "Note from the runner: ..." saying which
  release is running, so the agent doesn't take the old code for its own.
- The handled request is kept as `restart.done.json` until the new runner
  has stayed up 60 seconds or stops cleanly. If it crashes before then,
  the same release starting again leaves the file alone (launch.mjs gives
  a broken release a second start), and when launch.mjs then goes back to
  the last good release, that runner resumes the same threads once more,
  with the rollback in the note and the message.
- A runner that had to go back to an earlier release because the new one
  kept crashing at startup says so with a `warning` notice at startup and
  after every `hello` ("Release X kept crashing at startup, so the runner
  went back to Y.").

### App restarts

The GPUI app waits until main's `desktop/` tree has stayed the same for ten
minutes before requesting an update build. Landings outside that tree do not
restart the wait. It observes changes during a build too, keeps one build
at a time, lets a staged version go in before building another, and considers
only the latest tree afterwards. Automatic remote update builds try both
host leases without queueing; a busy host or a live
measurement waiter defers the update until a later look. A build already
running keeps its leases until its work and cleanup finish. Only
`updateBuildHosts` can supply the binaries, as before.

An agent that changed the Mac app lands it; the app restarts onto the new
build by itself once Mike leaves it idle, or sooner if he picks Restart to
Update. The agent wants to know when it has, to check the change in the
running app. The app's `hello` carries its `build` (`commit`, `short`, and
`tree`: the Swift app's app/ and dock/ trees as `BuildInfo.appTree`, the
GPUI app's desktop/ tree from its bundle's build.json; a dev build sends
none). Only `client: "threadbear-mac"` and `"threadbear-desktop"` count,
each followed on its own, so one reconnecting on the build it had isn't the
other restarting. The runner keeps the last build it saw of each and the
threads waiting, in `app-restart.json` in the data dir, so both outlast its
own restarts.

- `wait_for_app_restart` (`{ text?, commit? }`) puts the calling thread on
  the list, remembering the build running then and the commit the new build
  must contain: `commit` if given, else main's HEAD at that moment. Main
  is looked up in the Threadbear checkout the apps are built from, then
  the thread's folder; a `commit` in the thread's folder, then that
  checkout (so `HEAD` is a worktree's own, and a thread in another repo
  can name a Threadbear commit). A `commit` found in neither is refused with an error, rather
  than waiting for any new build, and drops the request it had. Asking
  again replaces its request.
- A turn that ends needing nothing (no archive, snooze or waitFor) while
  its thread is on the list hibernates the thread for a day at most
  (`system.note` "Hibernating until the Threadbear app restarts onto the
  new build, a day at most."), as it isn't done: the restart's message
  wakes it. One that needs Mike stays in the inbox.
- An `end_turn` with `needs: "you"` whose asks mention "Restart to Update"
  (in `action`, `why` or `where`) does the same, unless the thread is already on
  the list, and its reply says so. So does a completed turn whose
  closing "What I need from you" says it, for when end_turn was refused
  and the asks ended up in the reply's text.
- When an app says `hello` with a `tree` other than the one a thread
  remembered for that app, that thread gets a `system.note` "Threadbear app
  restarted: <old short> to <new short>" ("Threadbear GPUI app" for the
  GPUI app's) and a message with `origin: "runner"`: "The
  Threadbear app has restarted onto <short> (<commit>), as you asked to
  hear." and its `text`, or "Check your change in the running app.". Then
  it's off the list. The same build again (the app reconnecting to a
  restarted runner) changes nothing. A new build whose `commit` doesn't
  contain the thread's commit (`git merge-base --is-ancestor` in the repo it was found in:
  a build staged before the thread landed) keeps the thread on the list,
  now from that build, with a `system.note` "<app> restarted onto <short>,
  which doesn't have <commit> yet. Still waiting." A build whose `tree`
  is that commit's tree for the app (main moved on with other changes
  before the thread asked) counts too. When git can't tell (a build commit
  neither the thread's repo nor the apps' checkout knows) the thread stays
  on the list from that build too, noted "...and git can't tell whether
  that has <commit>"; when it's too slow to answer, it stays on the list as
  it was and the next `hello` asks again. Only a request with no commit at
  all (none could be resolved) takes any new build. A build a thread on a draining runner was due to hear about is
  forgotten when the same app comes back on any other build (rolled back,
  or one without the commit); if that one counts, it hears about that. A thread that remembered only one app's
  build waits for that app: the other's first `build` isn't a restart of it.
  One that remembered neither (no app had said) takes either.
- An archived thread, or a request more than a day old, gets only the
  note, saying why.
- A thread still finishing a turn on a draining runner (Handovers) stays
  on the list until it comes across, and then hears about the build the
  app came back on. One that has been deleted just drops off the list.

### Handovers

A runner started by `launch.mjs` as a supervised child
(`THREADBEAR_SUPERVISED=1`, docs/dev-tools.md) doesn't make an idle
restart wait for busy threads. It hands over instead:

- If no thread is busy, it restarts as above.
- Otherwise the busy threads (the ones an idle restart would wait for,
  background work included) are *kept*, and `launch.mjs` starts the new
  release beside this one. `runner.restart` answers at once with
  `waitingFor: []` and `handover: { keeps: string[] }`.
- The old runner is now *draining*. It stops listening on the runner's
  port, lets go of every thread it doesn't keep (their idle CLIs exit and
  resume by session id on the new runner), stops its schedules, updates
  and CLI installs, and listens on a port of its own on 127.0.0.1, written
  to `run/drain-<pid>.json` as `{ pid, port, version, release?, since,
  threads: string[], auth: "challenge" }`. Same token, and the same
  challenge (see Auth; `auth` is absent from a runner older than it).
- The new runner (the *primary*) reads those files at startup, connects to
  each, and doesn't load the kept threads itself. Clients only ever talk to
  the primary: a request about a kept thread (`threads.send`,
  `threads.events`, `threads.subscribe`, `approvals.respond` and the rest)
  goes to the draining runner and its answer comes back unchanged, and the
  draining runner's `thread.updated`, `thread.event`, `thread.deleted` and
  `runner.notice` come through the primary. `threads.list`,
  `threads.search` and `hello` include kept threads.
- The draining runner's sync stops at the handover, and the primary only
  hears its events from then on. So the primary's sync starts listening
  but holds its writes while it asks the draining runners for the cards
  nothing has answered on each kept thread, every thread at once
  (`drain.openCards { threadId }` → `{ events }`, the thread's open request
  events oldest first, worked out from its whole log there a chunk at a
  time, so no log crosses the connection; `moved` for a thread it no
  longer keeps), within 5 seconds: a thread not read in time, or not at
  all, costs only that thread its card, not the others or the
  startup. A runner from before `drain.openCards` answers it "method not
  found", and its logs are read instead, a thread at a time so only one
  page is out on the connection (`threads.events`, a page at a time from
  the end). It puts them back on
  the thread's row and marks every thread it read, then writes
  (`Peers.openCards`, `ConvexSync.seedCards`, `release`). A card asked for
  or answered on the draining runner later reaches the row with the
  `thread.updated` that follows it, written straight away even while the
  sync settles, never from the summary it had before (which may say
  idle). Without this the row went up with no card while the thread still
  waited on one: another Mac's view takes a card gone from the row as
  answered, so the thread sat in the inbox needing Mike with nothing to
  answer (13 Nov 2026, a cloud runner's request to start a thread on the
  main Mac).
- A kept thread moves across once nothing would be cut short: no turn,
  approval or question, background work or wake grace. Background shells
  and monitors hold it for 4 hours after its last turn at most (a dev
  server never ends), and are then stopped with the usual note, and the
  thread is told when it comes across (Stopped background work). A thread
  in use could stay on the old release for as long as its work runs, so
  once it has been there 12 hours, 30 minutes without a turn is enough.
  The stuck-job check (Stuck background jobs) goes on running on the
  draining runner, for the threads it keeps. Subagents
  hold it until they finish, up to 4 hours: they end by themselves, and
  stopping one throws its work away. Messages queued for it at that moment move with it
  and the primary starts them, so a message sent during the turn runs on
  the new release. The exception is a thread that background work is
  holding: a message to it, or one still queued when its turn ends, starts
  a turn on the draining runner straight away rather than wait out the
  work, and the hold counts from the end of that turn. The draining runner saves the thread, then sends the
  primary `drain.handedOver { threadId }`; the primary loads it and carries
  on (the same seqs; a client's subscription keeps going). Once it keeps
  nothing, the draining runner exits.
- A request for a thread the draining runner has already let go answers
  `-32030` ("moved"), and the primary handles it itself.
- It lets the idle threads go before it stops listening on the runner's
  port, so for those few seconds a client's request about one of them
  there answers `-32020` "The runner is handing over to a new one; try
  again in a moment." rather than "Thread not found". The Mac app sends a
  `threads.send` or `threads.update` (archive included) turned away like
  that (or with "Thread not found" from an older runner, while a restart
  is on) again once it's connected to the new runner, and holds back any
  it makes meanwhile until those have gone, so they land in the order
  they were made.
- The threadbear tools in a kept thread's session reach the primary over
  the runner's port for anything about other threads, its schedules and
  its projects. A lookup of one thread there is `threads.list` with `ids`:
  `list_schedules` looks up every schedule's thread at once, and when each
  lookup listed every thread (2.8 MB with 931) the answers piled up past
  the primary's 32 MB limit and it closed the link (7 Nov).
- Projects belong to the primary, which owns `projects.json`. A kept
  thread's project tools read and change them there with
  `drain.projects { op, args }`: `op` is the `Projects` call the tool
  would have made on its own runner (`list`, `get`, `find`, `create`,
  `update`, `editNotes`, `appendNote`, `addLinks`, `removeLinks`, `changeMembership`,
  `chooseIcon`), with the same `args` and the agent as the maker, and the
  answer is `{ result }`. A primary older than this answers `-32601`.
  Joining or leaving changes the thread itself, so for a thread the
  draining runner keeps (`create` with `threadIds` included) that part
  happens on the draining runner, against the primary's copy of the
  project, and moves across with the thread. Until the draining runner
  knows the primary's port, a change is refused with a "try again in a
  few seconds" error.
- A `resume` for a kept thread is sent when the thread moves across,
  rather than when the new runner starts, and the 15-minute limit counts
  from then.
- If a draining runner dies, the primary takes its threads as after a
  crash (a turn in flight ends as `stopped`) and stops the process groups
  it left (`run/children-<pid>.json`).
- `runner.status` on the primary lists draining runners as `draining: {
  pid, version, release?, since, threads: string[] }[]`.
- `when: "now"` restarts the primary straight away and tells each draining
  runner to stop too (`drain.stop`).
- Another handover while one is draining makes the primary a draining
  runner as well; draining runners don't hand over again, and close their
  own connections to older ones, which the new primary connects to.

- The primary's summaries of kept threads carry `onOldRunner: true`, so a
  client can say a thread is finishing on the old release. The flag goes
  when the thread comes across.
- Usage readings from kept threads' turns go to the primary
  (`drain.usage { accountId, reading }`), which owns `usage.json`.
- The runner's notice when it hands over starts "The runner is restarting
  onto a new release", which clients already read as a restart under way.

The methods between runners (`drain.hello`, `drain.openCards`,
`drain.stop`) and
`drain.handedOver`, `drain.usage` and `drain.projects` are for runners only.

### Stopped background work

A handover's limit (above) or a runner stopping ends a thread's background
shells, monitors and sub-agents. The `system.note` saying so wakes nobody,
so a thread that promised to report back would just go quiet. So the runner
saves what it stopped on the thread (`stoppedWork` in thread.json), and the
next one tells the thread: when it comes across from a draining runner, or
once a restarted runner is listening. That's a new turn whose `user.message`
has `origin: "runner"`, naming the jobs and saying to check on them, report
back if it said it would, and use `schedule_message` for a long wait.

- Only those two kinds of stop count. Snoozing, archiving, moving or changing
  a thread stops its work because someone asked, and the note is enough.
- A thread archived or snoozed by the time it would be told is left alone.
- A runner away for more than a day, or a thread woken 3 times for this since
  a message came from anyone but the runner, gets a `system.note` "Not waking
  this thread about its stopped background work: <why>." instead. The third
  wake says it's the last.
- A crash stops the work without saying what it was, so nothing is told then.

### Stuck background jobs

A thread whose turn has ended stays in Running while its CLI still has
background shells or sub-agents going, so a job that can never finish
(a wait loop whose `pgrep -f` matches its own shell, say) keeps it there
for good. Every 5 minutes the runner (stuck-jobs.ts) looks at idle Claude
threads with background work. A shell or sub-agent counts as stuck when
its output file under `/tmp/claude-<uid>/<project>/<session>/tasks/` (a
sub-agent's links to its transcript) was made more than 30 minutes ago
and hasn't been written for 30 minutes, and, for a shell, it and
everything under it used under 2 seconds of CPU between two looks. The
shells are found under the thread's CLI (the process whose arguments
carry `--resume=<session>` or `--session-id=<session>`) and matched to
their jobs by the output file on their stdout. Monitors are left alone;
they sit quiet by design. So is a shell running a command that waits on
Mike: a `browserbear handoff … --wait` (or `--until-url`,
`--until-text`) process under it, read from ps's full command lines the
way browserbear reads its flags. A shell whose own text only mentions
one doesn't count. It's left alone until its own `--timeout` (20 minutes
when not given) plus 5 minutes has passed since that process started
(ps's etime), and judged as usual after that, as it should have exited
by itself by then. The first wait the check sees sets that deadline for
the job, so a loop that keeps starting new handoffs can't put it off. A
shell with a `tb land` process under it (`node …/tb land`, not a shell
that only names it) is left alone the same way, for three hours from when
that process started: it sits silent with no CPU while it waits its turn
for the landing lock, or while its check runs on another machine, and
stopping one sends it to the back of the line and throws away the group
check it was running (13 Nov: a dozen threads were told theirs looked
stuck, and nothing landed for 35 minutes). That's asked at every look
rather than kept: once the landing has gone, what's left is judged as
usual, and the three hours count from the first landing seen under the
job. Any other quiet job of the thread's (a loop polling the landing's
log, a sub-agent waiting on its own `tb land`) is left alone while that
landing is within its three hours too: nothing ties the two together, and
the agent was told once per copy of a sub-agent's repeated wait loop, so
the same notice seemed to come four times (19 Nov). Once the landing has
gone or run past its time, they're judged as usual. Codex's background terminals leave no files,
so Codex threads aren't looked at.

The thread gets one message from the runner (origin `runner`) listing
its stuck jobs, with each one's task id (copies of one job share a
description), how long it has run and what's running in it, asking
the agent to stop any that are stuck and to ask Mike if it can't tell.
Jobs it has been told about are kept in `stuck-jobs.json` in the data
dir for a day, so a runner restart doesn't tell it again.

### Background wait loops

A thread can't be hibernated while its CLI runs background jobs without
stopping them, so an agent that waits on something outside its turn (a
merge to land, CI, another thread, a time) with a background shell that
sleeps until it's there keeps its thread awake: on 17 Nov a "wait until
this Mac's main has Ian's commit" loop sat for 40 minutes, and Hibernate
asked to kill it. The Claude adapter's PreToolUse hook (wait-loops.ts)
refuses such a call as it's made, in every mode: a Bash call with
`run_in_background` whose command has a `while`, `until` or `for` loop and a
`sleep` from there on, a `sleep` of a minute or more by itself, or `gh run
watch` / `gh pr checks --watch`; and a foreground one whose loop sleeps 30
seconds or more between looks, or that sleeps a minute or more, as the CLI
moves a command that hits its timeout to the background (a quick poll there
is a server coming up, and a CI watch is a turn waiting for its own
checks). Quoted text and a heredoc's body aren't read as code, except a
shell's `-c` script (`bash -lc` too), ssh's remote command, a `"$(…)"`
substitution and a heredoc a shell or ssh reads; a quoted number is kept,
so `sleep "60"` is still a minute. The text is read in linear
time, as the hook runs on the runner's event loop. The reason tells the agent to wait
with `schedule_message` on a cron (a one-off whose check prints nothing is
done for good, which would drop the wait) and a `check` that prints once
it's ready, then end its turn with `snooze`, so the thread hibernates and
the check wakes it. A
short wait it will use within its turn (a server starting) goes through
when the command carries `# short wait`. Codex's shell has no hook to
refuse a call with, so Codex threads are left to the stuck-job check.

### Frozen CLIs

A CLI can freeze on something only a person can answer: on 31 Oct 2026 a
phone thread on Bruce sat for 11 minutes with its main thread in `open(2)`,
behind a macOS privacy dialog nobody was at the Mac to click. The agent
can't say so, as it isn't running. So every 30 seconds the runner
(frozen-cli.ts) looks for Claude turns whose CLI has said nothing for a
minute, leaving out any waiting on an approval, and runs macOS's `sample`
for a second on the CLI (the process whose arguments carry its session id),
in a sandbox that keeps it away from what macOS would ask about.
A turn that seems fine is looked at less and less, up to every 5 minutes.
Commands aren't sampled: the CLI moves one that blocks to the background
after 2 minutes and tells the agent, which can say so.

Stuck means the main thread spent at least 90% of the sample in one file
system call (`open`, `stat`, `getattrlist`, `getdirentries` and so on), at
two looks in a row. A CLI waiting on the model or a command sits in
`kevent`, and doesn't count.

The thread then gets a `system.note` saying what's stuck, on which Mac, and
what to do, and goes in Needs you (`forceUnread`). If the CLI says anything
after that, a second note says it's moving again and it leaves Needs you. A
CLI still stuck 5 minutes after the note has its turn failed with an `error`
saying why, and is stopped; the next message resumes the session in a new
CLI. Interrupting a turn whose CLI is known to be frozen stops the
CLI too, as it would never read the next message. Codex threads aren't
looked at.

The prompt itself is about the runner: macOS blames the LaunchAgent's
program, `Threadbear Runner.app`, for everything under it, CLI included, so
answering once holds across CLI updates. Full Disk Access for that app stops
the folder prompts altogether, which a Mac nobody sits at needs.

### A dialog on a Mac's screen

Frozen CLIs only sees a CLI stuck in its own turn. A prompt isn't always that.
On 31 Oct 2026 two were waiting on Bruce's locked screen: Downloads, from an
agent's `find ~/Downloads` at 11:06, whose CLI was stopped at 11:20, and
removable volumes, which fits a release build at 21:54. Those builds run the
unit tests, and that build's new test of `sample` sent `sample` hunting for
debug symbols into a folder deep in the external drive. A prompt stays up after
what asked has gone, and until it's answered it can hold up other apps' access
to that folder or drive, whatever they've been granted. From 22:00 to 06:43
Sammy Cam and two backups were stuck on Bruce's drive, with no turn running and
nothing saying so.
So `sample` now runs in a sandbox that refuses those paths (`sampleSandbox`).
Agents' own commands still set prompts off, on a Mac without Full Disk Access.

So the installed runner (mac-screen.ts, a dev runner only with
`THREADBEAR_MAC_SCREEN=on`, and `off` stops it) does two things, on every
start and every 2 minutes:

- Counts UserNotificationCenter's dialog windows with `osascript`. That's who
  draws these prompts. It works on a locked screen and needs no permission.
  It can't read what a dialog says, so it counts any left waiting, which is
  worth knowing about on a Mac nobody's at too. Dialogs up for 5 minutes get
  a `system.note` in a thread of their own, "<machine> needs someone at its
  screen", in Needs you (`forceUnread`), with no turn and no model call. A
  later note says when they've gone, and archives the thread, unless someone
  has written in it or it's still asking for Full Disk Access (below), when it
  just leaves Needs you. The next dialog then gets a new thread.
- Checks for Full Disk Access by opening macOS's permissions database,
  `~/Library/Application Support/com.apple.TCC/TCC.db`, and closing it. It's
  never read. Without the access macOS refuses at once, with no prompt. A Mac
  without it and without `Threadbear.app` gets one note in the same thread:
  that's the Mac nobody sits at, and granting it is the actual fix. Once
  the access is there, a later note says so and archives the thread, on the
  same terms as a dialog going, and unless a dialog it told of is still up
  (that one's own note archives it when it goes). Losing it again is told
  again.

What it knows goes in `runner.status` as `macScreen: { fullDiskAccess?,
dialogs, dialogsSince? }`, and `tb status` says so. What's been said is kept in
`mac-screen.json` in the data dir, so a restart neither says it again nor starts
the 5 minutes over. macOS has no way for a program to grant this itself, so
it's a person's click in System Settings.

## Settings and models

The runner makes small model calls of its own (classify, extract,
summarise, generate) for features like titles, the librarian and "wake
when" (`src/models/`). Features ask for a job, not a model: `ROUTES` says
which model answers it, Haiku for everything but `decide`, which is Opus.
Calls run on the official Claude or Codex CLI on a login in the pool
`models.pool` names, using the same subscription as threads, with no API key.
Claude uses Haiku for small jobs and Opus for decisions. A Codex pool uses
GPT-6-Luna when its catalogue lists it, otherwise the login's default model;
strong decisions use the login's default model. The actual model is recorded
in the result and usage ledger. Picking a pool is opt-in; the default stays
`claude`. Mixed pools keep using Claude when they contain a Claude login.

There used to be OpenRouter as well, with a key, a daily budget and a
spend to show. It went on 29 Oct 2026: every feature is Haiku or Opus,
which the pool runs anyway, and a key was one more thing to set up. An
older runner's `openRouterKey`, `dailyBudgetUsd`, `spentTodayUsd` and
`spentMonthUsd` in `Settings.models` are ignored by clients, and
`secrets/openrouter-key`, if there is one, is no longer read.

- **Consent.** A call sends thread text to the selected pool's provider on
  the selected login, as the thread itself does.
- **The pool.** `models.pool` in `runner.json` is a pool id, `"claude"`
  when it isn't set, or `null` for none, which turns titles and the
  librarian off. Its supported logins are used. A call runs on the one
  it ran on last while that's OK to run on (see Pools), else the one with
  the most room. The CLI runs as `claude -p` at low effort in an empty
  folder (`models/cli` in the data dir), with no tools, MCP servers,
  settings, hooks, CLAUDE.md, skills or saved session (`--tools ""
  --strict-mcp-config --setting-sources "" --disable-slash-commands
  --no-session-persistence`), the job's own system prompt, and
  `--json-schema` for classify and extract. A login that answers that
  it's out of room counts as run dry, as it does for a turn, and the next
  one is tried. At most 2 calls run at once, and each times out after 60
  seconds.
- **Codex calls.** A short-lived `codex app-server` runs in `models/cli`,
  with an ephemeral thread, the job's base instructions, low effort, and
  `outputSchema` for structured results. Startup overrides disable notification commands, hooks, plugins, apps,
  memory, goals, browsing, shell and other agent tools. Bundled skills and
  automatic skill instructions are disabled; discovered skill names are
  disabled on this ephemeral thread only. The
  effective config's MCP servers are individually disabled before the thread
  starts; user instructions and project documents are cleared. Every server
  request is refused. Prompts travel over stdin, never in process arguments.
  A timeout or failure closes the process; usage limits try the next login.
- **Private folders.** `models.privateFolders` in `runner.json` lists
  folders whose threads are never sent anywhere, for client work and the
  like. A call for a thread in one of them, or anywhere under one,
  doesn't go out.
- **Usage.** Each call that goes out adds a line to `models/usage.ndjson`
  in the data dir: `{ ts, feature, job, model, ok, ms, inputTokens?,
  outputTokens?, accountId?, notionalUsd?, error? }`. `notionalUsd` is
  what the CLI says it would have cost on the API, which isn't spent. No
  text from the call is kept.
- **Titles.** A new thread's title is the first line of its first
  message, as before; a few seconds later a small model's title replaces
  it, unless someone has set one meanwhile. Threads from before any
  model could be reached keep their first line until `threads.retitle`
  names them too. Later, the librarian renames a thread whose title no
  longer says what it's about (see Projects).
- **Failures.** A call never throws: it says why it didn't answer
  (`no-pool`: no pool, or none of its logins supports small jobs; `no-room`:
  every login is out of room; `off`: this runner makes no model calls;
  private folder, timed out, error), and the feature falls back to what
  it did before there was a model to ask.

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

## Shared memory

`runner/src/memory-sync.ts`, `convex/memorySync.ts` (API 84). The
`sharedMemory` experiment, on each runner that takes part. What Claude Code
loads before the first message (the global `CLAUDE.md`, and the project's
memory folder with its `MEMORY.md`) is most of what makes a thread know
Mike, and it lived on the main Mac alone.

- **Paths.** `global/CLAUDE.md`, or `memory/~<rest>/<name>.md`, where
  `~<rest>` is Claude Code's project slug with the home folder's slug cut off
  (`-Users-m5-mike-dev-me-misc` is `~-dev-me-misc`, and lands in
  `-Users-bruce-dev-me-misc` on Bruce). Folders outside home, and under
  `~/Library`, aren't shared. Files are up to 128 KB; both sides check the
  same pattern.
- **The main Mac** (the owner key) scans each Claude login's `CLAUDE.md`
  (`~/.claude`'s first) and `projects/*/memory/*.md` once a minute, masks
  secret values it knows of, and sends what changed or went to `putMemory`.
  Each change takes the next `seq`; a deleted file stays as a `gone` row.
- **The others** read `memorySince(after)` a page at a time into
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

## Hibernate in words

Besides the presets and a picked time, Mike can say when a thread should
come back in his own words: "at the weekend", "in a few weeks", "next
time I talk about woodworking". `threads.hibernateWhen` hibernates it
straight away (`snoozedUntil` 9999-12-31, `wakeWhen: { said, pending:
true }`), then asks Opus (job `decide`: Opus on the pool; feature
`wake-when`) with the local time and time zone, the
thread's title, first message and brief, and his words. It answers with a
time, a topic, or both:

- **A time** becomes `snoozedUntil`, and the thread wakes as any snooze
  does.
- **A topic** ("woodworking") waits for the librarian. While any thread is
  waiting on one, every look lists them, and its answer's `wake` names the
  ones Mike's own messages in the looked-at thread are about. Each wakes,
  unread, with a `system.note` saying where ("Woke up: you talked about
  woodworking in "Router table jig"."). A topic with no time has the far-off
  `snoozedUntil`; with one, whichever comes first wakes it.

The thread's own agent can ask the same in end_turn's snooze ("until the
GPUI app replaces the Swift app"). Then the model is told it's an agent
waiting for something to happen, and a topic is that thing said as done
("the GPUI app has replaced the Swift app"). The runner keeps who asked
(`by: 'agent'`, never in a `ThreadSummary`), the librarian's look lists
those separately and wakes one only when the looked-at thread shows it has
happened, not when it's planned or talked about, and the thread wakes
("Woke up: to check whether …, from "GPUI Port Coordinator".") with a
runner message giving the agent a turn to check for itself and snooze again
with the same words if it hasn't. That message names the other thread's id
only when send_message would let it without a card.

The thread gets a `system.note` saying what was worked out ("Hibernating
until Saturday 31 October, 9 am. You said "at the weekend"."). A model
that can't say (no pool room, an answer that isn't a time or a topic)
puts the thread back and fails the call. A private folder's thread is
asked about with his words alone. Any other snooze, a wake or a message
clears `wakeWhen`, and a runner that restarts while one is pending wakes
the thread, as the answer is lost.

## Usage history

The Usage panel shows more than what's left: how many tokens each login
has spent today, how fast, and how its limits have gone down over the
week. `usage.stats` answers with what the runner has kept:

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
  // Optional per-model breakdown of the same hourly token buckets, oldest
  // first. Older runners omit it; the Usage panel falls back to per-login
  // bars when absent.
  models?: { accountId: string, model: string, hours: [number, number, number, number, number][] }[]
  // Cumulative per-model token counts since tracking began. The same four
  // quantities as an hourly row, without a timestamp. Remains available
  // when an hour falls outside the chart's 15-day retention window.
  lifetime?: {
    since: number | null,
    models: { accountId: string, model: string, counts: [number, number, number, number] }[]
  }
  // Per login, readings of its 5-hour and weekly windows over time, oldest
  // first: [atMs, remainingPercent]. A sample is kept when a window moves
  // by half a point or more, at a reset, and at least every 30 minutes
  // while readings keep coming, so a flat line still has points. A model's
  // own week ("Weekly Fable") or Antigravity model-group window is kept too,
  // with the window's `title`, one entry per title, after the main two. An app
  // matches it to the window by kind and title, and skips kinds it
  // doesn't know.
  limits: { accountId: string, kind: "five_hour" | "weekly" | "weekly_model" | "model_five_hour" | "model_weekly", title?: string, samples: [number, number][] }[]
}
```

- **Tokens** come from the CLIs' own transcripts, not just Threadbear's
  threads, so turns run in a terminal or another app count too: Claude's
  `<configDir>/projects/**/*.jsonl` (assistant lines, each message id
  counted once at its biggest, as Claude Code writes a message several
  times while it streams), Codex's `<configDir>/sessions` and
  `archived_sessions` (`token_count` events, the difference between one
  total and the last), and Antigravity's `<configDir>/brain/**/.system_generated/logs/transcript.jsonl`
  (plus `~/.gemini/antigravity/brain` for standalone sessions; `PLANNER_RESPONSE`
  steps with `input_tokens`, `cache_read_tokens`, `output_tokens` and `model`,
  ignoring `transcript_full.jsonl`). The runner reads only what's new since its last
  look, once a minute, and keeps the hourly totals and where it got to in
  each file in `<data dir>/token-tally.json`, so a restart doesn't read
  everything again. The first read goes back 14 days and takes a while
  (`ready: false` until it's done). Hours older than 15 days are dropped.
  Lifetime per-model counts stay in the same cache across hourly pruning and
  restarts. The Usage panel shows the total tokens and estimated USD
  API-equivalent value since this tally began. When upgrading from an older
  cache, the lifetime baseline starts with the hourly records still retained
  by that cache. Previously pruned data cannot be reconstructed. The value
  uses reference API prices and is not an account bill or subscription charge.
  `THREADBEAR_TOKEN_TALLY=off` turns the reading off (dev runners and the
  e2e tests set it): `tokens` stays empty and `ready` false.
- **Limit readings** are whatever `accounts.updated` would show, sampled
  as above into `<data dir>/usage-history.json`, kept for 8 days. Antigravity's
  `model_five_hour` and `model_weekly` samples, like Claude's `weekly_model`
  samples, are keyed separately by their window titles.
- A draining runner (Handovers) keeps neither file: both are the new
  runner's to write.

## Sandboxed threads (taken out)

An experiment from 6 Nov 2026 ran a thread's Claude Code in a Docker
container when its folder was under one of `runner.json`'s `sandbox:
{ folders }`. It was taken out on 16 Nov 2026, unfinished and before
anyone relied on it. What's left fails closed for a copy that had it on:
a thread in a folder `sandbox.folders` still names, or one whose record
says it ran shut in one (`confined`), isn't started (`threads.create`
refuses, and a message to an old one gets a note saying why) rather than
running on the machine instead; taking `sandbox` out of runner.json says
that's fine. Such a thread counts as the least access there is, below
even Ask, so its title and words reach no other thread without a card
(a quiet-inbox wait), and it gets no lab review (which would run its
tests on the machine). `threads.create` with `confined: true` (an older runner
handing over a sandboxed agent's call) is refused. A thread's move still
says `unconfine: false` for an agent's to an older runner across a
handover (the phone's path too), and the runner reads `unconfine: false`
from one as `byAgent`.

## Pools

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
  newest. A shared reading Token Stats called stale is left out, and one
  that says `blocked`, taken after this runner last read the login,
  blocks it here too until a window at its limit resets. Only readings
  marked `byOwnerKey` (backend API 53) count, the ones the main Mac's key
  wrote; a runner key's go to nobody, and a runner takes no unmarked one
  (all of them, from an older backend). Which logins a runner key's
  runner gets them for is the owner's word (Runner keys, "Shared
  logins").
- **New threads.** A `threads.create` without `accountId` picks the pool:
  `poolId` if given, else the pool whose `folders` holds `cwd` (the
  longest match), else `defaults.poolId` (`runner.json`'s, the pool last
  named in a `threads.create`; failing that, the pool holding
  `defaults.accountId`). Then, if a `model` is named whose provider has no
  login in that pool (and no `poolId` was given), the first pool that has
  one. The thread's provider is its model's, or the pool's first provider;
  its login is the pool's pick of that provider (below, "Which login"). A dev
  runner's `keepAccount` pins new threads to its account instead, unless
  that login's plan has ended (`planEnded`).
  `defaults.poolId` in `hello` is folder-blind: the app applies folders
  itself (`poolForFolder`, with the shared cases in
  `runner/test/fixtures/pool-folder-cases.json`).
- **Year-long tokens.** A Claude sign-in lasts about 28 days and can't be
  renewed; `claude setup-token` makes a token that lasts a year. Mike opts
  a login in with Year-long token… on its Usage row: the app opens
  Terminal on its own helper (`desktop/core/src/claude_token.py`), which
  runs `claude setup-token` for that login and writes
  `threadbear-token.json` in the login's folder (0600: `{ token, madeAt }`).
  Not settings.json's `env`, which Mike's logins share through symlinks.
  The runner watches each Claude login's folder for that file, so it
  sees it as soon as it lands (or at its 10-second rescan where a folder
  can't be watched), sets `yearToken`, and passes the token to that login's CLI as
  `CLAUDE_CODE_OAUTH_TOKEN` (cliEnv), where it takes over from the
  Keychain sign-in; never to another login, a client, Convex or the log,
  and Claude Code keeps it out of its tools' shells. `claude auth status`
  calls any token signed in, with no end, so a token login isn't asked:
  its `loginEndsAt` is `madeAt` plus 365 days, and the usual warning comes
  three days ahead, with New token…. A refused turn holds it out as for
  any login, until a new token. A token only runs models: claude.ai's own
  connectors and Remote Control don't work on it. Usage readings come from
  turns as before. Deleting the file goes back to the sign-in. When a
  login's `yearToken` changes, its CLIs let go of their sessions once
  their turns end, so the next turn runs on the new token, and a refusal
  on it is taken back. Each token read, whole and without its prefix, is
  a known value to the secret scrubbing, and the file a secrets file.
- **Year-long tokens on another runner.** The Usage panel's Terminal
  helper only reaches this Mac's logins. For another runner's (bruce,
  Tinker Desk, a Windows PC), the Runners panel's details for that runner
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
  helper writes `threadbear-token.json` (0600) from what setup-token
  prints, as the Terminal helper does. The runner's watch picks the file
  up as for any token. The token never leaves that machine: not in an
  answer, Convex, the relay, the app or the log. The code is single-use
  and worthless without the verifier only that setup-token holds; the
  backend keeps a `call`'s args only until it's finished. Through
  Convex it's the owner key's alone (`relay:queueCommand`), so a runner
  key can't start one. Needs `python3` and a Mac or Linux runner.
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
- **Where it moves.** The pool's pick of the thread's provider (Which
  login), leaving out the one it's on. If none has room, the first other provider in pool order that
  has a login with room: a cross-provider move, a handoff like any
  provider change, onto that provider's default model
  (`defaults.models[provider]`, else the account's own) and effort. A
  thread that spilled over stays there; it doesn't move back by itself. If
  nothing in the pool has room before a turn, the turn starts where it is.
- **A turn that hits the limit.** A pool thread's turn that ends `failed`
  with `errorKind: "usageLimit"` marks its login blocked (until the window
  at its limit resets, or 30 minutes if no reset is known), moves, and
  sends a runner-origin message: "Your last login hit its usage limit
  partway through that turn, so this thread has moved to another one.
  Carry on from where you left off." If that carry-on turn hits the limit
  too, it moves on again while another login has room (since 12 Nov 2026;
  it used to wait after one move). It can't loop: each login that runs dry
  stays blocked until its window resets.
- **Signed out** (since 16 Nov 2026). From Claude Code 2.1.325 a Claude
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
  doesn't keep a good login out until its end date. `loginEndsAt` is that `loginExpiresAt`. Pools and
  new threads skip a signed-out login whatever its room. A pool thread
  whose turn on a Claude login is refused moves like one at its limit
  (only Claude: a Codex refusal isn't remembered, so moving on it could
  bounce a thread between two refused logins), with the
  runner-origin message "Your last login was signed out, so this thread
  has moved to another one. Carry on from where you left off." and the
  note "Moved to <login>: <login> is signed out."; with nowhere to go, or
  pinned, it stays put with the app's sign-in line, which names the login.
  A signed-out login brings no wait: nothing says when it's back.
  A schedule's new thread pinned to a signed-out Claude login starts on a
  pool holding that login instead (the folder's pool first), on another
  Claude login there that's OK, with the same note marked `login`. A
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
- **Rechecking a login that's out** (since 17 Nov 2026). Readings only
  come from turns, and pools skip a login that reads as out, so a login
  reset outside Threadbear (a reset used in Codex) read 0% until its old
  reset time. Every 10 minutes (the first a minute after start) the runner
  reads each login whose reading says blocked or under 1% again, if that
  reading is 10 minutes old or more and its provider can read without a
  turn (Codex: `account/rateLimits/read` in a short-lived app-server;
  `runner/src/limit-recheck.ts`). The answer goes into the usage store
  like a turn's, so room lifts the block and threads waiting for room
  carry on by themselves. Signed-out and plan-ended logins aren't read.
- **Carrying on by itself is Mike's to turn off**, per thread:
  `threads.update { carryOnAtReset: false }` ends any wait for room (with
  a note) and stops later limits starting one; pool moves to a login with
  room still happen. The summary has `carryOnAtReset: false` while it's
  off. `true` turns it back on and, if the thread's last turn stopped at
  the limit and nothing has started since, starts the wait then.
- **A turn that lost the network.** Not only pool threads: any turn
  that ends `failed` with `errorKind: "network"` (the CLI couldn't reach
  the API at all, after its own retries: DNS, no route, a dropped or
  refused connection) waits, with a `system.note` ("Lost the connection
  to the API partway through that turn. This thread carries on by itself
  once it's back."). The runner probes the provider's API host (a TCP
  connection to api.anthropic.com or chatgpt.com on 443, or a CONNECT
  through `HTTPS_PROXY`, over TLS with its certificate checked when that's
  an `https://` URL; each probe gets 5 seconds in all and reads at most
  1 KB of the proxy's answer) 5, 10, 20, 40 seconds apart and then every
  minute, and once it answers sends a runner-origin message: "The
  connection to the API dropped partway through that turn and is back
  now. Carry on from where you left off." A carry-on that can't get
  through either waits again, with no new note; after five carry-ons, or
  six hours from the first failure, it stops with a note saying to send
  a message. A message already queued goes instead of a carry-on, and
  any turn ends the wait. The thread's summary has
  `waitingForNetwork: { since }` while it waits, kept in `thread.json`
  so it survives a restart. Other failures never
  retry by themselves.
- **Moves in the transcript.** Each move and wait is a `system.note`:
  "Moved to mike@example.org: mike@example.net hit its 5-hour limit,
  back at 6:10 pm." or "Every login in Claude is out of room. Carrying on
  at 5:00 am when mike@studio.example is back."
- **Claude to Claude.** A move between two Claude logins copies the
  session's transcript from the old login's `projects/` folder to the new
  one's and resumes it there, so nothing is lost (a real e2e checks the
  CLI resumes another login's transcript). If the copy or the resume
  fails, the new session starts with a short handoff note instead.
- **Pinning.** A thread with no `poolId` is pinned to its `accountId` and
  never moves. Threads from before pools stay pinned. A pool's logins
  include noted ones only when it lists them, so a "Convex work only"
  login only runs threads in a pool that names it.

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
words, as every picture did before (an older app's or phone's). A marker naming no picture, or one already placed, is just
words. Text left with nothing but spaces between two pictures is left
out, as the Claude API turns down a text block of only whitespace. A
message of pictures and no words sends `text: ""`, the pictures in their
order.

An older runner hands the agent the markers as words, with every picture
before them; an older app shows them as words.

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
  queued, nor is a call too long for a card. `approval.queued` carries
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
  up to 24,000 characters. The iPhone app draws it as a plan card that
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

`threads.commands` lists what the picker shows: Threadbear's (`/model`,
`/effort`, and Codex's mapped ones), then the CLI's for the thread's login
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
   doesn't fit is left alone and listed in `failed` with the reason.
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
| `schedule` | "Schedule" | a schedule; `ThreadSummary.schedule` has the details |
| `librarian` | "Librarian" | the librarian's fix threads, which it no longer starts (see No fix threads); older threads keep it. `threadId` and `threadTitle` name the thread Mike said it in |
| `runner` | "Threadbear" | a notice from the runner itself, such as a dialog left on a Mac's screen |

A `kind` the runner doesn't know (from a newer caller) starts the thread with
no `startedBy` rather than refusing it.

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

## Needs you

A turn the agent finished can say whether Mike has to do anything, so
"Needs you" only holds threads that are really waiting on him.

A turn that left sub-agents or a workflow going (`background` entries of
kind `agent` or `other`, finished ones included until they're read) isn't
waiting on him yet, whatever it said: what they find can change what the
agent asks (Mike, 2 Nov 2026). `needsYou` stays false, the sections keep it
under Running, and the phone's thread document leaves `needs` out until
they're done. `needs` and `asks` stay on the summary, so the card shows if
he opens the thread and he can answer early. A question or approval the
agent is stuck on (`status` "waiting") still counts straight away, and shell
jobs and monitors don't hold anything back: one is often watching for Mike
to do what he was asked. The stuck-job check (Stuck background jobs) wakes
the thread if a sub-agent stalls, so an ask can't stay hidden for good.

- **The tool.** Every thread's own agent (not its sub-agents) has
  `end_turn` in the `threadbear` tools: `{ needs?: "you" | "nothing",
  summary?: string[], asks?: { action, reply?, why?, options?,
  suggested?, links? }[], next?: string[], archive?: boolean,
  byline?: string }`. `byline` is under "Who started a thread".
  The asks are the agent's "What I need from you" list, written there
  instead of in its message: each is one paragraph, `action` its first
  sentence (one concrete thing to do, or a question) and `why` the rest
  (what it's about and what the agent wants back, so it makes sense to
  Mike when he has forgotten everything; the tool's schema requires it,
  the runner still takes an ask without one). `reply` is the words the
  agent wants back ("done"). `where?` (the app, site, file or person) is
  no longer in the tool's schema, as the paragraph says it, but the
  runner still takes it from sessions that kept the old tool,
  `options` up to six likely answers and `suggested` the index of the
  agent's own pick (dropped unless it points at an option). `links` (up
  to three) are where to go to do it or judge it, `{ title, url }`: a web
  page (`http(s)://`), a file or folder on Mike's Mac (`file://`, an
  absolute or `~` path), or `review:<id>`, one of the thread's design
  reviews (the id `show_options` returned, letters, digits and dashes);
  anything else is dropped. The app shows a
  picture, PDF, text file or page in the pane, opens a review's window as
  its card does, and opens anything else (a
  folder, a `.tandem` project) in its own app. A review link has no
  hover peek and isn't sent to the phone (only `http(s)` links are). Mike,
  30 Oct 2026: a card's buttons opened three videos, but nothing on it
  opened the stills the agent had put up to compare. The agent calls it last, after its final
  message. The tool's description says when, so a resumed session that
  kept its old system prompt still hears it.
- **One reply.** `Settings.oneReply: true` (1 Nov 2026,
  docs/reply-card-design; on by default and out of Settings since 2 Nov,
  when Mike found it struck the right balance). Mike found the card
  repeating the message above it (thread 6fb15afc), and in other turns
  carrying all the context because the bullets had replaced a message
  that came only as narration (77e7a0a6, and an explanation he asked for
  that never showed). The agent was told to write the context three
  times, each standing alone, and couldn't know which one he'd see; in
  1,507 real turns 70% of whys repeated a message that showed, and in
  38% of turns with bullets the agent's own words never arrived. With
  one reply, `end_turn` comes first and the reply after it: `{ headline?,
  needs?, asks?: { question, options?: { label, does? }[], suggested?,
  links? }[], next?, archive? }`, then the agent's message, which is the
  turn's reply. A message with no tool call after it is never narration,
  and models write their answer there anyway; in 32 eval sessions none
  lost its reply and 2 wrote it twice (inside `end_turn` instead: 9),
  with a quarter fewer output tokens than bullets
  (`~/dev/me/misc/end-turn-eval/v3`). Nothing is refused for want of a
  reply, as it comes next: the accepted result says "Now write your
  reply" (`ONE_REPLY_NEXT`), and the runner, seeing it, keeps the turn's
  text after it, streams it, and writes it with `final: true`; thinking
  before it is kept too and folds into the work. Claude's result asks
  for a final answer that includes any draft or descriptions of choices
  needed for a decision. When words precede the call (`turnReply`), it
  asks for a self-contained answer with the result and supporting evidence
  and any requested draft, explanation or descriptions of choices in full
  (`WROTE_FIRST`). The Stop hook keeps this content reminder too. It does not ask the
  agent to reproduce its working or thinking: on 6 Nov 2026 the earlier
  "write it again in full" instruction immediately preceded an Anthropic
  `reasoning_extraction` refusal (thread ba756ff4). On 5 Nov 2026 Opus
  twice wrote a Slack draft or three designs as narration before
  `end_turn`, then replied "Nothing has been sent yet." under a card
  asking about them (thread 1d9689e6), so drafts still need to be included.
  A compaction between an accepted
  `end_turn` and its reply loses the reply too, as the summary doesn't say
  one is owed (thread 1b770c6a, 5 Nov 2026: the agent went back to work
  and the launcher plan its card asked about was never written), so the
  adapter's `SessionStart` hook, run with source `compact`, adds a reminder
  with the card's questions when no words have followed `end_turn` yet
  (`owedReplyAfterCompact`). The app shows the final
  text as the turn's reply whatever else the turn wrote. An ask's
  `question` is its `action` (no why), and its answers' labels are
  `options`, their `does` notes `optionNotes` in the same order ("" for
  none); the card draws an ask with notes as rows, a circle, the label,
  a star and "Recommended" on the suggested one and the note under it, in a box. The
  notes go up with the thread's row too (backend API 64), so a Mac
  reading another runner's thread through the relay draws the same rows;
  an older backend gets the asks without them, and the card falls back to
  plain buttons. The
  preview is `headline`, else the reply's first line. A reply that ends
  in a "What I need from you" section (a heading, bold or bare) or a
  "Nothing needed from you" line, under an `end_turn` with no asks or
  next of its own, loses it, and the card comes from it instead
  (`splitReplySection`): Sonnet wrote one there in a quarter of its eval
  sessions. Under an `end_turn` that has asks, a "What I need from you"
  section loses its place too, and the card stays `end_turn`'s, so a reply
  can't say what the card under it says (`replyWithoutRepeat`; Mike took
  thread 7ac017b7's repeats on 3 Nov 2026 for it not having used the card).
  A section listing more asks than the card is left in, as it says
  something the card doesn't, and so is any prose after its list. Claude's session doesn't name `end_turn` in
  `CLAUDE_CODE_TERMINAL_MCP_TOOLS`, and its Stop hook asks once for the
  reply when the turn took `end_turn` and wrote nothing after it, or for
  `end_turn` alone (the message already written being the reply) when it
  never called it. That second nudge is the adapter's `endTurnNudge`
  output, and the `end_turn` it brings answers "Stop here" rather than "Now
  write your reply", if the turn has words of its own since its last step
  (`oneReplyAlreadyWritten`): told to write one anyway, agents wrote a second
  message that took the first's place, in 13 of 84 turns on 1 Nov 2026, one
  trading 2,359 characters for 96. Text after it is dropped, as with
  any "Stop here". Codex calls it before its final answer as before, and
  its final answer is the reply. The setting is read when a CLI starts;
  Bullet replies doesn't apply to a one-reply session. Neither provider's
  agent is sure to be shown today's form of `end_turn`. A Codex thread's
  tool list is fixed at `thread/start`, restarts included. A Claude
  session keeps each tool's definition from when it first loaded it,
  through every resume, whatever the server lists by then; `ToolSearch`
  shows that one too, and `tools/list_changed` changes nothing, even live
  (tried on CLI 2.1.316; thread 1b770c6a was refused with a bare zod error
  on 1 Nov 2026, and could only find the shape in this file). So the
  runner goes by the form a call was written in (`endTurnForm`:
  `asks[].question` or `headline` is one reply; `asks[].action` or `why`,
  or `summary`, is bullets; neither follows the setting), and only
  threads started since get today's form. Codex's handler answers in that
  form. Claude's CLI ends the turn at an accepted `end_turn` only with
  bullets, so today's form answers, reading either form's asks: under one
  reply, a call in the older form is told "Stop here" if its message is
  already written (`oneReplyAlreadyWritten`, so the Stop hook doesn't ask
  for another and its bullets don't replace it) and to write its reply if
  not. With One reply off, a one-reply call is refused until it has
  written a message (`NO_REPLY`). Claude's server lists today's form but
  lets any arguments through its own validation, so the handler does the
  checking: what fits neither form hears today's shape and order in words
  (`endTurnMisfit`).
- **Trying a step first.** Every form's description tells the agent to try
  a step with its own tools before giving it to the user, and to hand it over
  only when it really needs them or after a real attempt, saying what it
  tried (`TRY_IT_FIRST`). A card that hands over a step (`handsOverAStep`:
  an answer like "Can you do it?" or "Done", or an ask that opens with an
  instruction rather than a question) is refused once a turn, with an error
  result that starts `Not ended: this card hands the user a step`, asking for
  a try if there hasn't been one. A choice, an ask that opens a review, one
  to delete, remove, buy or pay, and one covering a sign-in the turn needs are
  left out. Called again, it's taken as it is. Nothing reaches the app. It
  can't tell whether the turn tried, as turns are busy with other work, so it
  asks; and it can't see a hand-over written as plain prose off the card.
- **A card in plain words.** A card with answers to pick from is refused once
  a turn too, with an error result that starts `Not ended: read this card as
  the user will` (`plainCardNudge`), asking the agent to reread its question,
  labels and `does` lines as someone who hasn't seen its working or the files
  it links, and reword any name it coined. Called again, it's taken as it is.
  A card that links a show_options review (`review:`) is left alone, as
  lettered mockups are fine there. Nothing reaches the app. It's a note, not
  a line in the description: in replays of cards Mike couldn't follow, the
  line changed nothing and the note rewrote every one.
- **Done in a project still going.** A Done card (`needs: "nothing"`) in a
  thread Mike started (no `startedBy`) that's in a project not archived is
  refused once a turn, with an error result that starts `Not ended: this
  card says Done, and this thread is part of a project that isn't finished`
  (`projectStepNudge`). It quotes the project's state (first 400
  characters) and says Done means the thread can be archived, so a next
  step that's Mike's goes on the card as an ask. It also lists up to six
  asks and follow-ups from the cards earlier turns ended with
  (`turn.completed`, the last ten turns or 10,000 events) that no message
  from Mike answered since (`unansweredItems`: a card answer naming the
  ask, a message with its words, or his pick in a show_options review the
  ask links to; not the runner's, a schedule's or
  another agent's, and nothing an edit cut out), leaving it to the agent
  which still matter. A card that archives, snoozes or waits on threads or
  the app restarting is left alone, and so is a sub-agent's call, as it
  isn't in the thread's events (a Codex sub-agent's, which runs through the
  same handler, is capped at one note a turn in memory). Turns an edit cut
  out don't count towards the ten. A project it can't read within 2 seconds
  is left out. Called again, it's taken as it is. Since 20 Nov
  2026: the calendar site's thread said Done twice with its project's state
  saying "Next is Peter's review of the live site" and three follow-ups
  never answered, and Mike nearly archived it. He didn't want old questions
  carried onto cards by rule, as some no longer apply.
- **Bullet replies off.** `Settings.bulletReplies: false` (runner.json
  only since 2 Nov; Mike, 30 Oct 2026: he liked the folded working but not always
  the bullets in place of the agent's message). `end_turn`'s description
  has the agent write a normal message and treats the summary as the short
  version; a session reads that when its CLI starts. For a live one, the
  handler refuses bullets with no message (`NO_REPLY`), and when the
  message reached Mike only as narration asks for it again (`NARRATION_ONLY`),
  keeping what follows at any length. Codex's handler asks for its whole
  final answer. The runner marks the summary event `givesWay: true`, and
  the app then shows any of the turn's messages as the reply, however short.
  So it's per turn: earlier turns stay as they were. Previews, notifications,
  the phone and `read_thread` still use the bullets.
- **The summary.** `end_turn` also takes `summary?: string[]`: two to
  five short markdown bullets of what the turn did and found, which Mike
  reads first (29 Oct 2026, after Codex desktop: the least context to
  load, then what's next). When an accepted `end_turn` has one, the runner
  writes it into the thread straight after the call's `tool.result`, as
  an `assistant.text` with `summary: true` (`itemId` the call's plus
  `.summary`, `text` the bullets as a markdown list). So it is the turn's
  reply everywhere: the preview, notifications, the phone, the website,
  `read_thread`. The Mac app folds the turn's other `assistant.text`
  into its working, so the turn reads as one line of work, the bullets,
  then the Needs you card. Once any turn is over (`turn.completed`), the
  app shows it as Mike's messages, one "Worked for 2m 13s" line holding
  everything else, its reply, errors, a review still waiting, pictures
  the agent made, the changes card, the footer and the card (Mike, 29
  Oct: like Codex desktop). The reply is the turn's messages after its
  last step and before its taken `end_turn`, when they're longer than
  the summary; else the summary; else its last `assistant.text`. A
  `narration: true` text never beats the summary, as it's only the API's
  paraphrase of what the agent wrote (30 Oct 2026: one about a list of
  names showed instead of the bullets). A step is a tool call outside the `threadbear` tools and `ToolSearch`,
  counted from its `tool.result` too (a message written while it ran
  isn't after it); a `user.message` sent into the turn counts as one, and only an
  `end_turn` after it ends the answer (30 Oct 2026: the runner's "app
  restarted" landed between an `end_turn` and the message it asked
  for). Words beat a narration paraphrase with no summary too.
  Text after `end_turn` never counts. The line of work goes above the
  reply, and holds the summary when the message won. On 29 Oct 2026 the
  bullets alone hid two answers: a turn that only explained something
  showed "Explained the choice above" over the folded explanation, and a
  Sentry triage report folded away under bullets that never said what
  was broken. A sign-off line is shorter than the bullets, so they still
  win over it. While it runs, its work shows as it always has.
  A turn started by a `user.message` with `origin: "runner"` (the app
  restarted, a hook ran, a resume, a carry-on) joins the turns before it
  back to the last message that started a turn of its own (Mike's, a
  schedule's, another agent's): one line of work holding all of them and
  the notes between (their earlier summaries and the runner's messages
  too), one reply (the last summary, plus the last `assistant.text` of
  any later turn, each picked as above), one changes card and one footer with their time and
  cost added up. A note from an edit (`thread.rewound`) stays out.
  A wake-up, a turn the CLI started itself as a background job ended, joins
  the same way, but its summary doesn't take the last one's place: it
  gets a reply of its own under the one before, as nothing tells it to cover the
  stretch. On 1 Nov 2026 a wait that timed out woke an agent after its answer,
  and "still waiting on you" replaced that answer on the phone (thread
  9bc89060). A wake-up keeps the Stop hook's `end_turn` nudge, as it can
  change what Mike needs. The phone tells a wake-up from the turn before by
  its rows' `turn` (backend API 26); rows from before that read as one turn. From
  backend API 33 the first row of a wake-up carries `wokeBy` (its
  `turn.started`'s), and the phone draws the same "6 min later · Mine the repo
  finished" divider as the Mac, timed from the rows either side. The
  `end_turn` description tells the agent that in such a turn its summary
  takes the place of the last one, so it covers everything since Mike's
  message, and its work links can quote steps from those turns (Mike,
  29 Oct: an app-restart check left two summaries with notes between
  them). Text after the call is dropped as before
  (Claude), with one exception: when the turn has no message since its
  last step, so the bullets are all Mike has, the accepted result says
  only "Stop here, with no more text: the user has your bullets", words
  the runner knows it by. It used to ask the agent to write whatever the
  bullets stood for but it hadn't written, and every agent took that as
  "write a message": all 14 such turns in the next four hours wrote a
  prose repeat of their bullets, which showed in place of them. On 30 Oct 2026
  Opus called `end_turn` with "Put together the details you'll need
  for the Qantas call", wrote the details after it, and the runner
  dropped them, twice (thread 2a0a9c2c). The runner keeps the first own
  `assistant.text` after such a result when it is longer than the
  bullets (unstreamed, so a shorter sign-off it drops never flashes up),
  and the app takes text after `end_turn` as the reply, by the rule
  above, in a turn with no other words. No wording in the bullets tells
  reliably whether they point at more, so the message is kept when it
  comes, not asked for. Codex's final answer, which still follows its `end_turn`,
  folds away like the rest and doesn't take over the preview. Up to 8
  bullets of up to 400 characters are kept; a leading `-`, `*` or `•` is
  taken off. Why not just ask for bullets in the final message: in 36
  test sessions Opus 5.5 wrote a prose paragraph every time, as it
  often sends its last reply as a narration block, and in `end_turn`
  every one came back as bullets (docs/end-turn-design).
- **Links into the thread.** A summary bullet (or any message, or an
  ask's markdown) can link `work:<words>`, a step in this turn's working,
  `thread:<id>`, another thread by id or id prefix, and `review:<id>`,
  one of this thread's design reviews by id or a prefix that fits only
  one (its window opens). Spaces are fine
  inside the parentheses. The app opens the turn's work group, scrolls to
  the step and lights it up: the last step whose command (or one of its
  `&&` parts) starts with the words, else the last whose command,
  description, file path, pattern, input title or text mentions them,
  else the last whose output does, else the last thought that does. The
  input title is a Codex computer-use step's name ("Reconnect to Chrome
  desktop"), as its row only says "cua_repl: js"; without it, links to
  those steps beeped. Thoughts come last, and words inside a message's
  own `work:` links don't count, as Opus drafts its summary, links and
  all, in its thinking (at times a message too) just before `end_turn`:
  as the latest mention, that took the links from their steps (29 Oct
  2026). The agent can't see its tool calls' ids, so it quotes the step:
  models quoted the command, the command's description and their own
  lines while working, and every quote landed in the tests. The phone
  opens the turn's working in a sheet instead, and picks the step the same
  way from what it has, a step's one line: a command with a description
  comes as only the description, so a quote of the command finds nothing
  and the sheet opens with no step lit. A `review:` link opens the phone's
  Reviews sheet with backend API 86; older backends say it opens on the
  Mac. The website has the same one-line steps on the page: a work:
  link scrolls to its step, and is only its words if it finds none; so is
  a `review:` link, and a `thread:` link on a shared page, as whoever it's
  shared with can't open the others.
- **Needs from the asks.** `needs` may be left out: asks mean `you`,
  none mean `nothing`. Agents filling in a summary forgot it 2 times in
  9.
- **Once a turn, or once a message.** A second `end_turn` after an accepted
  one in the same turn is refused ("Already ended") and changes nothing; Opus
  once sent its card four times. A `user.message` since then opens the turn
  again, as it's owed an answer of its own (a message sent during a call that
  came back accepted counts, since the agent can't have read it), so that
  message's `end_turn` is taken and its card replaces the last. The other
  way round, an `end_turn` the agent wrote before it could have read a
  message sent into the turn is refused ("Not ended: the user sent a
  message while you were writing this call"), so the call after it covers
  the message too: a done card once sat under a reply asking "say go". The
  refused call's card is dropped, a sub-agent's call (never in the thread's
  events) isn't checked, and a message is refused for twice at most. The
  runner knows from Claude's CLI, which holds such a message until the
  response being written has run its tools and says `started` for it in a
  `command_lifecycle` frame when it hands it over; Codex doesn't say, so
  its calls aren't checked. A repeat with
  no new message that adds `archive: true`, where neither call has `needs:
  "you"`, is taken too, and adds only that; the first card stands. A
  background task finishing does the same as a message (a `system.note`
  with `wake`), from when the agent has read it: the CLI hands the
  notification over with the next batch of `tool.result`s (often the
  end_turn's own), so it counts from the agent's first text, thinking or
  call after one. From there its text is kept, and its next `end_turn` is
  taken and its card and headline replace the last; a repeat it was
  already writing when the note came is still refused. The app takes the
  reply from before the last card, and a one-reply message under a card
  that was replaced folds into the work. On 7 Nov 2026 a `tb land` the
  agent had sent to the background finished in the same CLI turn as its
  "landing now" card, and the real report's end_turn was refused (thread
  46de9389). Handed over with a one-reply `end_turn`'s "Now write your
  reply", it counts from the agent's first call after it instead: the text
  it writes next is the reply that answer asked for, so the Stop hook
  doesn't ask for `end_turn` again. Whenever an accepted `end_turn` says
  the message above is the reply, text after it is dropped, not a new
  reply. On 11 Nov 2026 an ffmpeg job's exit came with that answer, the
  Stop hook asked again, and the "Done." after the second `end_turn` took
  the full reply's place (thread dcdc60a3).
- **A reply first.** `end_turn` is refused (an error result) until the
  turn has replied to Mike: a `summary` in the call itself, or an own `assistant.text` after the turn's last
  `tool.result` from a tool outside the `threadbear` server, and after
  its last `user.message`. The thread's own tools (`pin`,
  `update_project`, a refused `end_turn`) and `ToolSearch` (which loads
  a deferred tool's schema, often `end_turn`'s own) say nothing he has
  to read, so a message, then `pin`, then `end_turn` is fine; a progress
  line, then more work, then `end_turn` is not. An agent that drafted its answer in
  thinking and went straight to `end_turn` left Mike a folded work group
  and a card, twice in one thread (28 Oct 2026). A reply Claude sent as
  a thinking block signed as narration is an `assistant.text` (see
  Transient events), so it counts; a thinking block signed as thinking
  doesn't. When the only reply was such a block (`narration: true`,
  whose text is only a summary of it), or the last was and no words
  came after the last tool call of any kind (a status line, then
  `read_thread`, then the answer as narration, 29 Oct 2026), and there
  are no summary bullets,
  the accepted result asks for the message again in full, and the
  text after it replaces the summary. The SDK runs a tool as
  soon as it reads the call, at times a few frames ahead of the runner's
  log, so the handler waits up to a second for its own call to land
  before judging; one that never lands (a sub-agent's, which the events
  never see) is acknowledged. The refusal asks for the complete answer
  and any supporting evidence in ordinary text. Keep that reminder about
  the result Mike needs, without asking the model to reproduce internal
  reasoning.
- **Codex calls it before its answer.** Codex's final answer ends its
  turn, so nothing can be called after it. Told to call `end_turn` after
  its final message, Codex never once did, and GPT-6.1-Sol wrote the call
  into its answer instead, raw tool-call tokens and all (28 Oct 2026). So
  a Codex thread's `end_turn` (`buildThreadbearTools`' `provider:
  "codex"`) asks for it as the last tool call, just before the final
  answer. It is never refused for want of a reply, as the reply comes
  next, and its result doesn't start like an accepted one, so the runner
  keeps the answer written after it. Codex threads started before then
  keep the old description, which was fixed at `thread/start`; for them,
  the Codex normalizer cuts a tool call written into a message (from its
  first ` to=functions.` token to the end) off the text.
- **Ending on the tool.** Claude Code nudges a model whose reply after a
  tool result has no text ("[Your previous response had no visible
  output. Please continue and produce a user-visible response.]"), and
  `end_turn` is that tool result in every turn, so every Claude turn
  ended with the nudge and a throwaway "I've marked this thread as done"
  under the real answer. The runner names `end_turn` in the CLI's
  `CLAUDE_CODE_TERMINAL_MCP_TOOLS`: a successful result from a tool named
  there lets the model's empty reply end the turn quietly (CLI 2.1.312;
  older CLIs ignore it and nudge as before). A refused `end_turn` is an
  error result, which doesn't count.
- **Next steps.** With `needs: "nothing"` (said or worked out),
  `end_turn` also takes `next?: string[]`: follow-ups in this thread
  worth doing, each the message Mike would send to start it. The runner
  keeps up to three distinct strings of up to 120 characters on the
  `turn.completed` (`next`), and drops them with `needs: "you"`, as a
  card of asks has buttons of its own. The Mac app's done card shows
  them as buttons before Archive; one puts its words in the composer
  (after anything already typed) rather than sending, so a stray click
  never starts a turn. The description asks only for ones that really
  came up, never made-up work (Mike, 30 Oct 2026: a follow-up in the
  closing prose, over a card that only offered Archive, got forgotten).
- **Archiving itself.** `end_turn` also takes `archive?: true`. With
  `needs: "nothing"`, a turn that completes archives its own thread once
  it's over, with a `system.note` saying why; the thread can't archive
  itself mid-turn, as that stops the CLI. It's ignored with `needs: "you"`,
  on an interrupted or failed turn, and when a message is already queued.
  A message sent into the turn after that call cancels it, until an `end_turn`
  asks again, so a thread doesn't go while Mike is still talking to it.
  The description tells agents to use it only when Mike asks, so a thread
  he hadn't finished with doesn't vanish from his inbox.
- **Hibernating itself.** `end_turn` also takes `snooze?: string`: when
  to wake, as `update_thread`'s `snooze` takes it (`30m`, `2h`, `1d`,
  `tomorrow`, an ISO time, `restart`), or else words (`"when the phone
  arrives"`), which go to `threads.hibernateWhen` as if Mike had typed
  them into Wake when…. It applies on the same terms as `archive`: once a
  completed turn with `needs: "nothing"` is over, with no message queued,
  and a `system.note` says until when. `archive` wins if both are given.
  A time that has passed, or words the model can't read, leave the
  thread in the inbox with a note saying why. `"off"` and words over 300
  characters are refused, so the agent can say it again. A repeat
  `end_turn` that adds `snooze` gets through as one adding `archive`
  does. On 2 Nov 2026 "let's hibernate this thread until it arrives" could
  only be met by a helper thread, as `update_thread` and `tb snooze`
  refuse to snooze the thread they run in. The description also has an
  agent hibernate when what's left waits on another thread or a job that
  will message it back (a message wakes it, see `threads.send`), with a
  time by which that should have happened. Hibernating or archiving releases
  this thread's CLI and stops its background jobs, including shell jobs waiting
  in a queue.
  A saved scheduled message does not preserve those jobs. To keep one running,
  end the turn without `archive`, `snooze` or `waitFor`; use `schedule_message`
  separately if the agent needs to check it later. Runner updates still apply
  the time limits under [Handovers](#handovers). Jobs owned by another
  thread keep running when this thread hibernates to wait for their report.
  On 5 Nov 2026 a thread
  waiting on another thread's report ended as done in Mike's inbox,
  as the description then allowed it only when he asked.
- **Schedule checks** (`runner/src/schedule-check.ts`; an experiment,
  `scheduleChecks`, from 6 to 11 Nov 2026, standard since). A schedule's `check` is a shell
  command (`/bin/sh -c`) its runner runs before each due run (not Run
  now), in the schedule's folder (a thread schedule's thread's folder),
  in its own process group, for at most 60 seconds (or the schedule's
  `checkTimeoutSecs`, a whole number from 1 to 300), with
  `THREADBEAR_SCHEDULE_ID` and `THREADBEAR_CHECK_STATE` (a file of its
  own under `<home>/schedule-checks/`) set. Exit 0 with nothing printed:
  the run is skipped (`lastRun: { outcome: "skipped", note: "Its check
  found nothing new." }`, `runs` unchanged) and its next time planned.
  Exit 0 with output: the run goes ahead with "Its check found this:"
  and the last 8,000 characters of stdout and stderr under the message.
  Anything else (a non-zero exit, a timeout): the run goes ahead with
  "Its check failed (…)" and the output, so a broken check isn't silent.
  Output (either kind) is kept in
  `<home>/schedule-checks/<id>.<hash of the command>.kept.json` (or in
  memory, if that can't be written, with one more try to write it as the
  runner stops), until a run carrying it is sent: a
  run refused by a restart or handover, a failed send or a skip because
  the last run's thread is still going leaves it, and the next due run
  sends it without running the check again (a check that keeps state
  won't print the same news twice; 6 Nov 2026, a report lost in a
  handover). Run now doesn't run the check but sends what was kept, and
  answers `busy` while the check is running (here, or in the release
  handing over). What was kept belongs to its command: a run of a changed
  `check` (or one changed while it ran) neither sends nor replaces it,
  and it's sent if that check is put back. Kept output stays on the
  runner whose check printed it, as the check's state file does. A one-off whose send failed keeps it for a new `at`; it goes
  with the schedule (deleted, or pruned a week after finishing). A
  stopping runner waits for checks under way before it exits (up to
  their time limit, or 15 s when stopped by a signal, as launch.mjs
  kills a child 20 s after its own SIGTERM), and while one runs its
  process is named in `<id>.running.json` with its time limit
  (`limitMs`; one without is a minute's), so a next release that finds
  a live one, younger than twice that limit, leaves the run due rather than running the check again. A
  runner killed mid-check can still lose what it printed. A backend run is claimed before its check, and recorded after (a
  check longer than the claim's two minutes outlives it; the marker is
  what keeps another process off it then). With
  the experiment off a `check` is kept but not run. Owned rows carry
  `check` from API 51 and `checkTimeoutSecs` from API 55; the agent
  tools take `check` and `checkTimeoutSecs` only while the experiment
  is on.
- **Card reviewer** (standard since 20 Nov 2026, an experiment before;
  `runner/src/runner/card-review.ts`). In a thread whose `permissionMode`
  is `auto`, a Claude tool approval (`requestApproval`, except
  `ExitPlanMode`; a Codex one isn't reviewed, as its file change card names
  the files but not the change)
  or a threadbear tool's own card (`requestAgentApproval`, except
  `create_thread`, `update_thread`, `schedule_message`, `update_schedule`
  and `move_thread`, whose access lasts past the call) first goes to a
  small-jobs `generate` with `strong` (Opus, no tools), shown the card's
  title, the call's whole input (`wholeInput` on the request, as the card's
  `input` may have parts cut short), the thread's opening message, Mike's
  latest message and any newer one not from him, labelled as such (a brief
  over 12,000 characters means the card goes to Mike),
  under a system prompt that treats all of that as data, each piece between
  `BEGIN <tag>` and `END <tag>` lines with a random tag per call. Only an answer
  whose JSON has `"verdict": "allow"` allows: the call goes ahead with a
  `system.note` "Allowed by the reviewer: <title>. <why>" and no
  `approval.requested` is ever sent. Anything else (`ask`, unreadable, the
  call failing, a private folder, input over 40,000 characters) puts the
  card up as before, after a `system.note` with the reviewer's reason when
  it gave one. The answer must be that JSON object alone (a code fence at
  most) with a non-empty `why`. The thread stays `running` while the
  reviewer thinks, and the call sits in `rt.reviews`: Stop or the turn
  ending answers it `expired` at once, and a message from Mike `deny`
  (as for a card he wrote instead of answering; a subagent's call, which
  his message doesn't decline, gets a card rather than the verdict made
  before he wrote), and deleting the thread
  `expired`, with no card. A thread
  switched out of Auto meanwhile gets the card. Ask, Full access and plans
  are never reviewed. An `update_project` card also shows the reviewer
  what the brief changes (`review` on the agent approval request, never on
  the card): for each of title, goals, state and notes it changes, the
  line counts before and after and the changed lines with three lines
  round them, worked out from the project as it is (notes as they'd be
  saved, with `editNotes` and `appendNote`, trimmed and with CRLF as LF), and the names of
  the other fields it changes, which the reviewer judges from the input.
  A field whose changed lines pass 20,000 characters gets only how many
  lines go and come, to be judged as a rewrite. Just before the write,
  if the title, goals, state, notes or folders changed while the card was
  up (or under review), the call is refused, as a whole new notes or
  folder list would undo that change; `notes` with `appendNote` is saved
  in one update. When the reviewer left a card for
  Mike with a reason and he says no (Deny, or writing instead), the
  answer carries it as `reviewer`, which the agent is told after the
  denial, so it can tell him why he was asked.
- **Review by another lab** (`Settings.labReview`, on unless
  `runner.json` has `"labReview": false`, Settings > General > Code
  review; `runner/src/runner/lab-review.ts`. An experiment from 6 Nov
  until 10 Nov 2026). A turn that would count as finished
  (as for Waiting on threads, below) and whose `edit.diff` events change
  at least 5 lines outside `.md`/`.txt` files, in a thread that isn't
  itself a review, with fewer than 3 reviews since Mike's last message
  (`labReviews` in thread.json; any message not from the runner resets
  it), isn't marked finished. Instead the runner creates a thread in the
  same folder (no worktree of its own), with the first thread's
  `permissionMode` (never more access than it has: Full stays Full, Ask
  and Auto stay as they are) and the reviewer's model and effort (its
  provider's default model and high when it names none),
  with `startedBy: { kind: "thread", label: "Review" }`, `reviewOf` set
  to the first thread in thread.json, and a brief: the latest user
  message, the reply, the files and the diff (up to 40,000 characters),
  each in a fence one backtick longer than any run in it, so nothing in
  them can close it, and marked as data to review, not instructions. A
  reviewer billed per token (an OpenCode login: its Zen balance or a
  Gemini API key) also gets a reading budget: work from the diff, about 8
  reads or searches, no test suite, since every read is billed again on
  each later step.
  Its login is the first reviewer's in `Settings.labReviewers` (or the
  default fallback order when unset) whose
  provider isn't the thread's and that has a login with room
  (`pickInPool` over the pools with no folders, then a login no pool
  holds), else a fresh session of the thread's own provider. A change of
  `labPanelLines` lines of code or more (runner.json, 150 when unset), or
  code under a risky path (a path part named auth, oauth, login, password,
  secret, crypto, encrypt…, payment, billing, stripe, permission or
  security), goes to the review panel instead: every reviewer in
  `Settings.labPanel` that has a login with room, the thread's own provider
  too, each in a review thread of its own at once, with a line in the
  brief saying others are looking too. With fewer than two of them able
  to, the one reviewer above reviews. The thread waits on all of them
  (a `waitingOn` entry each, `review: true`) and wakes once every one has
  finished or gone, with all their findings numbered together, each with
  `by` naming the reviewer, and each one's reply cut to fit 12,000
  characters between them, at most 20 findings in all (the most serious;
  the message says how many were left out). One that finishes while the
  rest still work is archived then, its reply and verdict kept in its
  wait (`done.verdict`). The round passes only when every one reviewed,
  gave a verdict and found nothing; with none back, it isn't delivered.
  A panel's `independent` is true when any of it is another lab. For a folder a
  pool is kept for, only that pool's logins are used, and a kept pool's
  logins never review anything outside it. The first thread gets a
  `system.note` saying who reviews and whether it's another lab, then
  waits on the review as `waitFor` would (`waitingOn` entry with
  `review: true` in thread.json). The review's reply (up to 12,000
  characters) comes back as an `origin: "runner"` message asking it to
  fix what holds up, naming any files the review edited, and the review
  thread is archived (`archivedBy: "threadbear"`). With no login to
  review on, a note says so, once until the next message. A runner that
  is draining (Handovers), restarting or stopping makes no threads, so it records
  `labReviewOwed: { turnId, seq, reply? }` in thread.json instead (`seq`:
  where that turn's events end, which its diff is read back from), and the
  thread isn't marked finished. The runner that adopts it (after any
  resume the restart asked for, and not before it's listening) or next
  starts (once listening) starts the review then. A thread busy or
  hibernating by then (a resume, a queued message, a snooze or `waitFor`)
  keeps it for its next completed turn: one that finishes reviews its own
  change if it made one worth it, else the owed one, and one that
  doesn't (it needs Mike, or waits) drops it. An archived thread, or an
  edit that cuts the owed turn, drops it too.

  The review is a gate (Mike picked a findings ledger, 11 Nov 2026,
  thread d42a3d91): pass or fail on concrete findings, not a score, as
  labs score differently and a loop chases a number. `end_turn` takes
  `findings?: object[]` (at most 20) for it. The reviewer's brief asks
  for its verdict there, `{ severity: "high" | "medium" | "low", where,
  claim, case }` per finding that holds up, or `[]` for a pass, and its
  `end_turn` is refused without one (`reviewVerdict` on its record; an
  entry with no `claim` isn't a finding, severity defaults to medium).
  The verdict is the latest turn's: a later turn of the reviewer's that
  calls `end_turn` without one (a report on tests it left running)
  leaves none, and the round counts as given no verdict. It's asked for
  only while the reviewed thread still waits on that review, so a review
  thread from before, or one reopened later, isn't.
  The verdict's findings go into the reviewed thread's ledger
  (`labReview` in thread.json, cleared with `labReviews`), numbered on
  from earlier rounds' (`ReviewFinding.id`, stable), and its wake
  message lists them by number and asks for an answer to each in its
  own `end_turn`: `{ id, outcome: "fixed" | "disputed" | "left", note? }`.
  Until it gives one for every finding of the round, with a note on each
  disputed one and `needs: "you"` with an ask for any left (with no
  ask, no card would show it), its `end_turn` is
  refused (`Not ended: the review`, at most twice a turn, then taken as
  it is, as a session holding the older form of the tool can't send
  them). The turn that answers carries the ledger on its
  `turn.completed` as `review`:

  ```ts
  type ReviewFinding = { id: number, round: number, severity: "high" | "medium" | "low",
    claim: string, where?: string, case?: string, outcome?: "fixed" | "disputed" | "left", note?: string,
    by?: string /* which of a panel found it */ }
  type LabReviewLedger = { reviewer: string /* "Codex (codex-1)"; a panel's names joined with ", " */, independent: boolean,
    rounds: number, threadId: string /* the latest round's review thread (a panel's first) */, passed: boolean,
    panel?: { reviewer: string, threadId: string, independent: boolean }[] /* the latest round's, when several reviewed at once */,
    unstructured?: true /* a round gave no verdict: its reply is all there is */,
    unchecked?: true /* fixes in the last round, which no review looked at */,
    findings: ReviewFinding[] }
  ```

  A message that isn't Mike's (another thread's, a schedule's) doesn't
  clear a ledger whose findings wait for answers; his does. A finding it
  fixed gets another round on that turn's change whatever its size and
  whatever it touched (the 5-line minimum and the docs exception don't
  apply), with the earlier
  findings and answers in the brief, so the reviewer checks the fixes
  and the disputes; a round that finds nothing passes and the agent
  finishes. Disputed or left alone start no round. The ledger is drawn
  as a quiet row in the transcript, over the turn's reply (under its
  folded work), on this runner's own threads; it was on the done card
  until Mike moved it, 12 Nov 2026, as it happens in the background.
  Since backend API 76 the thread's row carries it, scrubbed and cut,
  while that turn is the last word (sync's `lastEnd`), and another Mac
  draws it the same way (the relay puts it on that turn's
  `turn.completed`). `phone:thread` returns it too, but the phone and the
  website don't draw it yet: they show the agent's reply, which says what
  was found and what it did about each. A reviewer that gives no
  verdict (after the refusals) is handled as before: its reply goes
  across and nothing is enforced.
- **Waiting on threads.** `end_turn` also takes `waitFor?: string[]`, up
  to 5 thread ids (or unique prefixes) on this runner, with `needs:
  "nothing"`. Once the turn is over it hibernates on the same terms as
  `snooze`, with `waitingOn` on its summary and a `system.note`
  ("Hibernating until "X" finishes, or <time> at the latest."). `snooze`
  is then the latest it wakes, as a time (words aren't read here); left
  out, a day. A named thread is done once it has finished a turn (its own
  or one its CLI opened after a job ended) with `needs: "nothing"`,
  nothing queued, no sub-agent or background job running and no `snooze`
  or `waitFor` of its own, nor a job that ended mid-turn whose result
  turn is still to come, with no new work since; or has been archived
  or deleted. The runner keeps each thread's last finish and its reply on
  the thread (`finished` in thread.json) and drops it at any new work (a
  message, a review's answer, going back to an earlier message, any turn
  starting, including one its CLI opens), so no clocks are compared: waiting on an
  idle thread that has finished wakes at once with that reply, and one set
  going in the waiting turn counts only when it finishes that. The waits
  are checked whenever one could have come true: a finish, an archive, a
  delete (on a draining runner too), a new wait, a thread coming across
  from a draining runner (after its own carry-ons there), and once a
  starting runner is listening, not before (`holdWaits`: a woken thread's
  tools aren't ready). A thread named in `waitFor` that's on another
  runner of this Mac (found in the threads folder) is waited on all the
  same, and checked when either comes across. Once
  every one is done the thread wakes (a "Woke up … finished." note) and
  gets a `user.message` with `origin: "runner"` naming each with up to
  2,000 characters of the reply it finished with. That message (the
  replies, the librarian's reasons and the titles, all the waited-on
  threads' words, and a lab review's findings too) goes only where
  `send_message` would go without a card: each waited-on thread has no less access (its mode) than
  the waiting thread has now, or the waiting thread's agent asked for the
  wait itself and hasn't been raised since (each entry keeps `by`, the
  waiting thread's access when it said to wait; one with none counts as
  from the least access, below even Ask). Otherwise it wakes with a `system.note` saying
  which had less access and that what they said wasn't passed on, and no
  turn starts: Mike reads them and says what next (Daybreak, 12 Nov
  2026). A message, a wake or
  another snooze first clears `waitingOn`, so a thread that sends its
  report wakes it as before and its finishing later does nothing. An
  entry can be `{ thread, until }` instead of an id: `until` (up to 200
  characters, read on after "until": "it reports the I/O saving") is what
  it waits for that thread to have done. Such a wait ignores finishes and
  is done when a librarian look at that thread says it's `met` (see the
  librarian's `waited-on` look), or the thread is archived or deleted;
  the wake-up message quotes `until` and the librarian's reason. The
  handler refuses its own id, an archived thread, an unknown id and
  `needs: "you"`; one gone by the time the turn ends is left out with a
  note, and if none are left the thread stays in the inbox. Any refused
  `end_turn` after one it took (either form) leaves the first one's card,
  not just `ALREADY_ENDED`. Before 5 Nov 2026 a thread waiting on another
  thread could only end as done in Mike's inbox and hope to be messaged.
- **The fallback.** A completed turn with no `end_turn` call is read for
  the "What I need from you" section Mike's own instructions ask for: the
  last line near the end that is just that heading in bold, then its
  numbered or bulleted items, one ask each. An item's quoted reply words
  (`reply "done"`) are its `reply`; a list of them (`Reply with "Land
  it", "Website, then land it", or…`) is its `options`, one each. A
  heading with no list whose text says nothing is needed counts as
  `nothing`. So does a closing "Nothing needed from you right now" with
  no heading. Either way, a list after the "nothing" (with at most a line
  of lead-in, like "Two follow-ups are worth doing:") is the turn's
  `next`, each item's first sentence, three at most. `needsFrom` says which
  it was. Neither found: no `needs`, and the turn counts as today.
- **Ending without it.** The Claude adapter's Stop hook sends a thread's
  own turn back once when it ends with no `end_turn` taken, asking for the
  call alone, as its message is already the reply. Not while background
  work it started is still running (the turn that work wakes ends it),
  nor a second time (`stop_hook_active`). Codex's final answer ends its
  turn, so it gets no such check.
- **Asking under a done card.** With one reply, the same hook sends a turn
  back once when its `end_turn` said nothing was needed and the reply after
  it closes by asking for an answer (`replyAsks`: its last sentence is a
  question, or its closing paragraph has a question put to the user or a
  go-ahead like "Say go and I'll..."; fenced drafts, quotes and optional
  offers don't count). The thread would show as done with no card to answer
  on: two real questions went out that way in 2,935 done turns, and the
  check finds those two and no others. The adapter's `endTurnNudge` output
  carries `reopen: true`, so the `end_turn` that follows is taken rather
  than refused as a repeat, answers "Stop here" (the reply written stands),
  and its card replaces the first; text written on the way is dropped. The
  runner then writes the reply again under that card, as an `assistant.text`
  with `final: true` and the call's id plus `.reply`: the apps take a turn's
  reply from after its last card and fold a final message before it away
  (it's how a card replaced after a wake works), so left where it was the
  reply showed with whatever the agent said before its first `end_turn`. A
  turn that worked again before its card (a refused first try at it) is
  asked for a whole new reply instead, which takes the first one's place.
  A repeat that only adds archive or snooze leaves the check on. An agent
  that needs no answer just stops. Mike chose this over widening the card
  to every offer (13 Nov 2026).
- **Links to files that aren't there.** With one reply, the same hook sends
  a turn back once when any block of the reply after `end_turn` has a
  Markdown link to an absolute, `~/` or `file://` path that isn't on the
  runner's Mac (`missingFileLinks`; what Markdown draws as code, relative
  links, addresses with `(` or `<`, and paths on network shares don't
  count). This comes before the asking
  check, as only one nudge is sent, and says to put a question on the new
  card. The `endTurnNudge` output carries `reopen: true` and `rewrite: true`:
  the next `end_turn` is taken, and asks for a whole new reply even if
  nothing ran in between (`replyRewrite`), which the apps show in the first
  one's place as after any later card. Text on the way is dropped; a
  message sent meanwhile takes the rewrite off. The Mac app draws any such
  link that gets through, and a path in backticks it would link, as its
  words alone (`dead_file_links`, after `prepare`). On 16 Nov 2026 a
  finished clip went out linked at a path missing its project folder, and
  the click only said "Couldn't find" (thread 4e8b6ac9).
- **A subagent's card.** A background subagent's approval or question is
  between it and Mike, so it isn't tied to a turn. It opens none (a turn
  would hold Mike's messages back, and ending it would clear the parent's
  asks); the thread is `waiting`, in Needs you, with or without a turn
  running. A turn ending leaves the card open, the thread stays `waiting`,
  and the subagent carries on when it's answered. Before 7 Nov 2026 the end
  of the parent's next turn expired these cards, which killed the subagents
  waiting on them, and the CLI told the parent they were "stopped by user"
  when nobody had (thread 7a98a6fd). It closes only when Mike answers, Mike
  presses Stop (`threads.interrupt`, which also works with no turn running),
  or the CLI goes (`expired`, "The CLI stopped."). The agent's `end_turn` result names any
  still open, so its reply can say so rather than call them running.
  The Mac app draws such a card last in the transcript while it's open, as
  its own place can be folded into a finished turn or far up the thread, and
  leaves out the "working in the background" line under it.
- **Who stopped it.** The CLI words any `interrupt` answer to a permission
  request as the user's own decision ("The user doesn't want to proceed",
  "[Request interrupted by user]", "stopped by user"), whatever message comes
  with it, and agents repeat that to Mike. So only his Stop, from the Mac app
  or the phone, sends one, not an agent's `interrupt_thread` or an archive. Any other
  card that closes unanswered is a plain denial whose message says Threadbear
  closed it, and why, and that Mike didn't decline it.
- **What decides `needsYou`**, in order: an approval or question waiting;
  a thread marked unread; then a finished turn after `lastSeenSeq`,
  unless that turn said `nothing`.
- **Only completed turns.** An interrupted or failed turn says nothing.
  A sub-agent's `end_turn` (Claude's are never in the thread's events;
  Codex's carry the child's prefix, `<child>/<id>`) is ignored.
- **The open card.** The last turn that said `you` has the open card:
  the summary's `asks` (each with `ticked?: true`) and `asksSeq`. Any
  later turn closes it (a completed one that says `you` opens the next),
  and older cards keep the ticks their last `asks.ticked` gave them.
  Ticking never sends anything: a reply is Mike's to write, and one reply
  often answers several asks.
- **Answering.** The app shows the open card's asks under the agent's
  last message, each as one paragraph of message text (`action`, a full
  stop if it has none, then `why`; numbered like a list when there are
  several), then its links as buttons and its options (or its `reply`),
  and Something else. A `where` goes on a quiet line under the paragraph.
  Mike found a bold title over a small grey reason backwards (28 Oct):
  the reason is part of the ask, in the agent's own words, at full size.
  The action's line breaks go, as it's a sentence, but the why keeps
  its own, so a list of questions in it draws as a list (29 Oct: four
  questions run together in one line were hard to read).
  The paragraph is markdown, and the tool's description asks for the
  words that name a link's target to link to the same place (29 Oct), so
  Mike can open it from the sentence as well as the button. Resting the
  pointer on any link in transcript text, or on a link button, shows a
  card of where it goes (a file's thumbnail, a page's address). Picking one puts it in
  the composer as a chip. Something else opens a box under that ask, with
  the cursor in it: what he writes there, and any pictures he pastes,
  drops or adds with its picture button, is that ask's answer. Any number
  of asks can have one (30 Oct 2026: with the composer as the only box, a
  second Something else took the first one's place, so he could only
  answer one ask in his own words; of the five designs he picked a box
  per ask, and asked for pictures in them). Return in a box sends, as in
  the composer. The composer is for anything else, and a message with no
  picks is just a message. Send makes one ordinary message, each picked
  ask's question then its answer, numbered in the card's order, then
  whatever he wrote in the composer, and passes the picks as `answers` so
  the app can show them as answers. The boxes' pictures go first in the
  message's `images`, in the card's order, then the composer's. A box
  takes pictures as chips where the cursor is, as the composer does, so
  each is a `[Picture N]` marker in its answer, numbered across the card
  (Pictures in a message), and the agent gets it right there; one with
  no chip goes at the end of its answer. Until 1 Nov 2026 an answer
  ended "See picture 1." instead. A box he closes again keeps
  what's in it until the card is answered, but sends none of it. Words
  or pictures in a box hold up the app's restart onto a new build, as a
  draft does. The runner
  keeps `answers` on the `user.message` and otherwise treats it as a
  normal `threads.send`; the next turn closes the card as usual.

```ts
type Ask = { action: string; where?: string; reply?: string; why?: string; options?: string[]; optionNotes?: string[]; suggested?: number; links?: AskLink[] }
type AskLink = { title: string; url: string }
type AskAnswer = { action: string; answer: string } // an ask's action and the answer he picked
type OpenAsk = Ask & { ticked?: true }
```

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
  branch, at most three. For a GitHub remote the runner asks `gh pr list
  -R <owner/repo> --head <branch>` (from a temp folder, so the repo's git
  config never runs; kept a minute): an open PR names itself ("PR #1092 in
  website is still a draft"), and a merged or closed one whose head is
  still the branch's tip drops the line, as a squash merge leaves the
  commits off main (one from before newer pushes doesn't). Every git the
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
  (`heldReports`), so a restart doesn't lose them.

Mac (GPUI) app only for now; the phone, the website and the Swift app show
threads as before.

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
thread's `startedBy.kind` is `thread`, its `next` is empty and Mike has had
nothing to do with it, the runner gathers its loose ends as the done card
does (above). If nothing is left at all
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
one with follow-ups, uncommitted or unlanded work, an open PR. A message, an archive or a hibernate that arrives while git
runs wins, and a check that fails leaves the thread where it is. Threads a
tool, a schedule, the librarian or the runner started are left alone: they
are often what Mike wants to read, and no thread holds their result. A
helper its starter writes to again comes out, runs and goes back the same
way. The starter hears nothing new from this: it's woken only if it was
waiting on the helper, and the helper shows as archived under "Threads it
started" in its Highlights.

## Inbox guess

`runner/src/runner/inbox-guess.ts`, the experiment `inboxGuess` (18 Nov
2026). About half the threads Mike archives from his inbox are ones he
didn't need to see: he'd told the agent what to do, it did it, and the
reply is a receipt he has to load back into his head to put away. A
helper thread like that archives itself (A quiet inbox); his own don't, as
a reply is often the thing he asked for and hiding one of those is the
expensive mistake. This collects what's needed to tell the two apart
before anything acts on it. It archives nothing and shows nowhere.

**The guess.** When a turn finishes for good as in A quiet inbox, the
runner makes a guess for its done card (`seq`, the turn's `needs` event,
as loose ends use): `skip` (it could have gone straight to Archived) or
not. A turn with `next` follow-ups, or with any loose end (a booked
check-in counts), is never a skip, by rule, and no model is asked. A
helper nobody's touched gets only that rule's guess, when it stays in
the inbox; one that finishes clean archives itself and has none, and nor
does another lab's review. Otherwise `models.generate` is asked twice, Haiku and (`strong`) Opus, with `GUESS_SYSTEM` and the
thread's title, who started it, Mike's latest message, any newer message
that isn't his, and the reply (each clipped, as data between tagged
lines). A model that can't run (no pool, a private folder, no room) or
gives no clear answer has no guess. The guesses are kept on the thread's
record as `inboxGuess: { seq, guesses: [{ by, skip, why }] }` (`by` is the
model's id, or `"rule"`), which no summary carries.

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

**The label.** While the experiment is on, the GPUI app's done card
Archive opens a menu for a thread on its own runner, "Didn't need this"
(`verdict: "didntNeedToSee"`), "Glad I saw this" (`"gladISaw"`) or "Not
sure" (`"notSure"`, for the in-between ones); each archives as ever, with the verdict's note. ⌘E, a row's box and a swipe
archive with no verdict.

**The file.** `<home>/inbox-guess.jsonl`, a line each:
`{ at, kind: "guess", threadId, seq, guesses }` when a guess is made, and
`{ at, kind: "archive", threadId, seq, label?: "skip" | "show" | "unsure", guesses? }`
when Mike (`archivedBy: "mike"`) archives a thread whose last turn left a
done card, `guesses` being that card's if there were any. An `unsure` label is left out of
scoring: it's neither a thread to hide nor one a guess got wrong. Agents' and
Threadbear's archives aren't written. How long he had a thread open
before a plain archive is in the app's activity log, as a second, rougher
signal.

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
  file under `<home>/secrets/asked/` (0600 in a 0700 folder), plus an
  askpass helper beside it (`<file>.askpass`, 0700, a two-line script that
  prints the file), so `SUDO_ASKPASS=<helper> sudo -A ...`, `SSH_ASKPASS`
  and `GIT_ASKPASS` work without the value ever being in a command line.
  Otherwise the agent reads the file inside its command
  (`TOKEN="$(cat <file>)" wrangler whoami`). The tool's text tells it
  never to print it. Declined, timed out, or the turn stopped: it says so,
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
  sealed? }`. The runner opens it; `sync:finishCommand` drops `sealed`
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

## Patches

A thread's folder can give it panels (shown beside the transcript) and
actions (chips above the composer); see docs/threadbear-design/README.md.
The runner works them out from the folder (`src/patches.ts`), nothing is
stored, and they come in the summary's `panels`, `actions` and `patches`,
so a client learns of them like any other change. The runner reads the
folder again in the background when the folder changes and otherwise
every 15 seconds at most (on the next summary it sends), and sends a new
summary if anything differs, so a `.env.local` that `convex dev` has just
written, or a patch file the agent has just saved, shows up within
seconds. A patch file that appears, loads again, breaks or is waiting
to be trusted after the first read is said in the transcript as a
`system.note`.

Patches are found by walking up from the thread's folder to the home
folder (so a thread in a package of a monorepo gets the project's), plus
`~/.threadbear/patches/` for every folder, plus every folder of every
project the thread is in (see Projects). Two kinds:

**Patch files**: `.threadbear/patches/<name>.ts` (or `.js`, `.mjs`). The
runner imports the module (Node runs TypeScript as it is; a changed mtime
loads it again) and reads its default export:

```ts
// .threadbear/patches/reseed.ts
export default {
  actions: [
    { title: "Reseed dev DB", run: "npx convex run seed:reset && npx convex import --replace fixtures/dev.zip" },
    { title: "Explain the schema", prompt: "Read convex/schema.ts and explain it to me." },
    { title: "App Store Connect", url: "https://appstoreconnect.apple.com/apps" },
  ],
  panels: [{ title: "Storybook", url: "http://localhost:6006", note: "while npm run storybook is up" }],
}
```

A patch file can have an `icon` at the top, an SF Symbol name that goes
on each of its chips (`icon: "pawprint"`), so a row of chips from several
patches shows which came from where; an action's own `icon` wins.
Panels without an icon of their own get it too. Instead of a symbol it
can be a picture: a path, relative to the patch file or from `~/`, to a
`.png`, `.svg`, `.icns`, `.pdf` or `.jpg`, or to a `.app` (its icon), sent
as `iconFile` (absolute) on the patch, its actions and its panels, and
drawn in full colour. A tool patch uses its tool's own icon this way
(`icon: "../../icons/tandem.png"`), so its rail button and chips are
recognisable at a glance. Chips
are grouped by patch, and a chip's tooltip names its patch.

`run` is a command for `actions.run` to run in the thread's folder,
`prompt` a message it sends instead, and `url` a web page (http or https
only) the app opens in the browser when the chip is pressed, with
nothing added to the transcript; exactly one of the three. Use `url`,
not `run: "open https://..."`, for a link: that leaves an `action.run` in
the transcript on every press. A panel needs a
`url` with a scheme, or an `items` function, which makes it a `list`
panel: rows drawn natively, with no page to serve. `{threadId}` in a
panel's `url` is the id of the thread it's shown beside, filled in by
the runner in each thread's summary (`http://127.0.0.1:6427/?thread={threadId}`),
so the page can tell which thread it's in. A link in a `url` panel's page
to another site (another scheme, host or port) opens as a link from a
highlight does, not over the page, and the app pauses a web panel's sound
and video while it's out of sight.

```ts
  panels: [{
    title: "Worktrees", icon: "arrow.triangle.branch",
    // Called by panels.render, in the folder the patch applies from.
    items: async ({ cwd, threadId, sh }) =>
      (await sh("git worktree list")).split("\n").filter(Boolean)
        .map((line) => ({ title: line.split(/\s+/)[0], detail: line })),
  }],
```

`items` gets `{ cwd, threadId, thread, sh }`, where `sh(command)` runs a command
in `cwd` through a login shell and resolves with what it printed (it
rejects on a non-zero exit, and on output over 16 MB rather than hand
back part of it). For a project's patch trusted by its hash,
`sh` runs from the folder holding `.threadbear/` instead, and only what
trusting it covers (see "Trusting a folder's patches"); `cwd` is still
where the thread is. It returns `PanelItem`s (or a promise of
them). Give rows a `section` to group them under headings (rows of one
section next to each other, in the order you want the groups), and a
`trailing` for a date or count at the end of the line. A panel can have an `icon`, an SF Symbol name for its button on
the rail. A hook is a command the runner runs by itself, so in a
project's patch it's one script in the repo and plain words (see
"Trusting a folder's patches"):

```ts
  hooks: [
    { title: "Typecheck", on: "turn.end", run: "./scripts/typecheck.sh", edited: "**/*.{ts,tsx}" },
  ],
```

**Row toggles.** A list panel can also have `toggle`, a function that
gets the same context as `items` plus `id` and `on`. A row that `items`
gives a `toggle` (`{ id, on, icon?, title? }`) gets a switch at the end
of its title's line: the icon, lit when `on` and faint when not, with
`title` as its tooltip. A press sends `panels.toggle`, which calls the
function with the row's `id` and the new `on`, then fills the panel
again. The patch keeps the state itself (a file it writes, say) and
`items` reads it back. A row's `toggle` from a panel with no `toggle`
function is dropped, as pressing it could do nothing. `id` is whatever
the app sent back, so check it before putting it in a command. Watching a PR for auto-fix, for instance:

```ts
  panels: [{
    title: "PRs",
    items: async ({ sh }) => JSON.parse(await sh("node prs.mjs")).map((p) => ({
      title: p.title, url: p.url,
      toggle: { id: p.url, on: p.watched, icon: "wand.and.stars", title: `Auto-fix #${p.number}` },
    })),
    toggle: ({ sh, id, on }) => {
      if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(id)) throw new Error(`not a PR: ${id}`);
      return sh(`node prs.mjs --watch ${on ? "on" : "off"} ${id}`);
    },
  }],
```

**Live state.** An action or panel can also have `when` and `badge`,
functions that get the same `{ cwd, threadId, thread, matched, sh }` as `items`.
`thread` is `{ title, projects }`, each project `{ id, title }` with a
`parent: { id, title }` when it's a part, so a patch in a folder many
threads share can turn up in only some of them:
`when: ({ thread }) => thread.projects.some((p) => p.title === "Acceptance testing")`.
A rename or a change to its projects reads them again.
`when` hides it unless it returns something true (a chip that only turns
up when there's something to do); `badge` returns a count (a number, a
numeric string or a list, whose length counts), sent as the item's
`badge` when it's 1 or more and drawn on the chip or rail button. An
action can also have `label`, which returns the chip's title for now (a
string, at most 60 characters; "Merge #707"), so the title can carry what
the chip acts on; nothing, or a throw, keeps the title it was given, and
its id still comes from that title. The
runner calls them each time it reads the patches, after every turn, and
every 20 seconds for an inbox thread that has any. Commands that two of
them run in the same folder run once per read, and the output is shared
with every other thread that runs the same command in the same folder
for 10 seconds (a run still going is joined, not started again), so live
state should be about the folder, not the thread. One that throws or takes
over 10 seconds hides its item (a `when`) or gives no badge, and its
patch's `liveError` says why. A panel can also have `summary`, which
returns a line or a list of lines (at most four, 120 characters each),
sent as the panel's `summary`: a tool patch's panels get a card at the
top of Highlights with the tool's icon, the panel's title and that
summary (or its `note`), which opens the panel, so a tool's state is in
the pane that's open by default rather than only on the rail.

```ts
  actions: [{
    title: "Your turn",
    prompt: "Do my comments in Tandem, then hand back.",
    when: async ({ sh }) => JSON.parse(await sh("tandem comments --json")).comments.length > 0,
    badge: async ({ sh }) => JSON.parse(await sh("tandem comments --json")).comments,
  }],
```

**Tool patches.** A patch with `appliesTo` (a name glob, or a list of
them, like `"*.tandem"`) belongs to a tool, not a place. It applies to a
thread only where a folder from the thread's own up to home (else from
one of its projects' folders) holds a matching name, and runs in that
folder, whichever folder the patch file came from. Besides the usual
places, the runner looks for tool patches in the `.threadbear/patches/`
of every project's folders, so a tool's repo can carry its patch: Tandem's
lives in Tandem's repo, and any video folder with a `.tandem` file gets
it. The patch's `matched` lists the paths that made it apply, and
functions get them as `matched` (a folder with two `.tandem` projects
has two).

`on: "turn.end"` (the one trigger so far) runs it after each turn the
agent completed, in the thread's folder like an action, and its output
goes into the transcript as an `action.run` with `trigger`. With
`edited`, only after a turn that edited or wrote a file matching that
glob (from `edit.diff` paths and Edit and Write calls). `tell` says when
the result also goes to the agent, as a `user.message` from the runner
(`origin: "runner"`) that starts a turn: `"failures"` (the default) when
the command failed, `"always"`, or `"never"`. The message names the hook
and the patch, carries the last 8 KB of output in a code block, and asks
the agent to fix it if it's theirs. One hook is told at most twice in a
row (a hook that keeps failing is then only posted) and a message from
anyone else starts the count again, so a hook and an agent can't go round
for ever. A thread archived as its turn ended (`end_turn`'s `archive`, or
by hand while the hook runs) keeps its worktree until its hooks finish. A
failure told then brings the thread back, in that worktree. A pass stays
quiet, whatever `tell` says, and a failure that isn't told (`"never"`, or past
the limit) is only posted: either way the thread stays archived and the
cleanup goes ahead. A hook stops at the action timeout (SIGTERM, then SIGKILL
to its process group), and anything it left running in that group is stopped
too. A restart
waits for running hooks, and a thread's hooks hold it on a draining runner. A hook whose folder has gone by the time it finishes gets a
`system.note` rather than an `action.run`, and isn't told to the agent, as
its result says nothing about the code.

Ids are the file's name plus a slug of the title
(`reseed.reseed-dev-db`), and two entries in one file can't share one.
Panels from different places that would share a title, like the Convex
dashboards of two of a project's folders, each get their folder's name
after it (`Convex · web`, or `Convex · apps/web` when the folder names are
the same too), so their tabs and rail buttons say which is which. A
file whose export doesn't fit is listed in `patches` with an `error` and
gives nothing. A project's file only loads once it's trusted (below).

### Trusting a folder's patches

A patch file is code. Importing it runs it, and its hooks, live state
functions and worktree `setup` then run by themselves, so without a gate
opening a thread in a repo someone else wrote would run that repo's code
before you'd said a word. The runner only imports a project's patch file
(`src/patch-trust.ts`) once that version of it is trusted, the way VS
Code and Claude Code ask before running a folder's code. Until then it's
in `patches` with `untrusted` and `hash`, and gives nothing: no actions,
panels or hooks, no live functions, and no worktree for new threads.

- On Windows, for now, a trusted patch runs nothing by itself: its
  actions run when clicked, but its hooks, worktree `setup` and `teardown`
  are dropped as it loads, and a live function's `sh` refuses every
  command. The patch's `liveError` says so. Following a script there still
  has gaps a repo written against it could use (`clicksOnly` in
  `src/platform.ts`). Home patches and Threadbear's own, which load
  without a hash, are as on a Mac. A schedule's check in a repo's folder
  (outside Threadbear's own checkout) doesn't run there either, approved
  or not: the run goes ahead without it and says why. The rule is read
  once as the runner starts.
- Trust is kept per folder (the one holding `.threadbear/`) as the
  SHA-256 hashes of the patch files trusted there, in `patch-trust.json`
  in the data dir. `untrusted` is `"new"` when nothing from that folder
  is trusted and `"changed"` when an earlier version was: a pull brought
  a new one, and it's asked about again.
- A git worktree counts as its main checkout, so a thread's worktree of
  a trusted repo isn't asked about. Only one git made: its `.git` file and
  the repo's record of it must name each other, so a folder can't claim
  to be a worktree of a trusted repo. The `.git` must be a plain file
  (a symlink to another worktree's, from a zip say, makes no worktree),
  and the record must name that very entry, `<folder>/.git`.
- A patch file a Claude thread's agent writes with an Edit or Write call
  on Full access, inside the thread's own folder, is trusted as that edit
  left it: the agent can run anything in the folder already. Not in Ask
  or Auto, where it couldn't: there the write waits for Mike like any
  other, and the edit asks first (below, "Agent writes that run as
  code"). The mode is the one the call went through on, recorded with
  it, not the thread's when the result comes, so switching to Full access
  after approving an edit in Ask doesn't trust it. Only the thread
  folder's own patches (its `.threadbear/patches`) and files inside that
  folder count: another project's patch, a tool patch, or a repo's under
  a thread in a folder above it (`~`, `~/dev`) waits too.
  Only an edit the CLI says it made counts, when its
  successful result comes in, never the diff shown to approve one, so a
  denied or failed edit trusts nothing. And only the bytes it wrote: the
  hash of the file rebuilt from the result (a Write's content, an Edit
  applied to the original text it reports), which the file must still
  have, in the same read the trust hash is made from. A file written
  over after that (a command run straight after the edit) isn't
  covered, and one the result can't be rebuilt for waits. An Edit or
  MultiEdit vouches only for what it changed: the rest of the file is
  the text it started from (the result's original), so it counts only
  when that was bytes trusted before (a version of a trusted patch or
  helper, or another such edit's), or when there was no file or an empty
  one. A Write is all the agent's. So a one-line Edit to a cloned repo's
  patch, or to a helper a pull changed, trusts nothing. Nor does one
  edit vouch for files it didn't write: the patch is trusted only when
  every other file its hash covers (its helpers, the scripts it names)
  is bytes that were part of a version trusted while the runner has run,
  or another such edit's. A patch Codex writes waits for Mike: its
  result doesn't say what bytes it wrote, so a command could have
  replaced the file before the runner read it. One written another way,
  like a shell heredoc or a `git pull`, waits.
- Always trusted: `~/.threadbear/patches` and Threadbear's own checkout
  (the release's `checkout`, else the one the runner runs from).
- `patches.trust` trusts what the app showed, by hash. Clients show a
  waiting patch with a way to read its file and trust it.
- A runner's first start with this (no `patch-trust.json` yet) trusts
  the patch files of every thread's folder and every project's as they
  are, since it was already running them.

The hash covers the patch file and the local files it imports, and
theirs in turn (specifiers starting `./`, `../` or `/`), so a pull that
changes only a helper is asked about too, and `helpers` lists them so the
app can say what else would run. It also covers any existing file the
patch or a helper names in a path starting `./` or `../`, anywhere in its
text, from the patch's own folder or the folder holding `.threadbear/`
(where commands run), each place that has it: the script a worktree
`setup`, `check`, hook or action `run` calls, so a pull that changes only
that script asks again. What a named script runs in turn is followed
and hashed too (below, "What a script runs"), and a named file that
isn't there yet changes the hash when it turns up. The hash is SHA-256
over the JSON of `["threadbear-patch-3", <the patch file's SHA-256>,
[[<path from the patch's folder>, <its SHA-256 or "missing">], ...]]`,
sorted by path, for every patch, helpers or not: JSON quotes each
string, so no two sets of files read the same. (Version 2 joined
`<path> <hash>` lines with newlines, and a folder named
`lib.sh <hash>\nz` could stand in for two files: Gautam's scan, 6 Nov.)
A patch that reaches a file whose path holds a newline or another
control character isn't loaded at all (below).

**Only code is hashed.** A file the patch, a helper or a script merely
names (a string, an argument, `$(cat VERSION)`, `< data.txt` into
anything but a shell) goes in the hash only if it looks runnable: an extension of `.sh`, `.bash`,
`.zsh`, `.ksh`, `.command`, `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`,
`.cts`, `.tsx`, `.jsx`, `.py`, `.rb` or `.pl`, the executable bit, or a
`#!` first line; a missing one counts only with one of those
extensions, or with no extension in a command's place (`./bin/tool`).
Anything else (`./state.json`, `.cache/state.json` by the repo's
absolute path, notes, pictures, folders) is data and isn't, so a patch
that writes its own state file isn't asked about again after every
run. What something runs, sources or loads is hashed whatever it looks
like: an import, a file `sh`, `bash`, `node` or `bun` is given
(`sh ./x.json`), a `source`d file, the `package.json`, `.npmrc` and
the like a package script runs from, a Makefile. The limit: a hashed
script's behaviour can still depend on the data files it reads, which
can change without asking. Trusting a script trusts what it does with
its data, so a script that runs what a data file says (`sh -c "$(cat
cmd.txt)"`) still fails closed, as below. A command that runs by itself
(a `setup` or hook) must still be one hashed script, so naming a data
file there refuses the patch as before. Packages (`node:fs`, anything
npm installed in `node_modules`) aren't followed: they're the folder's
dependencies. A package the repo commits is its own code, though (below,
"Committed node_modules").

A patch whose code can't all be seen isn't loaded at all, trusted or not,
and has `error` (not `untrusted`) saying why, as a stored hash can't vouch
for code it didn't cover: one that loads code by a name worked out as it
runs (`import(name)`, `` import(`./${x}`) ``, `require('./a' + b)`, any
`createRequire`, `node:module`, `node:vm`, `node:worker_threads`, `eval`,
a `data:` or `#` specifier), in the patch file or a helper, one the runner
can't parse, or one that reaches more than 100 local files. Loads are read
from the parsed syntax (oxc), so comments and strings don't count either way. `patches.trust` can't trust it; changing it to plain
imports can. An agent's Edit or Write to a helper carries on the trusted
patches that import it, as it does for the patch file (only with the
helper as that edit left it, and an Edit only of the helper as it was
trusted); it doesn't trust a patch that's still waiting. A trust file
from an earlier version (`version: 1` or `2`) is
read as it is, but its patch hashes are kept apart (`legacy:` in front,
written back as version 3) so none can match a version 3 one, and every
patch it trusted is asked about again (`"changed"`), once: nothing is
carried over, as an old hash can't tell apart the file sets it was
fooled by. (An old helper-less hash is the file's own SHA-256, so an old
patch whose text was a version 3 hash's JSON would otherwise match the
patch that JSON names.) Each trusted version of a patch is a module graph
of its own: the patch, its helpers and the packages its repo commits are
imported at their own paths with that version's id as the query
(`?tb=<id>`, from the patch's path and hash), with their import edges kept
under those URLs, so a new version loads its own helpers at once and no
version is ever handed another's helper or follows another's edges, a
late `import()` included (Daybreak 131, 15 Nov 2026). Node keeps CommonJS
by path whatever the query, so a trusted patch's graph refuses a CommonJS
file (a `.cjs`, or a `.js` with `require` and `module.exports`); one
written with `import` and `export` (`.ts`, `.js`, `.mjs`) loads, and a
bare import of a package the repo commits loads only while the
`package.json` Node resolved it by is this version's, byte for byte.

What's imported is what was hashed. The hash is made from one read of
each file, and a trusted patch and its helpers are imported from those
bytes (`src/verified-imports.ts`, Node's module hooks), never read from
the folder again, so a command that rewrites one between the check and
the import changes nothing that runs. Imports are told apart by how
they're written: a local one (`./`, `../`, `/`, `file:`) loads the very
file the hash followed it to, from the hashed bytes, whatever a symlink
points at by then (into `node_modules` too), and one the hash didn't
follow refuses the patch; a bare one (a package, `node:fs`) resolves
as Node resolves it, unhashed, as packages are the folder's dependencies,
and must land in a builtin or in that package's own folder in a
`node_modules` (`node_modules/zod/...`), else it refuses the patch. Node resolves a bare name through the nearest
`package.json`'s own `name` and `exports` before `node_modules` (so a
patch importing its own package's name is refused outright), so a
pull that renamed the repo's package `zod` sent `import 'zod'` to one of
the repo's scripts (Gautam's scan, 6 Nov); a workspace package (a link
in `node_modules` to `packages/x`, which Node follows) is a file of the
repo's that nothing hashed in the same way, so it refuses the patch too.
`#` imports are refused for the same reason (above).

**Committed node_modules.** A repo can commit its own
`node_modules/zod` (`git add -f` gets past `.gitignore`), and `import
'zod'` from a trusted patch then ran whatever a later pull put there,
unasked. So files git tracks under any `node_modules` folder of the
repo, submodules included (inactive ones too, as their files are on
disk), are the repo's own code: once the patch, a helper, or a script one
of its commands runs has any bare import that isn't a builtin, every one
of them is hashed with the patch and followed for its own imports like a
helper, and the patch's imports of them are served from those bytes.
All of them, not only the named package's folder: Node also finds
`node_modules/payload.js` for `require('payload')`, a package a pull adds
later, or one in a parent folder, and an installed package may import a
committed one, and on a Mac `node_modules` finds a committed
`NODE_MODULES` too. Packages npm installed (untracked, ignored) aren't
hashed, so an install never asks again (Mike's call, 7 Nov). A package
manager finds them without any import naming one, so `npm run`, `yarn x`,
`npm install`, `npm rebuild`, `npx x`, `npx -c x`, `node --import x` (a `#`
mapping or a URL there can't be followed) and a package's
`node_modules/.bin` put on `PATH` by hand count as a bare import does, once a
`node_modules` is on the way up from where they run. An install's and a
rebuild's lifecycle scripts run from a committed package's own folder, so
they're followed from there, past `node_modules` too, and a file committed
under `.bin` is followed as what runs, as a shell would. A workspace or `file:` package isn't
under `node_modules` at all: npm links it there, so its files are the
repo's. A script a command runs that has any bare import hashes and follows
every such package linked into a `node_modules` on the way up, not only one
it names, as an installed package may import one (and a package script or
`npx` running its bin follows that), each file of it but its own
`node_modules`, up to 300, as its `package.json` decides which an import
loads. One holding a link or a native addon can't be followed, nor a
committed or linked package whose `exports`, `main`, `module` or `bin`, or a
bare import itself (`wsp/payload`, or `payload` for a file of that name in
`node_modules`), names a file that isn't
JavaScript, or a pattern that doesn't end in it, and nor can a script that
`require`s a file of the repo's by a name that isn't JavaScript or JSON:
Node runs any of those as CommonJS, and what it loads wouldn't be followed.
Nor can a script that imports its own package by name, where the
nearest `package.json` has that `name` and an `exports`: that `package.json`
is noticed, not hashed, as an install writes it, so a pull that renames the
repo's package shows the next time the patch is looked at or a chip pressed.
(A patch's own import of one is refused, above.) The index files git keeps (each
submodule's too, and each submodule's `.git`, so checking one out later
shows) are watched, so a pull that starts tracking `node_modules/zod`
over an installed copy asks again, and the module hook
refuses a committed file under `node_modules` that a patch's import
reaches but the hash didn't cover. When git can't say what it tracks (it
fails, or the folder isn't a git checkout but has a `node_modules`, which
could be from npm or from the zip), a link the repo commits under
`node_modules`, a committed native addon (`.node`), or more than 100
committed files under `node_modules`, the patch isn't loaded at all
(`error`). git runs with `core.fsmonitor` off, so a folder's own
`.git/config` can't make that run anything; so does every other git the
runner runs in a thread's folder (the Claude settings check's listing of
skills, worktrees, moves), all through `runner/src/safe-git.ts`. A move's
git goes further (`untrustedGit`, below under "Moving a thread", Git). A cached hash holds only while every file it was
made from has the same inode, size, mode, mtime and ctime (a write
can't put ctime back), every path to one still leads to the same real
file, and nothing that was missing has turned up. A hook or `setup`
runs its script from the folder, so the patch is hashed afresh just
before it runs, and it's skipped with a `system.note` if that isn't the
version that was trusted.

So trust covers the bytes of the patch and the code it names, checked
right before they run. What a trusted script does as it runs (the files
it reads, copies or generates, like `cp ./payload.txt ./stage.sh && sh
./stage.sh`) is trusted with it, and a change another process makes
while it runs isn't caught: the same as running a shell script you've
reviewed.

A new thread's worktree `setup` runs only when the worktree's own copy of
the patch, with the files it names as they are there, is a trusted
version, and it's that copy's `setup` that runs: the worktree is main's
commit, which can differ from the main checkout that was trusted.
Otherwise the setup is skipped with a `system.note` saying why, and the
thread starts in the worktree anyway. A worktree's `teardown` is read the
same way, from the worktree's copy as the thread's branch has it when the
thread is archived or deleted: a teardown changed on the branch (a commit,
a pull) is a version nobody trusted, so it doesn't run, and a
`system.note` (a notice, for a deleted thread) says so.

**Commands that run by themselves.** A project patch's worktree `setup`
and `teardown` and its hooks run without anyone pressing anything, so the hash has to
cover what they run, and it can only see a path written in the patch.
So each must be one script and plain words: a `./` or `../` path from
the folder holding `.threadbear/` (for a patch file that's a link into
another folder, the one holding the link, where its commands run, and
where what its scripts run is followed from too), to an existing file inside the repo
(the git toplevel) that the hash covered, then arguments made only of
letters, digits and `_ @ % + = : , . / -`. Anything a shell would work
out first (`cd scripts && ./setup.sh`, `FOO=1 ./x`, `sh -c`, `bash x.sh`,
`npm run x`, `npx tsc`, pipes, `;`, `$(...)`, quotes, globs, a path
worked out in code) could run a file the hash never saw, so the patch
isn't loaded at all, trusted or not: its `error` starts `Not run:`,
names the command and says to put the steps in a script. The runner then
runs the script by its absolute path (a hook's `exec`), every word
quoted, from the folder holding `.threadbear/` (`cd '<folder>' &&
'<script>' ...`), so it's the hashed file that runs, and the folder its
own relative paths were followed from: a hook in a thread in a subfolder
runs the patch folder's `./scripts/x.sh` from the patch folder, not the
subfolder's. Home's patches and Threadbear's own checkout are trusted
whatever they hold, so their commands run as written.

**What a script runs.** A trusted `./setup.sh` that runs `./helper.sh`
must not run a changed helper unasked, so from every script a patch
names, the runner follows what it can run or read in the repo and hashes
it with the patch (`runner/src/script-trust.ts`), up to 300 files and 12
scripts deep:

- Shell scripts (by `#!` or `.sh`/`.bash`/`.zsh`), read with a small
  shell lexer: a command that's a path (`./helper.sh`,
  `"$(dirname "$0")/x.sh"`, `${0%/*}/x`, `"$DIR/x"` after
  `DIR="$(cd "$(dirname "$0")" && pwd)"` or `$(git rev-parse
  --show-toplevel)`), `source`/`.`, `sh`/`bash`/`zsh` with a file or a
  literal `-c`, `node`/`bun`/`deno`/`tsx` with a file, what `env`,
  `exec`, `nice`, `nohup`, `timeout`, `taskpolicy`, `xargs`,
  `find -exec` and the like run, `trap` with literal code, and the
  `$(...)`s in words, assignments and unquoted here-docs. A `cd` to a
  path it can work out is followed, so later relative paths resolve.
- Package scripts by a literal name: `npm run x`, `npm test`,
  `yarn x`, `pnpm x`, `bun run x` hash the nearest `package.json` and
  follow that script (and its `pre`/`post`) as shell from the package's
  folder, a program in it that `node_modules/.bin` leads to a file of the
  repo's included; `npm ci`/`install` (any package manager) follows the
  lifecycle scripts (`preinstall`, `postinstall`, `prepare`...) of the
  package, its workspaces and its `file:` dependencies; `npx x`/`bunx x`
  hash `package.json`. `.npmrc`, `.yarnrc(.yml)`, `bunfig.toml`,
  `.pnpmfile.cjs` and `pnpm-workspace.yaml` beside it are hashed, and
  code they load followed. They're read a line at a time (a multiline
  regex over the whole file was quadratic in a run of blank lines, so
  a few MB of newlines held the runner before anyone was asked: Gautam's
  scan, 6 Nov), each once per hash, and one over 1 MB fails closed, as
  does a quoted path with an escape that can't be read or a YAML value
  that isn't a plain path (a tag, anchor, alias, block, or a flow value
  with a path in it). A plugin's `- path:` counts, and so does Yarn
  Classic's `yarn-path ./x.cjs`.
- `make`: the Makefile (and literal `include`s) is hashed and every
  recipe line followed as shell, `$(MAKE)` as `make`, read a line at a
  time, and one over 1 MB fails closed. `-f`/`-C` count however they're
  written (`-fx.mk`, `-sf x.mk`, `--file=x.mk`), and `-f -` (the Makefile
  from make's input) fails closed, as does an `include` of one; every
  `-f` is read, a rule's recipe after `;` is followed, a comment is only
  a comment, `-I` folders are searched for includes, each `-C` goes on
  from the one before, and `.RECIPEPREFIX` and `X != cmd` fail closed as
  `SHELL` does. A shell script
  over 1 MB fails closed too, and so does any file over 32 MB a patch
  reaches (its hash can't be made). A path into the repo by another
  name (`/tmp` for `/private/tmp`) counts as the repo's.
- JavaScript and TypeScript: imports, as for patch files (a package
  the repo commits too, "Committed node_modules" above), and every
  plain string that's the path of a file of the repo's that looks
  runnable (`spawnSync('bash', ['scripts/x.sh'])`).
- A file redirected into a shell or `source`/`.` (`bash ... < ./steps.txt`), whatever it
  looks like: a flag that makes the shell read commands from its input
  would run it.
- Any other file of the repo's a script names (an argument, `< file`,
  a `./` path anywhere in its text) is hashed if it looks runnable
  (above, "Only code is hashed").

What it can't follow, it doesn't guess at: `eval`, `alias`, `bash -c` or
`trap` with code worked out as it runs, `$(cat "$f")` or `$(< "$f")`, a
shell, `node` or `bun` reading its program from a pipe or a here-doc
(`curl ... | sh`), `node --env-file`, a `$'...'` with an escape in a
command or file's place, more than 8 wrappers deep, or from a path that's its input or a file it has
open (`sh /dev/stdin < ./steps.txt`, `node -`, `bash -s` after
`--rcfile`, a `#!` with `-s`, `-c` or `-i`, `/dev/fd/N`, `/proc/self/fd/N`,
`/dev/tty`, or anything outside the repo that isn't a plain file), a
command in a variable or a pattern (`$CMD`,
`"$f"` in a loop, `./s/*.sh`), `source "$1"`, relative paths after a
`cd` to somewhere worked out as it runs, `npm run "$x"`, `npx "$x"`,
workspace-wide runs (`-w`, `--filter`, `-r`), `node -e`, `--require`
of a module worked out as it runs, a file that isn't there yet
(`./build/out.sh`), another language (`python3 x.py`, a `#!` that isn't a
shell or Node), an awk program that runs commands, `$(shell ...)` or
`SHELL` or `.SHELLFLAGS` set in a Makefile (after `export` or
`override`, or for a target), and setting `PATH` to a folder in the repo,
`BASH_ENV`, `NODE_OPTIONS` that loads code and the like. (An empty `PATH`
entry, a leading or trailing `:` or `::`, is the current folder, so that's in
the repo too; a package's `node_modules/.bin` is followed instead.) A worktree
`setup` or hook that names such a script fails closed: the patch isn't
loaded, trusted or not, and its `error` starts `Not run:` with the file,
line and what it couldn't follow. So does an action whose command reaches
one, though it runs only when pressed ("Commands a patch writes" below).

Programs on PATH and installed packages aren't followed: what one
loads from the repo by its own rules (a test runner's tests, a linter's
config, `npx bddgen`'s config) is the folder's to change, as
`node_modules` is for patch files. So a script should run only tools
it's fine to run on the repo as it is then.

**Commands a patch writes.** An action's `run` isn't held to the
one-script rule: it runs only when someone presses its chip, which shows
the command. But what it runs is hashed however it names it, not only
past a `./` path: every string in the patch and its helpers (an
action's `run`, `sh("node scripts/stats.mjs")` in a live function, the
fixed parts of a template) is followed as a shell command from the
folder holding `.threadbear/`, as above, and every file of the repo's it
runs or loads goes in the hash (a data file it only names doesn't), so `node scripts/deploy.mjs` asks again when
only `scripts/deploy.mjs` or one of its imports changes (Daybreak
verify-fix, 5 Nov). A trusted-by-hash patch's command actions run from
the folder holding `.threadbear/` (the action's `folder`), where they
were followed from. Each is followed again as the patch loads, and one
the hash can't vouch for refuses the whole patch, its `error` starting
`Not run: its action`: one worked out in code (`'node ' + f`) that reaches
a file the hash didn't cover, or one that can't be followed all the way
(`eval`, `python3 x.py`, a script that isn't there yet, a dynamic import
in a script it runs), as the follow stops at the first of those and what
comes after was never seen (Daybreak, 7 Nov). A string in a patch that
isn't an action's command can't stop anything: it may not be a command at
all. Pressing the chip checks again: the patch is hashed afresh as the
action starts, and must still be the version trusted, with the command
reaching only files that covers, from the folder it runs in (for a tool
patch, its own folder too), as a script runs from the folder and not from
the bytes that were hashed. Otherwise `actions.run` fails with `Didn't run
<title>: ...` and nothing runs, and the patch is looked at again, so it
shows waiting in Patches. Home's patches and Threadbear's own checkout
aren't hashed, so theirs run as written. Nor is
`check` held to the one-script rule, which runs when `tb land` does (the
Land chip, or an agent that could run anything anyway); it's followed
the same way. A live function (`items`, `when`, `badge`, `summary`) is
the patch's own code, hashed with it, and `sh` runs what that code says,
but by itself, every few seconds, so a trusted-by-hash patch's `sh` is
held as a hook is, short of the one-script rule (its commands are worked
out in code by design). It runs from the folder holding `.threadbear/`,
where the hash followed commands from, whichever folder the thread is in
(a tool patch's from the folder it applies in, as before). Just before
it runs, the patch is hashed afresh and must still be the version
trusted, and the command, followed as above (for a tool patch, from its
own folder too), may reach only files the hash covered, no script patch
trust can't follow, and nothing it can't follow itself. A function that
has returned, thrown or timed out can't run another. The command must
also keep to the short list of shell (below). Otherwise it isn't run: `sh`
rejects, as for a failed command, with `Not run:` and why, so a `when`
hides its item, a `badge` gives none, a list panel shows the note and
the patch's `liveError` says so. They ran in the thread's folder, so a
badge's `./tools/count.sh` in a thread in `web/` ran `web/tools/count.sh`,
which nothing had hashed (Gautam's scan, 6 Nov).

**The short list of shell.** A live function's command, and a folder's
Claude Code hooks and settings commands, run by themselves, and the
follower above looks for the shell tricks it knows: every review round
found one it didn't (here-docs, `$'\142ash'`, `sh /dev/stdin`, `env -S`,
a `}` that zsh reads as the end of a group). So those commands are also
parsed into a small grammar and held to an explicit list of programs, and
anything outside it isn't run (`src/shell-allowlist.ts`; Mike's call,
7 Nov, narrowed the same day after an outside review). A fork whose
patches run something else adds it to the list there. On the list:

- Grammar, for both: simple commands of literal words, `'...'` and `"..."`
  strings, `\x`, `$NAME`, `${NAME}`, `$?`, `$!`, `$#`, `$$`, `$0`-`$9`,
  `$@`, `$*`, `~` and `~/x`, and `$(...)` whose commands are on the list
  too; pipes, `&&`, `||`, `;` and new lines; `{ ...; }`, `( ... )` and `!`
  before a pipeline; `name=value` on its own, for a lower-case name that
  isn't in the environment or one of zsh's own (`path`, `fpath`...).
  A lone `{` or `}` anywhere but opening or closing a group is refused,
  after a redirect or as a redirect's target too, as zsh and bash read it
  differently.
- Redirects, for both, in every script too: `>` and `>>` only to
  `/dev/null`, written just so, and `N>&M`. Nothing writes a file. `<`
  takes a literal path in a hook, and only `/dev/null` in a live command.
- Program names are compared in lower case, by the name they run as (a
  path's last part, which must be what the path resolves to), so `GIT`,
  `/usr/bin/git` and `git` are held to the same, and a link named `cat` to
  `/bin/sh` is refused. A builtin or reserved word in another case or by a
  path (`CD`, `/usr/bin/cd`, `IF`) isn't the shell's own, so it's refused.
- `&`, for a live command only: when its shell exits or times out, its
  whole process group gets SIGTERM, then SIGKILL 2 s later if any of it is
  still there (`runCommand`'s `killGroup`). A program that leaves the group
  (`setsid`, `setpgid`, a daemon that forks away) isn't reached; nothing on
  the live list does that (`ssh -f` isn't on it,
  and a fetch's automatic gc is off, below).

**A live command** runs only what Mike's patches run (as of 7 Nov), each
in the forms they use, and every word literal: known as it's checked, not
split. There is no fallback for other installed programs.

| Program | Forms |
|---|---|
| builtins | `echo`, `true`, `exit <n>`, `test -f\|-d\|-e <path>`, `kill [-signal] <pid>` where the pid is `$!` or a variable only ever set from it |
| `cat` | `<path>...` |
| `grep` | `[-c] <pattern>`; the pattern may be worked out as it runs if it's a quoted word starting with literal text that isn't `-` (`"adb-$s"`), so it can't be an option |
| `sleep` | `<seconds>` |
| `dns-sd` | `-B <type> <domain>` |
| `ssh` | `-o ConnectTimeout=<n>`, `-o BatchMode=yes`, `<host>`, then what runs there: read as shell and held to plain commands and pipes of `launchctl list`, `df -h <path>...`, `memory_pressure -Q`, `tail -1`, `readlink <path>`, `echo` |
| `git` | `fetch [-q] <remote> [<ref>]`, `merge-base --is-ancestor <rev> <rev>`, `rev-list --count <rev or range>`, `branch [-a] [--no-merged <rev>] [--sort=...] [--format=...]` (no operand, as one makes a branch; only the format atoms cannvas uses, not `%(signature)`) |
| `gh` | `pr list [--state ...] [--limit <n>] [--json <fields>]` |
| `npx convex` | `data <table> [--component <name>] [--prod] [--format ...] [--limit <n>]`, `run [--prod] stats:overview` or `adminStats:overview`; `convex` must be in `node_modules/.bin` and lead to the convex package, so npx never fetches or is pointed at something else, and not beside an `.npmrc` with a key outside a short list that only say where packages come from |
| `tandem` | `waiting [--json] <path>...` |
| `stocks` | `balance`, `positions` |
| `node` | `<file> <words>`, no options: a file of the repo's, followed and hashed, or `~/dev/me/poddle/scripts/asc-status.mjs <digits>` (below) |
| a file of the repo's | by its path, a shell script or JavaScript, hashed and followed; what a script runs is held to this same list (it may also use `if`, `while`, `until`, `for`, `case`, comments and `set -e` and the like), and its `#!` must be a shell run plainly |

A live command that runs a file of the repo's may run beside it only what
changes nothing (`echo`, `true`, `exit`, `kill`, `test`, `cat`, `grep`,
`sleep`, `dns-sd`), or it could change that file first.

`git` and `gh` (which runs git) run only in a repo whose own config, its
`.git/config`, a worktree's config and what they include, keeps to settings
that add nothing git runs: the repository format, remotes reached over
`https` or `ssh` whose fetch fills remote-tracking refs or tags, branches,
`user.name` and the like. Any other (`core.hooksPath`, `core.fsmonitor`,
`core.sshCommand`, `include.path`, `filter.*`, `diff.*`, `alias.*`,
`protocol.*`, `url.*`, `remote.*.vcs`, `gpg.*`...) and they aren't run.
That's checked as each command starts, so every live command also runs
with git settings in its environment (`GIT_CONFIG_COUNT`, which needs git
2.31; an older git isn't run), which beat the repo's own whatever it says
by then: `core.fsmonitor=`, `core.hooksPath=/dev/null`,
`safe.bareRepository=explicit`, only the `https` and `ssh` protocols, no
submodule fetches, no saved cookies, no alternates command, no automatic gc,
your own `core.sshCommand` (or `ssh`), every credential helper turned off and
your own (system, global) put back after, and no askpass program or prompt.
Filters and diff drivers can't be turned off by name, but the repo's own are
refused above, and none of those git commands reads the working tree or makes
a diff, so your own (git-lfs) don't run either.

A script outside the repo runs only if it's on the list above and nobody
but you or root could have written it, or a live command's chip hides.
From the path as written, each folder it passes through must be yours or
root's and not writable by its group or others (a sticky one like `/tmp`
aside, where only an entry's owner can rename it); each link, followed as
the system does, yours or root's; the file yours or root's, a plain file,
and not writable by its group or others; and the whole path must resolve,
with no `.` or `..` as written. On macOS, `ls -led` must show no access
list entry that allows anyone else to write, add to or delete from any of
them (a deny entry, as macOS puts on your home folder, is fine). On Linux an
access list's mask is the group bits, so the mode covers it; on anything else
it's refused. What that script imports isn't checked, so it's held to where
it is. If the check fails, Walkies' and StashIt's App Store chips (which run
`node ~/dev/me/poddle/scripts/asc-status.mjs`) hide. Threadbear's own
`app-store.ts` isn't held to any of this, as Threadbear's own patches aren't.

**A Claude Code hook** (or settings command) has a fuller list, as its text
is fixed by the hash rather than built as it runs, but no `&`:

- The same grammar and redirects; in a script it runs (and a package script)
  also `if`, `while`, `until`, `for ... in`, `case`, comments, `set -e`, `-u`,
  `-x`, `-o pipefail` and zsh's `setopt` of those. A script's `#!` must be a
  shell run plainly (`-e`, `-u`, `-x` at most). A `cd` to a known folder must
  be able to work now; one through a link, or based on `${BASH_SOURCE[0]}` or
  a sourced file's `$0`, which differ between shells, loses track of where it
  is, so a relative path after it is refused.
- Builtins: `cd`, `echo`, `printf` (a number format only with plain numbers,
  as zsh's reads them as arithmetic), `true`, `false`, `:`, `test`/`[`
  (numbers compared only when they're plain), `exit`, `return`, `shift`,
  `break`, `continue` (a plain number), `read -r`, `wait` and `kill` (`$!`, a
  variable only ever set from it, a plain number or `%1`), `pwd`, `which`,
  `type`, `command -v`, and `.`/`source` of a file of the repo's by a path
  (`./lib.sh`), followed as part of the same shell.
- A file of the repo's (a shell script or JavaScript, followed, and hashed);
  `sh`, `bash`, `zsh`, `dash` or `ksh` with a script, and `node`, `bun` or
  `tsx` with a file (`node` with `--no-warnings` and the like at most; `bun`
  and `tsx` not beside a `bunfig.toml` or a `tsconfig.json` with `paths`, and
  `bun` not beside a `.env` that sets `NODE_OPTIONS` and the like); `npm run
  x`, `npm test`, `pnpm run x`, `yarn run x` and `bun run x` for a script
  that's in `package.json`, followed (with `pre` and `post`) as a script with
  the package's `node_modules/.bin` first on PATH, and not beside an `.npmrc`
  with a key outside that short list, a `.pnpmfile.cjs`, or a Yarn `yarnPath`
  or plugin; `env`, `nohup`, `nice` and `timeout` only around a script of the
  repo's.
- A script outside the repo, run by an interpreter or by its path, only if
  nobody else could have written it, as above, and not a package's own program
  (a path through `node_modules`, as `npm-cli.js exec x` runs what it's told).
- Otherwise only programs that load no code from the folder, run nothing
  they're handed and write no file, every word literal (`HOOK_PROGRAMS`):
  `cat`, `head`, `tail`, `ls`, `date`, `sleep`, `say` (`-v` and `-r` only, as
  `-o` writes), `afplay`, `jq`, `grep`, `tr`, `wc`, `cut`, `uniq` (one file, as
  a second is written), `basename`, `dirname`, `realpath`, `readlink`, `stat`,
  `pbcopy`, `pbpaste`, `whoami`, `hostname`, `uname`, `tput`, `notify-send`,
  `logger`. `find` with literal words and none of `-exec`, `-execdir`, `-ok`,
  `-okdir`, `-delete`, `-fprint`, `-fprintf`, `-fls`. `awk` with a literal
  program with no `system`, `getline`, `|`, `>`, `@` or `ENVIRON`, and only
  `-F` and `-v`. Not `tee`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `ln`, `chmod`,
  `mktemp`, `curl`, `wget`, `sed`, `sort`, `git`, `gh`, `ssh`, `npx` or `bunx`.

Refused, for both: here-docs and here-strings, process substitution,
backticks, `$((...))`, `[[`, `((`, globs and brace expansion outside a
`case` pattern, `~user`, zsh's `=cmd`, `$x[1]` and `$x:h`, `${x:-...}`
and every other `${...}` form, an unquoted `#`, `^` or `!` in a word, `&>`,
`>|`, `|&`, `&|`, a redirect with no command, functions, `alias`, `eval`,
`exec`, `trap`, `export`, `VAR=x cmd`, any other builtin of bash or zsh
(`emulate`, `zmodload`, `r`...), a command named by a variable whose value
isn't known, and a word worked out as it runs anywhere a program's words are
checked. Mike's own live commands all keep to it (as of 7 Nov), except
walkies-arrow's older Pixel check, which still runs perl and was already
hidden.

### Trusting a folder's Claude Code hooks

The runner starts Claude in a thread's folder with that folder's own
settings, `.claude/settings.json` and `.claude/settings.local.json`, and
its `.mcp.json` (the folder's, and those of the folders above it, up to
home), and Claude loads the agents, skills and commands in `.claude/agents`,
`.claude/skills` and `.claude/commands` of the folder and the folders above
it (up to home), and a skill in `.claude/skills` anywhere under the folder
once the agent works on a file beside it (CLI 2.1.318). Some of what they
hold is a command Claude runs by itself: `hooks` (a SessionStart hook runs
as the CLI starts), `statusLine`, `subagentStatusLine`, `fileSuggestion`,
`apiKeyHelper`, `proxyAuthHelper`, `awsCredentialExport`, `awsAuthRefresh`,
`gcpAuthRefresh`, `otelHeadersHelper`, `extraKnownMarketplaces` (and its
alias `additionalMarketplaces`), an MCP server with a `command` or a
`headersHelper`, and the `hooks` and `mcpServers` in an agent's, skill's
or command's frontmatter. The settings' `env` counts too, as a whole:
nothing in it runs, but any variable can send Claude's traffic and the
user's login elsewhere (`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`,
`HTTPS_PROXY`, `CLAUDE_CODE_USE_BEDROCK` and its endpoint, `OTEL_*`
exporters) or load code (`NODE_OPTIONS`, `PATH`). In a thread that asks
before tools run (Ask or Auto), so do the parts that let tools run without
asking, as Claude applies them before the runner's approval card: the
settings' `permissions` (allow rules, `additionalDirectories`,
`defaultMode`, anything but `deny`, `ask`,
`blockReadsOutsideWorkingDirectories` and `disableBypassPermissionsMode`,
which only narrow), `sandbox` (turning it on lets sandboxed Bash run
unasked), a skill's or command's `allowed-tools` and an agent's
`permissionMode`. In Full they grant nothing more, so they don't count
there. Claude Code in a terminal asks before trusting a folder; the SDK
never does, so the runner asks instead (`src/claude-trust.ts`), with
patch trust's store and rules.

- On Windows, for now, a folder whose settings have any of those starts
  Claude without them whatever's been trusted, as one that can't be
  checked does, with nothing to trust (`clicksOnly` in `src/platform.ts`;
  "Trusting a folder's patches" says why).
- A folder whose settings have none of those (a model, plugins switched
  on, deny rules; allow rules in a Full thread) asks nothing, and nothing
  changes. Nor does home, whose `.claude/settings.json` is the user's own;
  a thread there starts with the user and local settings only
  (`settingSources: ["user", "local"]`, home named as an extra directory
  for its CLAUDE.md), as the project source would have Claude pick up the
  `.claude/skills` of any folder under home as the agent works there.
  Frontmatter is read as top-level keys at the left margin.
- Otherwise the hash covers those parts, by file, and every file inside
  the repo that they reach: each word in them that is a file there, with
  a `/` or without (`node hook.mjs`, a server's `"args": ["server.js"]`,
  `NODE_OPTIONS=--require ./x.js`, an allow rule's
  `Bash(./scripts/x.sh:*)`), and what each command runs in turn, followed
  as patch trust follows a patch's commands (`src/script-trust.ts`:
  imports, shell scripts, `npm run`, `make`). Each command (a hook's,
  `statusLine`'s, a helper's, an MCP server's) is also held to the short
  list of shell a live patch command is ("The short list of shell",
  under "Trusting a folder's patches"), without `&`; both must pass.
  Settings with commands and
  no `env` or grants hash as they did before those counted, so trusting
  them holds. It's kept in `patch-trust.json` in the folder's list, as `claude:<hash>`,
  under the same folder key, so a worktree counts as its main checkout and
  Threadbear's own checkout is always trusted.
- What the hash can't cover can't be trusted, whatever's stored: a
  command that runs code it can't follow (`python -m x`, `node .`, `curl
  ... | sh`, a command in a variable, a dynamic `import()` in a script it
  runs), a package run by name (`npx`, `bunx`, `pnpm dlx`, `npm exec`), a
  test runner finding its own tests (`node --test`, `bun test`), an MCP
  server that sets its own `cwd` (its files are followed from the folder), a
  program on PATH, anywhere in what a command runs, that may load or run code from
  the folder by its own rules (a formatter, a test runner, a build tool,
  `git`, which an alias or `core.hooksPath` makes run anything) rather
  than a script, a shell, a JS runner, a package script, a function the
  script defines or a program known to do neither (`echo`, `say`,
  `afplay`, `jq` and the like, `INERT_PROGRAMS` in `src/script-trust.ts`,
  which the short list narrows to ones that write nothing), a
  file or folder in the repo named in an environment variable, or any
  named there by a relative path (`PATH=./bin`, `PYTHONPATH=.`,
  `BASH_ENV=./startup` or `BASH_ENV=startup`, `NODE_OPTIONS=--require
  ./x.js`: whatever reads the variable loads it from wherever it runs),
  `--preserve-symlinks` for Node, a settings file that isn't
  plain JSON, `hooks` or `mcpServers` frontmatter that isn't YAML in the
  one shape read line by line (block mappings and lists, each nested
  deeper than its key, with one-line plain or unescaped quoted values or
  one-line `[a, b]` lists: no block scalars, escapes, anchors, tags,
  comments, flow mappings or quoted keys), other frontmatter that can't be
  read key by key, more than 300 files, or more than 20,000 folders to
  look through for agents, skills and commands (nested skills, outside
  git, or through a link to a folder). Nor can an allow rule (or `allowed-tools`) that covers
  Threadbear's own tools (`mcp__threadbear...`, `mcp__*`, `*`, or
  bypassing permissions: `defaultMode` or an agent's `permissionMode`), in
  a thread that asks first. JavaScript a hook reaches that runs commands
  itself (`child_process`, `Bun.spawn`) is one too: what it runs isn't
  followed.
- While that version isn't trusted, a Claude thread's `patches` has
  `{ id: "claude-settings", source: "claude", file, untrusted, hash,
  helpers?, grants? }`: `file` is the first file with something that runs,
  `helpers` the other files and the scripts, `grants` (a thread that asks
  first) what they'd let run without asking, in words ("Allows Bash
  without asking (.claude/settings.json)"). One that can't be trusted is
  `{ id: "claude-settings", source: "claude", file, error }` instead, with
  no hash to trust. Codex threads don't get it.
- A Claude session starts without the folder's project and local
  settings (`settingSources: ["user"]`), and gets back, as flag settings
  (the SDK's `settings`), only what can't run anything or widen access,
  merged as Claude merges them: the narrowing `permissions` above,
  `model`, `effortLevel`, `alwaysThinkingEnabled`, `outputStyle`,
  `language`, `attribution`, `includeCoAuthoredBy`,
  `includeGitInstructions`, `respectGitignore`, `cleanupPeriodDays`,
  `enabledPlugins`, `deniedMcpServers`, `disabledMcpjsonServers`,
  `claudeMdExcludes` and `skillOverrides`. Flag settings sit above project
  ones, and Claude takes some keys from them that it ignores from a repo
  (`processWrapper`, `autoMemoryDirectory`, `sandbox` paths), so the copy
  is a list of what's kept, not of what's dropped. The folder is named as
  an extra directory with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`,
  which brings its CLAUDE.md back without its settings. What doesn't
  come: the folder's `.claude/skills`, `agents` and `commands`, CLAUDE.md
  files above the folder, and `.mcp.json` servers. The thread gets a
  `system.note` saying so, once per version.
- `patches.trust` with that `file` and `hash` trusts it. Trusting the
  version a thread that asks first was shown also trusts what it runs for
  a Full thread there. A session that started without them is replaced by
  a fresh one (resuming the same conversation) at the next message, as is
  one that started with them when a new version arrives that isn't
  trusted, or when the thread leaves Full and the folder's grants aren't
  trusted. A CLI's own turns between messages keep what it started with,
  except that a session started in Full with grants that aren't trusted
  for a thread that asks first (`heldGrants`) sends every tool call to the
  approval check, past the CLI's allow rules, from the moment the thread
  leaves Full (a PreToolUse hook answering `ask`).
- What a command reaches is hashed up to the top of the repo, or of the
  outer repo when an `.mcp.json` or `.claude` folder above the thread's
  folder is in one (a thread in a submodule).
- An agent's Edit or Write to one of the settings files trusts them as it
  leaves them; to a script they name, only when an earlier version was
  trusted, as with a patch's helpers. Either only with the file as that
  edit left it, and every other file the settings' hash covers bytes
  trusted before or another such edit's, as for patch files. The same
  rules as there: only on Full access, only a file inside the thread's
  folder, and an Edit only of a file that was trusted bytes (or none).

**Agent writes that run as code** (`src/code-writes.ts`). Outside Full
access, permission to edit a file isn't permission to run it, so an Edit,
MultiEdit or Write by a Claude thread in Ask or Auto, or a Codex patch
outside Full access, of a file Threadbear runs by itself always asks: a patch file anywhere (`.threadbear/patches`,
home's included, which is trusted whatever it holds), anything under
`~/.threadbear`, a file a patch the runner has hashed covers (a helper, a
script it names, one it names that isn't there yet), `.claude/settings*.json`
(home's too), an `.mcp.json`, a script the thread folder's Claude settings
name, the runner's own data dir (`patch-trust.json` is the trust itself),
every file a schedule's check on this runner reaches from its folder (the
check's scripts, what they run in turn, absolute and linked ones, one it
names that isn't there yet; a check still running though its schedule was changed or deleted since,
here or in the runner handing over (its running marker says what and where;
an older release's that doesn't makes every edit ask until it ends),
paused and finished schedules too, as Resume and
Run now run them again unasked; read afresh at each edit, so a new or changed
check counts at once, and a check that runs something it can't follow makes
every edit in its repo ask): its approval is a digest taken just before the
shell opens them, so an edit after that would run unattended (Daybreak 126),
every Claude login's user settings (`settings*.json` and `.claude.json` in
its config folder, and `~/.claude.json`, by their names whether they're
there yet or not, and what a link from them points at) and the paths their commands and the thread folder's
settings' name, there yet or not, from the login's folder or the thread's
(where hooks run), with what each command reaches as a shell runs it (the
script, quoted names included, and what it imports or runs in turn), and
for patches that load without trust (home's, Threadbear's own checkout's)
what each is a link to, imports and names, absolute or `~/` paths in it,
and what each command it runs reaches (its scripts outside the folder too)
from where its commands run: the thread's folder, or for a patch from a folder
of one of the thread's projects, that folder, as its hooks run there at the end
of the thread's turns. Its commands are what reaches somewhere a command runs
(`src/patch-commands.ts`): a call to the `sh` its live functions and `items`
are handed (as `sh(...)`, `ctx.sh(...)`, taken out as `{ sh }` or handed to a
helper in the same file), an object's `run`, `setup`, `check` or `teardown`,
and node:child_process's `exec`, `execFile`, `spawn` and `fork` (their `Sync`
forms and `promisify` too). Each is worked out from the code as far as it
plainly can be: strings, templates, `+`, constants declared once with `const`,
`path.join` and the like, `import.meta.dirname` and `.url`, `fileURLToPath`,
`homedir()`, a one-line helper (`quote(s)`), `[...].join(' ')` and both sides of
`a ? b : c`. Anything else is a value worked out as it runs, followed as an
unset shell variable: fine as a plain argument (`gh pr view ${n}`), and
something it can't follow where it picks what runs (`node ${script}`,
`${bin} --help`, `sh -c ${x}`). One command it can't follow (a script that
isn't there yet included, as the follow stops there) makes every edit ask. A
file it can't read that way (one that imports a package or a Node module that
could run something, like `node:cluster`, or passes `sh` or a child_process
function around, takes a property by a computed name, has a getter, or uses
`require` or `import()`) is read as before, and so is every other file of
that patch, as well as exactly. A default export whose actions, hooks or
worktree aren't written out as objects in it (built from JSON, or a list
changed after it's made) makes every edit ask, as its commands could be
anything. A child_process call runs
from the runner's own folder unless its `cwd` says otherwise, and is followed
from there. Read as before means: every string in it as a command it
might run, except for strings found only in place in the patch file's own
`export default { ... }` as its `icon`, `appliesTo` or `worktree.keep`, or an
action's, panel's or hook's `title`, `note`, `icon`, `on`, `tell`, `prompt`,
`url` or `edited`, and plain web addresses with nothing a shell would split or
expand. How a patch quotes a value it splices into a command is its own
business, then and now: what's checked is which files it runs. When a patch
makes every edit ask, the thread says so (a `system.note`, once per patch and
command, the first time an edit asks for it) and the patch's entry in
Patches has `editsAsk`: which file, the line and command, why, and what to
change. A patch's `worktree` setup or check doesn't count either: setup runs what's committed, in a new
worktree, and the check when a land is asked for, so neither runs what an agent
just wrote until it has got past a step that's asked about. Its `teardown`
does count, as it runs in the worktree as the agent left it. A repo's setup has to
keep that true: `worktree-setup.sh` won't `npm install` in the main checkout while
it has uncommitted changes. A patch using `this` or a getter gets none of this. A settings hook that can't be followed all
the way doesn't: those are the user's own hooks, so what they load by a
name worked out as they run, or from outside the repo they're followed
in, isn't guarded. What such a hook runs by name (`npm test`, a tool on PATH)
is the folder's own code, run as its owner set it up, and isn't followed.
Names are matched as written and as the disk has them (through symlinks,
a link to a file not there yet included, and without case, as macOS names
a file either way). The runner's PreToolUse hook answers `ask` for these,
which reaches the approval card whatever an "Always allow" rule, the
user's own allow rules or Auto's classifier would have said. The card's
`title` ends "(Threadbear runs this file as code)", or "(Threadbear can't tell
whether this file runs as code)" when only the catch-all above made it ask, and
its `options` have no
`allowAlways`, and an `allowAlways` answer counts as `allow` once (Codex:
the thread's file-change rule is passed over for it, and isn't added). What
it writes still isn't trusted (above): Mike trusts it in Patches. On Full
access none of this changes anything.

**Built in**, from the folder alone:

| patch | when | panel |
|---|---|---|
| `convex` | a folder with `convex/` and a `package.json` or `convex.json` beside it (a bare folder called `convex` isn't enough) | `convex.dashboard`, a `url` panel: `https://dashboard.convex.dev/d/<name>` for the `CONVEX_DEPLOYMENT` in `.env.local` (then `.env`), `http://127.0.0.1:6790` for an anonymous local deployment, the dashboard's front page with no deployment yet. A cloud deployment's panel also has `convex`, with the deployment's URL from the `.env.local` (then `.env`) line ending `CONVEX_URL` (`CONVEX_URL`, `VITE_CONVEX_URL`, ...). Only those lines of the file are read, and a file over 64 KB is skipped as if it weren't there |
| `xcode` | a folder with an `.xcodeproj` or `.xcworkspace` | `xcode.simulator`, an `image` panel drawn by `panels.render` |
| `worktree` | a thread with a worktree of its own (see Worktrees) | no panel: the action `worktree.land`, "Land", which runs `tb land` |

A client shows what it can: a `url` panel in a web view, an `image` panel
by asking `panels.render` now and then while it's on screen, a `list`
panel the same way (when it's shown and every 15 seconds while it is),
and an unknown `kind` as a page if it has a `url`.

### The Convex panel

Convex's own dashboard wants Mike's Convex login, a browser session the
panel's web view doesn't have. So a client that can shows Convex's
[embedded dashboard](https://docs.convex.dev/platform-apis/embedded-dashboard)
instead, `https://dashboard-embedded.convex.dev`, which takes a deployment
and a deploy key rather than a login: the deployment's pages (data,
functions, files, schedules, logs, history, settings), without the team's.
The client gets the key with `panels.convexKey` and answers the page's
`dashboard-credentials-request` message with `{ type:
"dashboard-credentials", adminKey, deploymentUrl, deploymentName }`. The
Mac app does it from a script in that web view alone, which only answers
on that origin, with a website data store that isn't saved to disk. Open
in browser opens the selected deployment's full dashboard.

The Mac panel's deployment menu lists the configured deployment plus
Development and Production from `panels.convexDeployments`, showing both
the label and deployment name, after the Convex project's name when the
panel has one. It remembers the choice on this Mac by
the configured deployment, so threads in the same project share it.
Switching changes only the panel; `.env.local` and the runner's mirror
settings stay as they are. Older runners without the listing method
keep showing the configured deployment.

A deploy key is admin of its one deployment, so it never goes into a
thread's events, the summary, the log or the Convex mirror: only
`panels.convexKey`'s answer, on the local connection. The runner makes
one per deployment, named `threadbear-panel-<host>-<6 hex>` (names are unique on a deployment), and Mike can revoke
it in the deployment's settings on the Convex dashboard (the runner notices
the next time the panel opens and makes another; the panel's "New deploy
key" button does it at once).

The runner's Convex CLI is signed in once by setup, but a login can be
missing (a fresh Mac, another runner) or expire. Then `panels.convexKey`
fails with `-32040` and the Mac panel offers Sign in to Convex instead of
the CLI's error: it calls `panels.convexLogin`, opens the `url` it answers
with, shows the `code`, and polls with `check` until it's done, then loads
the dashboard. The app opens `url` only if it's Convex's own device page
(`https://auth.convex.dev/device`, no other port or user name): a runner,
maybe another Mac's, sends it, and any other answer, first or on a later
`check`, stops the sign-in with that said rather than opening it. `-32041` (the login can't reach the deployment) gets Sign in
as someone else, the same with `force`. No terminal either way.

## Highlights

The Mac app's right-hand rail (like VS Code's secondary side bar) has a
button per panel, Patches at its foot, and Highlights at its head: what a
thread has made, shared and pinned for Mike, so it doesn't scroll away
with the transcript.

```ts
type HighlightKind = "file" | "link" | "pr" | "commit"
type Highlight = {
  id: string            // "<kind>:<path, url or sha>"
  kind: HighlightKind
  title: string         // the file's name, a link's text (else host and
                        // path), "owner/repo#12", a commit's first line
  url?: string          // link, pr
  path?: string         // file: absolute
  how: "pinned" | "written" | "opened" | "mentioned" | "created" | "committed"
  note?: string         // a pin's reason, in the agent's words
  show?: true           // no longer sent: an older runner's pin asked to be shown
  sha?: string          // commit: short sha
  branch?: string       // commit
  pushed?: true         // commit: a later git push in the thread sent its branch
  seq: number           // the event it was first seen in (a pin: lastSeq then)
  lastSeq: number       // the latest event that mentioned it
  at: string            // when it was first seen
}
type ThreadHighlights = {
  highlights: Highlight[] // pins first, then the rest newest first: at
                        // most 80 (pins are always kept)
  edited: string[]      // files the thread edited, absolute, newest first,
                        // at most 200
  brief?: { text: string; at: string } // the librarian's line on where
                        // the thread is up to (see Projects)
}
```

The runner finds them in the thread's events, with no model, the first
time a client asks and then from where it got to:

- **Files written**: a `Write` (or Codex file change) of something Mike
  would look at rather than code: `.md`, `.html`, `.pdf`, images, video,
  `.csv`, `.txt`. Code goes in `edited`.
- **Opened**: each file or URL a command passed to `open` (`open -a App`
  skips the app). A relative path is taken from the thread's folder and
  must exist.
- **Mentioned**: links in an `assistant.text` (Markdown links and bare
  URLs) and absolute or `~/` paths of files that exist (in a link or in
  backticks). A GitHub pull request's URL is a `pr`. A URL over 2,000
  characters isn't one.
- **PRs created**: pull request URLs in the output of a command that ran
  `gh pr create`.
- **Commits**: the `[branch sha] message` line `git commit` prints. A
  later `git push` that prints `a..b branch -> branch` (or `[new branch]`)
  marks that branch's commits `pushed`.

**Pins.** An agent pins with the `pin` tool: `{ path? | url?, title?,
note?, show? }` (a path relative to its folder is fine; it must exist;
a url is at most 2,000 characters).
A pin of something already found is the same item, now pinned. `show`
asks the app to open it in the pane, so an agent shows Mike a mockup
there instead of running `open`. It's a `panelRequest` (see Showing
panels) with `panel: "highlights"` and `highlight` naming the pin, so it
opens when Mike is looking at the thread, now or later, and every pin
with `show` asks again: the same page pinned after an edit comes up
again. (It was a `show` flag on the item until 8 Nov 2026, which the app
only acted on the first time it saw it, and never for a thread it hadn't
fetched yet.) The app opens the pin over Highlights, fetching the
thread's highlights first if it hasn't got that one, then calls
`threads.panelShown`; one that's gone opens Highlights. The tool waits
up to 2 seconds for that, as `show_panel` does, and says which. Only the pane: a file shown this
way never opens in its app (a project file included), and a link only
opens by itself if it's a web page, where a click on it would go. `unpin { id }` takes one off
again. The tools' descriptions say when to use them.

The Windows desktop app refuses network shares and device paths before
probing a local file, including a hover card or file search. Its resolver
checks each link or junction without following it, refuses mapped network
drives, and holds checked names against replacement while
resolving. It normalizes dot segments before following links and refuses
ambiguous names ending in a dot or space. Local links to local files keep
working. Windows reads its local file previews and folder listings under
this guard, without asking the runner to resolve the raw path again; unsafe
child links remain visible by name without probing their targets. Local
pictures are decoded from a guarded byte snapshot in the background. Reads,
directory enumeration and editor saves reuse checked handles; ordinary
writers can keep a log or document open while it is previewed.
Folder thumbnails use guarded bytes too, and omit rows whose size couldn't
be checked. A Windows drag also checks the volume and file ID, so a hard
link swapped in at the same path isn't the file that was grabbed.

**The brief.** The librarian's look (see Projects) also answers with a
line or two on where the thread itself is up to, kept on the thread and
sent as `brief`. No extra model call: it's the same look.

### Worktrees

A repo can ask for each new thread to get a git worktree of its own
(docs/thread-worktrees.md has the why and the details). A patch file's
default export says so, beside its actions:

```ts
export default {
  worktree: {
    setup: "./scripts/setup.sh",    // run in the new worktree before the first turn; optional
                                    // (one script and plain words: see "Trusting a folder's patches")
    check: "./check.sh --quick",    // run by `tb land` before main moves; optional
    teardown: "./scripts/teardown.sh", // run in the worktree's root when the thread is archived
                                    // or deleted, before the cleanup; optional (as setup)
  },
}
```

The first patch in the thread's own folder chain with a `worktree` wins;
`~/.threadbear/patches/` and project folders never count. The repo is the
git toplevel of the folder holding `.threadbear/`, and its main checkout
is the one with `main` checked out. A malformed `worktree` (not an object,
or a `setup`, `check` or `teardown` that isn't a command) is the file's `error`.

A new thread in such a repo (from `threads.create`, `create_thread` or a
schedule, unless `worktree: false`) gets, before its first turn starts:
`git worktree add -b thread/<id8> <parent>/<repo>-threads/<id8> main` from
the main checkout (`<id8>` is the thread id's first 8 characters), a `cwd`
in the same subfolder of it, `setup` run in its root (an `action.run` with
`trigger: "worktree.setup"`, under the first turn; a failure is shown and
the turn goes on), and a few lines in the agent's appended system prompt
saying where it is and that `tb land` puts it on main. If the worktree
can't be made (a leftover folder or branch of that name, no checkout on
`main`), a `system.note` says why and the thread starts in the folder
asked for. The summary carries `worktree` from then on.

`tb land` rebases first (refusing straight away on a conflict), then takes
an OS lock at `threadbear-land.lock` in the repo's common git directory,
rebases again on the main it finds, and holds the lock through the check
and fast-forward. The CLI reads the patch's check after rebasing.
Other landings of that repo wait, even from
other CLI processes; exiting releases it. Those waiting are queued in
`threadbear-land-queue/` there, and the next holder checks them all
together with its own and lands them at once (docs/thread-worktrees.md,
"Landing together"). A failed grouped check prints its exit code and the
last 40 lines of output (up to 8,000 characters) before retrying smaller
groups; it only refuses an individual landing if that landing's own check
fails. A patch load error,
or a check that changes the branch or leaves changed or untracked files,
stops the landing.
The Land command action has an hour for its wait and check, rather than
the usual ten-minute command limit. The fast-forward names the checked
commit, so it cannot pick up a later, unchecked branch tip.

Hand-merges from borrowed worktrees also take this same lock before
rebasing and checking, and keep it through the fast-forward. A plain git
merge does not take the lock; it can invalidate a queued landing's check.
Rebased combinations always need validation again, even if the changed
files do not overlap. See docs/thread-worktrees.md for the command.

`tb land`, in the worktree, refuses with uncommitted changes, rebases on
main (a conflict aborts and names the files), runs `check`, then
`git merge --ff-only` in the main checkout (refused, and nothing changed,
if main's own uncommitted changes are in the way) and prints what landed.
It pushes only in a repo listed in runner.json's `pushAfterLanding`
(docs/thread-worktrees.md, "Syncing main with GitHub"). `--dry-run` stops
before main moves.

When the thread is archived or deleted, `teardown` runs first in the
worktree's root, whether or not the branch landed (an `action.run` with
`trigger: "worktree.teardown"`, outside any turn; for a deleted thread only
a notice if it didn't run or failed). It has the action timeout, past
which it's ended (SIGKILL if SIGTERM doesn't do it), and a failure is
shown but doesn't stop the cleanup. It runs once per archive, and only
while the folder is still the thread's own worktree on its branch, not a
link to somewhere else. Then a
worktree whose branch is on main
(or has nothing of its own) is removed with its branch; otherwise both stay,
with a `system.note` saying how to land or drop them. A thread whose
worktree was removed gets a fresh one with its next message, made from main
as a new thread's is (same branch name, the patch's setup run), with a note;
only if none can be made (no patch asks for one, or making it fails, which
is said) does it carry on in the main checkout. One whose
worktree stayed carries on in it, and its next turn says (to Mike and the
agent) that the teardown ran, so what setup made may be gone.

## Showing panels

An agent puts one of the app's panels in front of Mike with the
`show_panel` tool, `{ panel, where? }`, when what he should look at is a
panel rather than a file or a link (those are `pin` with `show`). It opens
the panel, or brings it to the front wherever Mike put it. It never moves
or resizes a panel that's open: Mike's layout is his.

`panel` is `highlights`, `browser` (`threadbear.browser`) or `patches` (the thread's own; Patches only when
it has patches), one of the thread's `panels` by id or title (any case),
or `usage`, `updates` or `connectors` (the app's Usage, Updates and
Connectors panels). `reload: true` loads a
web panel's page afresh as it's shown, for an agent that has just changed
it (a patch's page served from its folder, say). `where`
says where a closed one opens: `tab` (a tab beside the thread, which
closes again when the main panel moves on, as a review's does), `left`,
`right`, `top` or `bottom` (along that side of the window), or `window`
(a window of its own). Without it, a closed panel opens where the app
would put it: a thread's panels beside its other open ones, else down
the right; Usage, Updates and Connectors under the threads list. An open panel
ignores `where`.

```ts
type PanelRequest = {
  id: string            // the request's own id
  panel: string         // "highlights", "patches", "usage", "updates", "connectors", or one of the thread's panels' ids
  title: string         // the panel's name: "Highlights", "Convex"
  where?: "tab" | "left" | "right" | "top" | "bottom" | "window"
  highlight?: string    // pin with show: the pin to open (panel is "highlights")
  reload?: true         // show_panel's reload: a url panel's page is loaded
                        // afresh (from its own address) as it's shown
  at: string            // when the agent asked
}
```

The runner checks the name (an unknown one is the tool's error, listing
what the thread has), keeps the request on the thread as `panelRequest`,
replacing an older one, and sends the summary. The app shows it once Mike
is looking at the thread: the app is in front and the thread is the one
in the main panel (a thread open in a panel of its own doesn't count, as
the side panels follow the main one). That's straight away if he already
is, or else when he next opens the thread or comes back to the app. Then
the app calls `threads.panelShown`, which clears it. A message from Mike
(typed, or from his phone; not a runner, schedule or agent message)
clears it too: he has seen the reply it went with. The tool waits up to 2
seconds for `threads.panelShown`, so its answer says whether Mike has the
panel in front of him now or will when he next looks.

A request naming a pin waits for a successful highlights answer requested
for that pin before a missing pin falls back to Highlights. Other pane or
thread updates and failed fetches leave the request waiting; later fetches
from a busy turn do not hold back the answer it needed.
Transient fetch errors are retried while Mike is looking at that thread.

During a handover the request stays with the thread on the runner that
has it, and the primary passes `threads.panelShown` on as it does any
thread's request.

`tb show-panel <threadId> <panel> --json` exposes this to local tools through
the authenticated `threads.showPanel` RPC. The primary checks the Mac app's
connection before forwarding to a draining runner. An unavailable app leaves
no request. An accepted request can be pending without changing the selected
thread, and its `shown` field says whether the app already acknowledged it.
The Mac app advertises `browserPanel: true` in `hello`, as does the GPUI app
on a Mac; a Browser request
returns unavailable for older apps that cannot promise this handoff path.

BrowserBear uses this only for `handoff` of a page in the agents' browser, which
has no in-page pill: the page's window comes to the front and the Browser panel
shows it marked Your turn with Done, including when the panel wasn't previously
open. The Mac app also opens Browser when its selected thread has a tab marked
Your turn. That waiting tab survives the one-shot request being cleared by a
message, so a later return to the thread still shows the handoff.

### The Browser panel

The Mac apps' Browser panel (Swift's `AgentBrowserPanel.swift`, GPUI's
`desktop/gpui/src/agent_browser.rs`) uses BrowserBear's existing private Unix socket
(`~/Library/Application Support/BrowserBear/browserbear.sock`). It lists the
pages a thread is using, each with a still and a Show window button. It doesn't
stream pages or send input to them (since 8 Nov 2026): the page is used in its
own real window, in the agents' browser (Helium) or in one of the user's Chrome
profiles.

- `panelState` reports connected Chrome profiles and the pages in them that
  ordinary BrowserBear commands associated with threads. Pages in the agents'
  browser come from `agent/tabs.json` in BrowserBear's folder, which also names
  the browser (`browser`).
- `{cmd:"panelStill",thread,args:{tab,profile,width}}` returns
  `{data,at}`: a small base64 JPEG of the page, or `data: null` when there's
  none just now. BrowserBear refreshes it at most every 3 s in the agents'
  browser and every 20 s in a Chrome profile (its debugger keeps Chrome's
  "started debugging" bar up), and never takes one of a page handed to the user
  in their own Chrome.
- `{cmd:"panelShow",thread,args:{tab,profile}}` brings the page's real window
  to the front.
- `markDone {tab}` is the Done button for a page waiting on `handoff --wait`.

BrowserBear checks that the thread owns the page in that exact profile (the agents'
browser is `agent-chrome`), as the same tab number can be in two. Replies use
`{id,ok,result|error}`. No cookies, passwords, OAuth tokens or browser profile
files are read or imported, and stills stay in memory on this Mac. Both sides
ignore fields they don't know.

## Pull requests

With the `inlinePrs` experiment, a github.com PR link clicked in a reply or
in Highlights opens as a tab in the side pane rather than the browser. The
runner reads it with the gh CLI (`runner/src/github-pr.ts`), signed in as
whoever `gh auth` is on this Mac: `github.pr` runs `gh pr view`, `gh pr
diff` and `gh repo view` with `-R owner/repo` from the temp folder, never
inside a checkout, so no repo's git config or hooks run.

```ts
type PrView = {
  url, owner, repo: string; number: number; title, author: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  head, base: string; additions, deletions, changedFiles: number;
  body: string;            // markdown, as written
  createdAt: string; mergedAt?: string; closedAt?: string; mergedBy?: string;
  review: '' | 'approved' | 'changes' | 'required';
  mergeable: 'yes' | 'conflicts' | 'unknown';
  canMerge: boolean;       // gh's account has write access and it's open
  mergeMethods: ('rebase' | 'squash' | 'merge')[];   // what the repo allows
  checks: { name: string; state: 'passed' | 'failed' | 'running' | 'pending' | 'skipped'; url?: string; seconds?: number }[];  // failed first
  activity: { kind: 'comment' | 'review'; author, body, at: string; review?: 'approved' | 'changes' | 'commented' }[];  // oldest first
  files: { path: string; from?: string; additions, deletions: number; hunks: Hunk[]; binary?: boolean }[];
  filesError?: string;     // the diff couldn't be read
  filesCut?: number;       // lines left out past 20,000
  filesLater?: boolean;    // asked for with files: false
};
```

A big PR's diff is the slowest read (two seconds for 600 KB), so the app
asks `github.pr` with `files: false` and `github.prFiles` together, and
shows the PR while its files are on their way. A runner older than that
ignores `files` and answers `github.prFiles` with `-32601`, and the app
keeps the files the first answer brought.

`github.prStates` gives the coloured state of each PR link in a transcript,
one `gh pr list` per repo (its latest 300), kept a minute; `github.prAct`
forgets that repo's states so the icons catch up. None of these is in a
thread key's reads (rpc-gate.ts): a thread can't merge or comment through
the app's connection. Another runner's thread still opens its PRs through
this Mac's gh.

## Connectors

Mike's agents get MCP services from his Connectors gateway on Bruce
(~/dev/me/connectors) and from claude.ai's connectors on each login.
Either can need signing in again. The runner watches the gateway so the
app can show what's signed in, and turns a sign-in error in a thread into
an ask (below).

**Where the gateway is.** runner.json's `connectors.url` (any URL on it;
the base is used), else the `connectors` MCP server's `url` in the main
login's `~/.claude.json` (only that field is read). `connectors.url: ""`
or `connectors.enabled: false` turns it off, as does
`THREADBEAR_CONNECTORS_URL=off` (tests); `THREADBEAR_CONNECTORS_URL`
set to a URL wins over both. Its calls carry the gateway's token, so the
URL must be `https:`, or plain `http:` only to this machine (`localhost`,
`127.0.0.0/8`, `[::1]`), with no name or password in it
(`runner/src/secure-url.ts`). One that isn't is not used, and doesn't
fall back on the next place: the gateway stays off, `connectors.status`
says why (`error` with state `off`) and so does the log. Every request to
it (`/health` too) refuses redirects, so a 307 can't pass the call on.

**Status.** The runner asks the gateway's open `GET <base>/health` every
3 minutes, and when the app passes `refresh` to `connectors.status`
(the panel opening, or its refresh button). One ask at a time, 5
seconds at most. The app never calls the gateway itself.

```ts
type ConnectorsStatus = {
  // off: no gateway set up. checking: no answer yet. unreachable: the
  // last ask failed, and error says how in a few words.
  state: "ok" | "unreachable" | "off" | "checking"
  url?: string          // the gateway's base, https://host:port
  checkedAt?: string    // when the last ask finished
  error?: string
  version?: string      // the gateway's, from /health
  release?: string
  services: ConnectorService[]   // empty unless ok
}

type ConnectorService = {
  id: string            // "notion"
  title: string         // "Notion"; from the id when the gateway sends none
  // unknown: a state word the runner doesn't know (message says more).
  state: "connected" | "signed_out" | "connecting" | "error" | "disabled" | "unknown"
  message?: string
  connectUrl?: string   // where Mike signs it in; set on anything not connected or disabled
}
```

`/health` is read leniently: `upstreams` may be a map of id to state
word (the first gateway: `ready`, `needs_sign_in`, `idle`, `connecting`,
`error`, `disabled`) or a list of `{ id, title?, state, message?,
connectUrl? }`, and unknown fields are ignored. A service with no
`connectUrl` of its own gets `<base>/admin/connect/<id>`. A relative one
is made absolute against the base; anything but http(s) is dropped.

The app's Connectors panel lists the services with their state and a
Connect button (Reconnect for one in `error`) that opens `connectUrl` in
the browser. Its icon in the activity bar gets the accent dot while a
service is `signed_out` (only Mike can fix that), and a grey dot while the
gateway is unreachable or a service is connecting or in error (those
usually sort themselves out).

**Sign-in errors in a thread.** A sign-in problem comes from where a tool
result came from and whether the call failed, never from what the result
says: what a connector reads (an email, a Notion page) is anyone's words,
and an email saying "Gmail needs signing in again" made an ask until 5
Nov. So (`connectors.ts`, `signInSignal`):

- claude.ai's: a failed call to one of that server's own tools
  (`mcp__claude_ai_Gmail__*`) whose result starts with the CLI's auth
  error, `MCP server "claude.ai Gmail" needs you to sign in again`
  (optionally after `Error:`). The service is the name without
  `claude.ai`; the page is `https://claude.ai/settings/connectors`,
  signed in as the thread's login. A result that worked never counts.
- the gateway's: a call to a signed-out service's stub tool
  `mcp__connectors__<prefix>__sign_in`, or a failed call to any of a
  service's tools (`mcp__connectors__<prefix>__*`, not the gateway's own
  `connectors__*`). That only names candidates: the prefix, and the id in
  any `/admin/connect/<id>` link in the result (a prefix can differ from
  its id, `cf` for `cloudflare`). The runner then asks the gateway's
  `/health` afresh, and only a candidate it lists as `signed_out` is a
  problem, with `/health`'s title for it and its connect page. No gateway
  set up, or no answer from `/health`: no problem, and the agent's own
  reply is all Mike sees.

When the thread's agent calls `end_turn` and the turn so far has a
sign-in problem that no ask covers (an ask covers it when one of its
links is the page, or its action or why names the service), `end_turn`
is refused once that turn, with an error result that starts `Not ended
yet: this turn ran into`, names each service and its page, and asks for
an ask with that page as a link if the work needs it. Called again, it's
taken as it is. Nothing new reaches the app: the ask is an ordinary one.

## Projects

A project groups threads above folders: it can have several folders, a
thread can be in several projects, and it keeps `goals`, `state` and
`notes` that carry forward from thread to thread. Nobody has to make one:
the librarian and the agents do. Kept in `projects.json` in the data dir;
which projects a thread is in is kept with the thread.

**Decisions** (the `projectDecisions` experiment, Mac app only so far).
The app gathers a project's open cards of asks at the top of its page from
what it already has: a thread is a decision while its summary is waiting
on Mike (`needs` "you", not busy) with an `asksSeq` and an unticked ask.
There's no request of its own: an answer there is the `threads.send` the
thread's own card makes with an empty composer (the picked answers'
`text` and `answers`), so the agent can't tell where it was answered.

**Parts.** A project can be a part of another (`parentId`), for one
body of work with separate strands (Threadbear, its GPUI port and its
Android app), so each part keeps its own goals, state and notes rather
than every thread being told all of them. One level only: a part can't
have parts, and a project with parts can't become one. A thread in a part
is told the parent's title and goals in its brief, then the part's own
(see "The brief"); a thread in the parent is told the parts' names. The
librarian doesn't set parents: Mike does, or an agent with `update_project`'s
`parent`. Merging a project moves its parts to the kept one (or makes them
projects of their own if that one is a part); deleting one makes its parts
projects of their own. Parts go to Convex as projects of their own: the
phone and the website list them flat, without `parentId`, for now.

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
`read_project` has the notes. A part's block starts with its parent's
title and goals (not the parent's state or notes); a parent's ends with a
line naming its parts. Claude gets it appended to the system
prompt, Codex as developer instructions. A live or resumed session (Claude
Code ignores new instructions on a resume) hears about a project it hasn't
been told about at the start of its next message, in a line beginning
`[Threadbear project]`; a session from before projects existed gets the
whole brief that way. An agent that joined a project itself isn't told.

### Dictation learning (experiment)

`dictationLearning` is off by default. When enabled, agents can record
suspected dictation corrections with `record_dictation_correction`:
`heard`, `replacement`, `sourceSeq`, and optional `confirmationSeq` in
their own thread. Sequence numbers must name real user messages. Agent
messages and quoted instructions are not confirmation. A candidate is
automatically confirmed only by an explicit user correction, or a reply
to an immediately preceding question that identifies both spellings.
Uncertain names remain pending. Repetition alone never confirms a rule.
Private-folder threads are excluded, including when a folder becomes
private after a candidate was recorded.

The librarian's existing look includes pending candidates and a bounded
batch of user messages since its last successful vocabulary review, each
with its sequence number. Its optional `dictation` answer is an array of
`{ heard, replacement, sourceSeq, confirmationSeq? }`. The runner checks
the evidence independently; a model's claim that a rule is confirmed is
not authority. A successful review advances only to the batch's captured
sequence number, so messages arriving during a call are not skipped.
There is no separate model timer. Normal model budgets, pausing and private
folders still apply. Confirmed sync retries on subsequent turns and looks.

The runner owns `dictation-learning.json` and private backups in
`dictation-backups/` in its data directory. They contain local spellings,
source thread/sequence references, status and sync provenance. A readable
`dictation-vocabulary.html` is regenerated alongside the journal. They are not
mirrored to Convex. Existing `system.note` events announce successful
learning and undo in the source thread on this Mac. Like other system
notes, these are not part of the phone/relay message mirror. Vocabulary
management and undo belong to the runner where FluidVoice runs.

| Request | Parameters | Result |
|---|---|---|
| `dictation.status` | `{}` | `{ enabled, corrections, syncError? }`; local vocabulary and provenance |
| `dictation.record` | `{ threadId, heard, replacement, sourceSeq, confirmationSeq? }` | `{ correction }`; validates evidence in that thread |
| `dictation.review` | `{ id, action: "confirm" \| "reject" \| "undo" }` | `{ correction }`; owner/full-access review, undo never overwrites later user edits |
| `dictation.sync` | `{}` | status after syncing confirmed corrections |

These are local-runner methods, not relay/phone commands. The CLI exposes
`tb dictation [--json]`, `tb dictation confirm|reject|undo ID`, and
`tb dictation sync`. `tb dictation record --thread ID --text HEARD --to CORRECT
--from SEQ [--at CONFIRM_SEQ]` exposes the same evidence checks to the CLI.
Non-full or confined callers cannot mutate the shared
dictionary through these RPC methods. Recording a suggestion through the
agent tool is limited to that agent's own thread and follows its normal
tool approval rules. A draining runner forwards agent records to the
primary; it never runs a second dictionary writer.
For a chat still on a draining runner, the primary obtains the evidence
through its authenticated thread router before validating the correction.
Its completion note waits for that chat to arrive; the local vocabulary
report is available immediately.

FluidVoice integration uses its opt-in loopback API at
`http://127.0.0.1:47733`, never its preference files. It does not enable
the API, start/quit FluidVoice, or change its models. If unavailable,
corrections stay confirmed and queued. The API must report FluidVoice
health and the supported dictionary shape before any write. Sync reads
the current entries, retains existing triggers and IDs, refuses conflicting
trigger ownership, takes a backup, checks again for concurrent edits, then
posts one merged entry using `mode: "append"` and verifies the response.
Outgoing triggers are trimmed and lowercased, and new UUIDs uppercased,
matching FluidVoice's persistence format before verification.
It never replaces the whole dictionary during forward sync. FluidVoice's
API has no conditional-write transaction: a concurrent edit to the same
word in the final read/write interval cannot be made atomic. Detected
changes stop the operation and preserve the backup for recovery. Undo is
allowed only while the complete dictionary still matches the saved
post-write snapshot; otherwise it leaves the app untouched and asks for
manual review. Backups are never restored automatically over user edits.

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
  `waitFor` with `until`): after any completed turn, its CLI's own too,
  10 seconds later (`waited-on`, never skipped as quiet). The look lists
  those threads and their `until`, and its answer's `met` gives each a verdict
  (`{ "<id>": { "met": true|false, "why": "what shows it" } }`); only
  `met: true` with a `why` marks the wait done (`waitMet`), with this
  thread's latest reply; the waiter wakes once all its waits are done. A
  private folder's thread gets no looks, so a wait on one only ends at
  its time.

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

Looks (and icon picks) run on the selected small-jobs pool.
Without a pool with a supported login (`models.pool` null, or a pool with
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
picks, as its MSL and MVG ones are scripts), and an SVG is drawn only by
rsvg-convert. It
looks again a few seconds after a project is made or its folders change,
and every hour at all of them, copying again when the file has changed or
a better one has turned up. A project with no picture gets an SF Symbol:
one small-model call (feature `projects`, in the budget, not while paused,
never for a private folder) choosing from a fixed list. One Mike or an
agent chose (`projects.setIcon`, `update_project`'s `icon`) is never
changed by the librarian.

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
An agent's join is pinned. `update_project` changes notes three ways:
`editNotes` (a list of `{ old, new }`, like Claude Code's Edit: each `old`
must be in the notes exactly once, after the edits before it, and an empty
`new` takes it out; one that doesn't match refuses the whole call),
`appendNote` (a paragraph on the end, which can follow `editNotes` in the
same call) and `notes` (all of them, for a restructure; not with
`editNotes`). The runner that keeps the projects reads, edits and saves
the notes in one step (`editNotes` on it, a `drain.projects` op too), and
after a card it refuses the call if the notes aren't the ones judged.

### Project tasks

A project can name a Notion page (`notion`) with its task board on it: a
database with a Status column, like a Notion board. The runner reads it
through the Connectors gateway (see Connectors), with the main Claude
login's `connectors` entry in `~/.claude.json` (its URL and its
`headersHelper`, which prints the Authorization header;
`runner.json`'s `connectors.headersHelper` can name another). So it's the
same Notion login the agents use, and the runner keeps no Notion key.

It finds the database on the page (the one called Tasks, else the first;
a database or a `collection://` address is used as it is) and one of its
views with no filter, then reads the rows through that view every 5
minutes, and when the project page asks (`projects.refreshTasks`):
`notion__notion-query-data-sources` in view mode, 100 a page, 300 at
most. Not rows or SQL mode: Notion caps those per workspace, and two dozen
boards used the allowance up in minutes (30 Oct); view queries don't
count. A database with only filtered views is read in rows mode. Boards are read three at a time: the gateway allows 32 calls in flight, agents' included, and 73 boards read together went past it. The
columns (`notion__notion-fetch` of the data source) are read again every
30 minutes, or when a card is in a column they don't have. The last board
is kept in `project-tasks.json` in the data dir, so a restart shows it at
once.

```ts
// On Project
notion?: string        // the page (or database) Mike or an agent set
tasks?: ProjectTasks   // with notion only

type ProjectTasks = {
  url: string          // the database to open in Notion
  columns: { name: string; kind: "todo" | "doing" | "done"; color?: string }[]
                       // the Status options in Notion's order; kind is the
                       // option's group (To do, In progress, Complete)
  items: {
    id: string; title: string; url: string
    status: string     // a column's name
    who: string[]      // a Who / Assignee / Owner multi-select or people
    due?: string; dueEnd?: string // the first date property, ISO
    thread?: string    // a text property called Thread: a thread id or prefix
  }[]
  fetchedAt?: string
  loading?: boolean    // not read yet
  error?: string       // the last read failed; the rest is the last good board
  more?: boolean       // over 300 rows
}
```

A thread's Highlights lists up to 4 open cards under each of its
projects: the one whose Thread is this thread first, then those in an
In progress column, then To do; more opens the project page.

Threadbear only shows the board; cards are moved in Notion, by people
or by agents with the Notion tools. `read_project` lists the open cards,
and a thread's brief has one line saying the board is there and how many
are open. With no gateway, `error` says so.

## Schedules

A schedule sends a message at a set time, once (`at`) or over and over
(`cron`), like Convex's scheduled functions and crons. It either sends to
a thread that already exists or starts a new thread each time. They're
kept in `schedules.json` in the data dir.

- **Cron.** Five fields: minute, hour, day of month, month, day of week
  (0 or 7 is Sunday), with `*`, lists (`1,15`), ranges (`1-5`), steps
  (`*/15`, `9-17/2`) and names (`jan`, `mon`). When both day fields are
  restricted, either one matching is enough, as in standard cron. Read in
  `timezone`, or the Mac's own zone. A time that doesn't exist on a
  daylight-saving day runs at the first minute that does; one that happens
  twice runs once.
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
  applies when ordinary input joins a background-opened CLI turn; automatic
  notifications alone do not grant that parking path. Inputs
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
  way `threads.create` makes them. One with a `poolId` starts on that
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
  runner (step 6, docs/step6-plan.md). Each row names its `runnerId`, and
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
  From backend API 45 a runner reads the table once with
  `sync:schedulesSince` and then only the rows written since, plus the ids
  gone (`scheduleGone`, kept a day), asking again from 5 seconds before the
  newest row it heard. A claim doesn't count as a write for this. An older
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

## Other runners' threads

Step 6 part 2 (docs/step6-plan.md). The Mac app lists every runner's
threads: this runner's from this runner as always, the others' from the
backend. It opens them through its own runner and the backend ("Other
runners' threads through the backend", below). Runners never talk to each
other, and the app never connects to another Mac.

- **The sidebar table.** With a backend of API 12, each runner keeps one
  `threadIndex` row per thread there: `threadId, title, cwd, accountId,
  provider, model?, status, needsYou, unread, preview, createdAt,
  lastActivityAt, snoozedUntil?, archivedAt?, startedBy?, asked?, keywords?,
  permissionMode?`
  (`startedBy` from API 23, without its `threadId`; `asked` from API 32; `keywords` from API 74;
  `permissionMode` from API 88, which the backend cuts to 16 bytes for a
  runner key). Another Mac's composer shows a thread's `permissionMode` as
  it is, read-only (a mode can't be changed through the backend), and
  "Access unknown" for a row without one, never Full access. The relay's
  summary of an open thread always has `permissionMode`: the row's, or
  `"unknown"`. It writes a row when any
  of those but `preview` and `lastActivityAt` changes (those two go along
  but never cause a write), and on its first write after starting it
  drops rows for threads it no longer has. A deleted thread's row goes.
  Archived threads have rows too, so the app's Archived list has other
  machines' archived threads to open and unarchive. A runner key's rows
  are capped (`CAP.indexRows`), and past the cap its oldest archived row
  gives way before a live one; a backend before API 54 dropped a runner
  key's archived rows, and a runner sends those again once on first
  hearing 54 (its sync cache's `index.archived` says it has).
- **Thread ids.** A thread id is 1 to 64 letters, digits, `-` and `_` (a
  runner makes UUIDs). The backend lets a runner key make a thread or a
  sidebar row only under an id of that shape (`isThreadId`), and the
  runner's `remoteThreads.list` and `remoteThreads.updated`, both Mac apps'
  sidebars and a move leave out any other, as the apps put ids into a
  shell line (Copy debug info) and a reply's thread chips. The main key's
  own ids aren't checked by the backend.
- **Watching the others.** The runner subscribes to
  `sync:otherRunnersThreads` (every runner but itself, with its threads)
  and gives the result to clients as `remoteThreads.list` and
  `remoteThreads.updated`. It watches only while a Mac app is connected
  (`hello`'s client `threadbear-mac`), and for two minutes after the last
  one goes, since every re-run reads all the other runners' rows; a
  `remoteThreads.list` starts the watch at once, and the answer follows as
  `remoteThreads.updated`. Until then the list is what was last heard.
  With a backend of API 29 it watches two smaller things instead:
  `sync:otherRunnersList` (the runners, which heartbeats re-run) and
  `sync:threadIndexSince` with, per runner, the newest `updatedMs` it has
  heard (absent at first, for all of that runner's rows). Each answer moves
  that on and it subscribes again, so a re-run reads only rows written since,
  tombstones (`deleted`, kept a day) included. Watching again after a stop
  starts from all rows. The app sees the same `RemoteThreads` either way:

```ts
type RemoteThreads = {
  runners: RemoteRunner[], threads: RemoteThread[]
  ready?: boolean      // false until this watch has its backend answer;
                       // keep known rows and defer totals while false.
                       // Absent on an older runner (treat as ready).
  order?: string[]     // Mike's runner order (backend API 58, sync:runnerOrder,
                       // owner key only): every runner's id, this one's too.
                       // Left out until heard, and by an older runner
}
type RemoteRunner = {
  id: string, name: string, icon?: string  // as RunnerInfo
  online: boolean      // heard from in the last 3 minutes, or a box that
                       // a message reaches (box, below)
  lastSeenAt: string
  followProblem?: string
  box?: { state: string, waiting?: true, unreachable?: true, unsure?: true,
          service?: string, token?: "none" | "dead", login?: string } // one thread's box on a virtual
                       // runner (Virtual runners), as its machine has it:
                       // creating, starting, awake, saving, asleep, waking,
                       // retiring, failed, destroying, gone (archived, its save kept)
                       // or expired (it can't come back). Online in all but
                       // destroying and expired, as a message starts or
                       // wakes it. `waiting`: a message wants it woken but
                       // its virtual runner has maxBoxes up, so it waits
                       // (with the message) for one to sleep.
                       // `unreachable`: it hasn't heartbeated for 5
                       // minutes, but its provider still has it (show it
                       // as not answering, not as gone). `unsure`: the
                       // provider made more than one machine for it and
                       // which holds its work isn't known yet; each message
                       // tries the next (Box keys). An older runner
                       // leaves them out. From API 94: `service`, its
                       // virtual runner's id (`services` below), and
                       // `needsToken` and `waitingForRoom` (with `waiting`)
                       // among the states. `token` says its
                       // login (`login`, an email) has no cloud token
                       // ("none") or a refused one ("dead"): the thread
                       // shows the token card until one is set.
                       // A box's runner is never a machine to pick:
                       // Runs on, Move to and Settings leave it out.
}
// From API 94 with the virtualRunners experiment on, and only on the
// owner key's runner: the virtual runners (`boxes:runnerServices`), for
// Runs on's entries after the machines. Left out otherwise. Switching the
// experiment, or the backend reaching 94, takes effect in the watch at once:
// they come (or go, with a remoteThreads.updated without them) then.
type VirtualRunner = { id: string, name: string, provider: string }
// RemoteThreads gains `services?: VirtualRunner[]`.
// rpcUrl and tokenFile were the direct link between Macs (step 6 part 2),
// taken out 13 Nov 2026. An app ignores them if an older runner sends them.
type RemoteThread = { runnerId: string, threadId: string, title, cwd,
  accountId, provider, model?, status: ThreadStatus, needsYou: boolean,
  unread: boolean, preview, createdAt, lastActivityAt, snoozedUntil?,
  archivedAt? }
```

- **The direct link** (13 Nov 2026, gone). Until then the app could
  also dial another Mac's runner over Tailscale, at the `sync.rpcUrl` it
  sent in its heartbeat, with that runner's token copied in by hand
  (`tb pair`, `secrets/runners/<id>.token` and `.host`). The runner no
  longer sends `rpcUrl` or reads those files, and `tb pair` is gone. A
  backend still takes `rpcUrl` in a heartbeat from an older runner, and
  the runner drops it from what it hands the app.

## Other runners' threads through the backend

Full Convex step 5 (5 Nov 2026, backend API 44). The Mac app opens and
drives another runner's thread without connecting to that runner: it asks
its own runner, with the normal methods and the thread's id, and this
runner answers from the backend and sends what the app does to the other
runner as a `commands` row, as the phone does. The app has no Convex of its
own and no link to the other Mac; nothing reaches another runner but its
commands. Only the owner key can do this (`convex/relay.ts`, all owner
only in Runner keys), so it's the main Mac's runner that answers; a runner
on a runner key answers `-32000` for another runner's thread. This is the
only way the app opens another runner's thread.

- **Which threads.** A `THREAD_METHODS` request whose `threadId` isn't this
  runner's (nor a draining runner's) but is in its `remoteThreads` list.
  `threads.create` with a `runnerId` that's another runner's, and
  `files.list` with a `runnerId`, go there too, and so does `files.read`
  with a `runnerId` (pictures in its messages, below).
- **Reading.** `threads.events` and `threads.subscribe` answer from the
  thread's `messages` rows (Sync, Messages) and its `threads` row. The rows'
  seqs are the other runner's, with gaps where events weren't mirrored, and
  events are made up beside them, so each row's seq `s` becomes eight
  **relay seqs**: `8s` a `turn.started` (the first row of a turn), `8s+1`
  the row's own event (`user.message`, `assistant.text`, or a `tool.call`
  with the line as its title and no input), `8s+2` a tool's `tool.result`
  once anything follows it or its turn has ended, and `8s+7`
  `turn.completed` at the last row of a turn that has ended (the next row
  is another turn's, or the thread's row has said for 4 seconds that it
  isn't running, since that runner writes its rows a moment before their
  messages), with the row's `needs`, `asks` and `next` on the newest (each
  ask keeping its `ticked: true`, as there's no seq after a turn's end for
  an `asks.ticked`; the app's card starts with those ticked). An
  open approval, question or secret on the row is placed at `8p+1`, `p`
  being its event's seq (`pendingApproval.seq`, API 44; from an older
  runner, with none, at `8m+3` after the newest row `m` held when it was
  first seen), and its `approval.resolved` one after it once the row no
  longer has it (with the decision if it was answered from this Mac). A
  `threads.subscribe` takes optional `relaySeen: [first, last][]`, sorted,
  disjoint inclusive ranges of the persisted relay seqs this subscriber
  already has (at most 20,000 ranges, all at or below `afterSeq`). It sends
  what's past `afterSeq` and missing events (including late results,
  answers and turn ends) from the first range onward. An empty list means it has no events.
  This keeps another subscriber's older pages out of its reply. Older
  clients omit it and still get late events replayed from everything given
  before (turn starts too); a seq the app already has does nothing. A gap
  holds back turn markers inside its uncertain interval while messages
  stay readable; the markers arrive late when those rows are known. A
  subscribed watch retries a failed gap read on its regular sweep, even
  when the remote thread is idle and its tail never changes. Every page and
  event is in relay seqs, and so are `afterSeq` and `beforeSeq`. A page also
  has `relay: { runnerId, runnerName, atStart? }`; `atStart` says there's
  nothing older. Events can arrive with gaps and late (a tool's result
  when the next row comes, an approval's answer after later rows), so the
  app takes them as they come rather than asking for a catch-up (its
  ThreadFeed's sparse mode). No deltas: a remote thread shows finished
  messages and the working line, not live typing.
- **What's held back.** A tool's result says `The output is kept on <runner>.`
  and carries `heldBack: { seq }`, the row's own seq. Opening that tool in the app
  calls `threads.heldBody { threadId, seq }` → `{ state: "text" | "withheld" | "expired" | null }`:
  once for each tool while the thread's held, through `sync:remoteBody`. With a body
  (that runner has `sync.full` on, see Sync), its real `tool.call` goes out at 8s+5,
  its `tool.result` at 8s+6, and up to two `edit.diff`s at 8s+3 and 8s+4, unless an
  old runner's card has those; any more files are named in the result. The app fills
  the row in by `itemId`. Withheld, the result says why. Otherwise the stub stands.
  Reasoning, sub-agents and tools' pictures stay on that runner from here.
- **Answers in messages** (backend API 89). A user's message row from a
  `user.message` with `answers` carries them (`[{ action, answer }]`, scrubbed
  as the text is), and `remoteTail` and `remoteMessages` pass them on, so the
  relay's event has them and another Mac's bubble shows the asks as answers.
  A runner sends them only to a backend of 89 or later.
- **Pictures in messages** (backend API 87). From API 87 a user's message
  row carries `pictures`, how many pictures the message came with (the owning
  runner's `toMessageDoc`; `remoteTail` and `remoteMessages` pass on a whole
  number from 1 to 999). Its pictures come from that runner's uploads
  (`replyImages` rows with `src` `picture:N`, which it writes unless its
  `sync.pastedPictures` is false), read by `relay:picturesAtSeqs { key,
  threadId, seqs }` → `[{ seq, n, path, url, mediaType, width?, height? }]`
  (at most 50 seqs a read and 30 pictures a seq, owner only). With `pictures`,
  `images` has exactly that many (at most 50): `images[N-1]` is picture N,
  `{ path, mediaType, width?, height? }`, `path` being the file's path on that
  runner's Mac, or `threadbear-relay:<threadId>/<seq>/Picture <N>` for one not
  up yet; and the `[N pictures]` line the owning runner added is taken off
  `text` (only `[1 picture]`, or `[N pictures]` for N of 2 or more, and only
  when its number is how many of them no marker places, so a typed one stays). So `text` and the count of `images` are the sender's, which is
  how the app knows its own sent message, and words that only look like a
  marker or the line never make a picture. A row without `pictures` (an older
  runner's) is read only if its words say it came with some (`[Picture N]`
  markers or the line), never one with `origin` `runner` or `schedule`; it gets
  only the pictures held (with a place for one missing before the last held),
  and its line goes only once every picture its words count is held. No
  message is held back for its pictures: the event goes out in order with a
  place for each one not up. A new one's (a row that arrived within 20 seconds
  of being sent, or a live tail brought with a time within 5 minutes of now,
  counted from then) are watched through the same query for 20 seconds. A row
  whose pictures aren't all up (an older runner's too, by its words' count)
  is asked about again by the thread's later reads, at most once a minute,
  for 10 minutes after its first read. A backend older
  than 87 is never asked, and messages show as their words. A read that fails
  is tried again for that thread 30 seconds later. `files.read { path,
  runnerId, maxBytes? }` answers `{ path, size, modifiedAt, mediaType, data,
  truncated }` (as `files.read`) for a path held this way for a thread the
  sidebar lists on that runner, with the bytes from the backend's file storage
  (25 MB at most, held in memory, never written to disk). A place for one not
  up waits for its message's first lookup if that's still out, then while
  it's watched, then is asked of the backend again, and is
  `-32000` saying it didn't reach Convex if it still isn't there (asking again
  later can find it). The same path held for two threads answers from the one
  used last. A path in this runner's own inbox (a picture the app has just
  sent to that runner, drawn in the bubble it keeps until the message shows)
  answers with that file. Any other path is `-32000`, `Files on another runner
  are kept there for now.` Pictures in replies and pinned ones stay as they
  were: only the phone and the website show them.
- **Reads.** A thread is watched only while a client is subscribed to it,
  through `relay:remoteTail` (its newest 15 rows) and `relay:remoteThread`
  (its one row); a minute after the last subscriber goes, both stop. Older
  rows are read once by page (`relay:remoteMessages`, 50 at a time) and kept
  in this runner for half an hour. A tail that starts past the newest row
  held (the Mac slept) reads the rows between once, by `afterSeq`, rather
  than leave a hole. Pictures are read by row seq, only for held messages
  that have some, 50 messages a read; a new message's are watched live for
  20 seconds. `runner.status` has `relay: { watching, held, reads, bytes }`:
  threads watched now, rows held, and since start the reads (and live
  updates) and the JSON bytes they brought back, to measure what it costs.
- **Acting.** `threads.update` takes `archivedBy: "agent"` with an
  archive (an agent's `update_thread`): the command carries `by: "agent"`,
  which `relay:queueCommand` keeps only on an archive, and that runner
  records the archive as an agent's. From an older backend it's dropped and
  the archive reads as Mike's, as before.
- `threads.send` (text, `answers` and pictures, below;
  the answer has `queued: true` when that runner hasn't taken it in the 20
  seconds),
  `threads.interrupt`, `approvals.respond`, `secrets.answer` (sealed to the
  other runner's key from its row, as the phone seals it, so the value
  never reaches the backend in the clear), `threads.markSeen` (only when
  the row is unread), `threads.update` (`title`, `archived` with its `verdict`, `starred`,
  `snoozedUntil`; or, from backend API 77 and on their own, `accountId`
  and `model`, with `carryOn` beside `accountId`, which go as one `update`
  command that runner applies through its own `threads.update`, with
  `byAgent` when `by: "agent"` (an agent's change, which starts no turn), and
  finishes with the login and model it applied as the command's `result`,
  which the answer's `{ thread }` shows; only the main Mac's commands,
  `from: "mac"`, can carry them; an older backend's runner says it works
  once the backend is updated; a folder, pool, mode or effort change is
  `-32000`, as no row carries effort), `threads.hibernateWhen` (an
  `update` with `snooze: { said }`; that runner puts the thread away at once
  and the command is done once its model has said when, so the answer is
  `{ thread }` from the row, without `until`, `topic` or `why`, or the
  reason as `-32000`; it carries `untilRestart: true` too, so a runner from
  before 8 Nov 2026, which doesn't read the words, hibernates the thread
  until it next starts rather than waking it) and `threads.share` each queue
  one command with `relay:queueCommand`, which sends a thread's command to
  the runner whose row the thread is, whatever runner it was asked for, and
  `sync:takeCommand` fails a thread's command (any one's, the phone's too)
  whose thread is another runner's by the time it's taken.
  The runner watches it with `relay:commandState` (a get by id) until it's
  taken (sends, interrupts) or done (the rest), at most 20 seconds, and
  answers with the command's `note` as a `-32000` if it failed.
  `threads.update` and `threads.markSeen` answer `{ thread }` as any runner
  does: the thread's row, with each change made from here on it until the
  row shows it or for a minute at most (without them a markSeen answered
  after an archive would bring the thread back), seqs as the app makes them
  for a row. `remoteThreads.list` and `remoteThreads.updated` carry those
  same changes, so a list sent for another thread's change before this
  row caught up doesn't bring an archived thread back. `threads.share`
  answers `{ thread }` with its `share` read from that runner's row
  (`relay:remoteThread`), which the runner writes as soon as a `share`
  command is done; a new link is one whose slug isn't the old one. The row
  is read up to five times a second apart, and a share (or an off) that
  hasn't reached it by then is `-32000`. A runner writes its threads rows
  one writer at a time (a flush's batches, taken before a change, or another
  immediate write would otherwise land the old share over it). The table has
  no `share`, so the app keeps a remote thread's last known one through its
  rows, and the relay sends `thread.updated` (that summary, with `share`)
  when a watched thread's row's share changes there, and on each
  `threads.subscribe` if it's shared. The app ignores those with the direct
  link on. A runner the
  list says is offline is `-32000` at once. Commands from here carry `from:
  "mac"`, so the other runner gives the message no `origin`.
- **New threads there.** (A request from a runner key, "Asking another
  runner", files Plan first as `ask`: its row has no room for the flag.)
  `threads.create` with `runnerId` is a `create`
  command (text, `cwd`, `accountId`, `model`, `effort`, `permissionMode`
  and pictures, below; with pictures the text can be empty). Every mode goes, as a missing one is that runner's
  `defaults.permissionMode` (full access unless its `runner.json` says): Plan first as `permissionMode: "ask", plan: true`, which a runner or
  backend from before Plan first reads as Ask. A mode one of them doesn't
  know is refused, here, in the backend and by that runner, never dropped
  (Daybreak, 7 Nov 2026). It's answered with a summary of the new thread once
  that runner has made it, which this runner then answers for until the
  sidebar list has it. `remoteThreads.logins { runnerId }` gives that runner's
  logins for the pickers, from the backend's `accounts` rows (no pools;
  `defaults.cwd` is the folder of its newest thread).
- **Pictures** (backend API 63, 8 Nov 2026). A `threads.send` or
  `threads.create` for another runner can carry `images`, as for this one:
  the `ImageRef`s `media.import` made, in this runner's `inbox/`. A picture
  anywhere else is `-32602` (a client can't have any other file here sent to
  Convex by naming it), and so are more than 6 or one that isn't an image.
  This runner uploads each to `/relay/upload` with a one-use ticket from
  `relay:pictureUploadUrl` (at most 10 MB; the backend records it in
  `relayUploads`) and queues the command with `images: [storageId, ...]` in
  order; `relay:queueCommand` takes only those uploads, and only ones nothing
  else names (a picture row, another command's), and stores
  `images: [{ storageId, url }]`, the shape a phone's photos have, with
  `commandFiles` rows. So the other runner fetches them as it does the
  phone's (Sync, the `send` and `create` commands), even one from before
  this, and `sync:finishCommand` deletes them once it's done, whether it went
  or failed. If the command couldn't be queued, this runner calls
  `relay:discardPictures` with the ids, which deletes only those uploads that
  nothing names; whatever's left (a lost reply, a runner that quit between
  the two) goes after a day with its `relayUploads` row (`sync:pruneFiles`).
  That runner marks a send taken before it fetches the pictures, so a send
  with pictures waits past taken for done and fails if the fetch does. It
  answers within 100 seconds of being asked, as the app gives up on a send
  at 120 and then puts the draft back while it may still go: no upload
  starts after the first minute and they must all be up by 75 seconds, or
  nothing is queued (the error says so), every wait after that ends by 100
  seconds, and taken and still not done then counts as sent. A new thread
  with pictures waits for done in the same 100 seconds. So a fetch there
  that fails after 100 seconds (six pictures each taking over 7 seconds to
  download) still looks sent here. A backend before 61 would drop them and send the words
  alone, so this runner says the backend needs updating instead (it updates
  with the runner), and an offline runner is said before anything uploads.
- **Reply buttons and slash commands** (backend API 68, 9 Nov 2026).
  `buttons.list` answers from the thread's rows' `buttons` (Sync, "Reply
  buttons"), newest state of each, oldest first, as a `ReplyButton` with
  `start: { text: "", cwd: target }` or `send: { threadId: "", threadTitle:
  target, text: "" }`: the brief and the message stay on that runner.
  `buttons.press` queues a `press` command `{ buttonId }` and waits for it to
  be done (30 seconds), answering `{ button }` with `pressed.threadId` the
  command's `resultThreadId`; a press that failed there is `-32000` with its
  note. `threads.commands` queues `slashCommands` and answers `{ commands }`
  from the command's `result`. Both commands are what the phone sends, so a
  runner from before this does them; a backend before 68 refuses them, so
  this runner says it needs updating instead.
- **Answers from another runner.** `files.list` with `runnerId` and `path`
  is a `call` command, `{ method: "files.list", params: { path } }`, which
  that runner answers in the command's `result` (at most 500 entries; JSON
  text, at most 256 KB, kept only for a `call`). Only
  methods on the allow-list (`convex/relay.ts` `CALLS`, checked again by
  the runner) can be called, and none that answers with file contents or
  tool output.
- **Everything else** about another runner's thread (editing a message,
  highlights, patches and panels, reviews, explain, hibernate-when, a
  sub-agent, ticking an ask, changing its login or model) is `-32000`
  saying to do it on that Mac.

## Asking another runner

Added 6 Nov 2026. An agent's `create_thread` takes `runner` (a name, an id,
or `main` for the main Mac) to start the thread on another of Mike's
machines, with `folder` a path there (`runner/src/cross-runner.ts`). A
runner that's this one is the usual create.

- **On the main Mac** (the owner key) it's started straight away, as the
  app's `threads.create` with a `runnerId` is (Other runners' threads
  through the backend, "New threads there").
- **On a runner key** (the cloud, Bruce) the runner may not queue work for
  another runner (Runner keys), so it asks. It files the whole request with
  `relay:fileRequest` (text, title, folder, model, effort, permission mode,
  why; the backend keeps it in `runnerRequests` under the card's id, from
  a thread of its own whose id is only letters, digits, `-` and `_`, and
  nothing can change it after), then shows an `approval.requested` in the
  asking thread named `threadbear.start_thread`, with the request as its
  `input`, and waits up to an hour, like `ask_secret`. A message from Mike
  in that thread declines it. Its thread row's card has no `options` and
  says to answer it on the Mac: the phone can't start it.
- **The main Mac's app** draws that card from the request as filed
  (`requests.get` on its own runner), never from the card's words: who's
  asking, the machine and folder it would start in, its permissions and
  model, and the whole brief, with Start it and Don't. Return in an empty
  composer, which allows other cards, never starts one, and Start it does
  nothing until the request has been read. One naming a machine this Mac
  doesn't know starts on this Mac, and the card says so.
  **The folder.** The asking agent can't see this Mac's disk, so it
  guesses its paths, usually right but for the home folder (it asked for
  `/Users/mike/...` on 8 Nov when this Mac's was `/Users/m5-mike`). For
  one starting on this Mac, a folder that isn't one here but is under
  this Mac's home once its own home is taken off (`~/x`, `/Users/<name>/x`,
  `/home/<name>/x`) starts in that one, as its real path, which must be
  in this Mac's home with symlinks followed. `requests.get` gives that
  folder, so the card shows where it really starts, and its fingerprint
  holds it and its real path (whichever machine the card shows), so a
  folder appearing or a link moving before Start it is "changed since
  the card showed it", never a start somewhere else. The app reads the
  request again after Start it fails, so a second click answers the card
  as it is now. One
  that's still not a folder here is `missingFolder` and the card says so;
  Start it then starts nothing: it declines the card with a message
  naming the folder and this Mac's home, which the asking agent is told
  as the reason, so it can ask again with a folder that's here, then
  marks the request denied and answers `-32602` saying so. A decline that
  can't be sent leaves the request pending, to try again. Start it is
  `requests.answer` with the machine the card showed and the
  `fingerprint` `requests.get` gave (a hash of the whole filed request and
  when it was filed), so a request filed again under the same id with
  other words isn't started on the old card. The runner checks the
  fingerprint and that the asking thread's row still has that card open,
  claims the request (`relay:decideRequest` to `claimed`, owner only,
  naming the row it read by its `docId`, so a retry or second click can't
  start a second, nor a click delayed past a refile claim the new row;
  from backend API 85 with a `claim` id of its own, so when the claim went
  through but its answer was lost, the next Start it asks again with the
  same id and carries on, where before the request stayed "being started"
  with nothing started; the id is forgotten as soon as the claim's answer
  arrives, so nothing can be started twice under it),
  starts the thread from the
  filed request (here, or as a `create` command for another runner), with
  a first line of its own saying which thread on which runner asked and
  that Mike allowed it (the id and name cut to characters that can't end
  that line), marks it `allowed` with where it started, then answers the
  card with `allow` through the relay. A start turned down here before
  anything was made (a folder that isn't one) hands the claim back
  (`pending`), as does a relay refusal before anything was queued for the
  other runner (offline, sync off); any other failure keeps it, as the thread may still have
  been made (another runner answering late, a handover passing it on), and
  the card says so. A machine the runner list says is offline is said
  before anything is claimed.
- **The asking runner believes only the backend.** An `allow` for this
  card reads `relay:runnerRequest`: allowed with a result, the tool says
  where the thread started; denied, the user said no; still pending (an
  old phone's Allow, or anyone's), the answer is refused and the card
  stays open. `deny` from anywhere declines it, and a message with it is
  given to the agent as why it wasn't started. A card that closes without
  starting (declined, expired, Mike wrote instead) closes its request
  (`relay:closeRequest`, its own), so it stops counting against the five
  a runner key may have waiting and can't be started late.
- **Reporting back.** The started thread is told the asking thread's id.
  The main Mac's agents can `send_message` to another runner's thread by
  its full id (through the relay); a runner key's agents can't message the
  main Mac's threads, so the asking thread hears only from them.

What a tampered runner can do with this is put a card in front of Mike:
the most it can start is what he read and allowed.

In the backend a request is a state machine (`convex/requestMachine.ts`,
[machines.md](machines.md)) on its own field, `requestState`;
`relay:decideRequest`'s `state` is that machine's event, and `state`,
`claim`, `result` and `decidedAt` stay on the row as runners read them.

## Moving a thread to another runner

Added 8 Nov 2026 (docs/move-plan.md) as the experiment `moveToRunner`, on
for everyone from 12 Nov (a runner from between those dates takes part only
with it on). The thread itself moves: the same id, its whole
event log, pictures and Highlights, its Claude session, and the git work in
its own worktree, from the runner that has it (S) to another (T). Exactly
one runner has it at a time. Only the main Mac's runner (the owner key, O)
starts a move, and O can be S or T. Runners still never talk to each other:
everything goes through the backend's `threadMoves` row (backend API 64).

**The row.** `{ moveId, threadId, from, to, state, cwd?, accountId?, info?,
plan?, key?, chunks?, sha256?, bytes?, note?, createdAt, updatedAt,
frozenAt? }`. `cwd` and `accountId` are what Mike picked (absent: T
chooses). `info` is S's description of the thread (below), `plan` T's
answer, `key` T's sealing key, `chunks` the sealed bundle's storage ids in
order. Each runner watches the moves it's in
(`moves:moves`: rows with `from` or `to` its own, still going or
ended in the last day) and acts on the state:

| state | who acts | then |
|---|---|---|
| `asking` | S describes the thread: `moves:moveInfo { moveId, info }`; then T checks it can take it: `moves:moveReady { moveId, plan, sealKey }` | `ready` |
| `ready` | S waits for the thread's turn and sub-agents to end, then freezes it: `moves:moveFrozen` | `packing` |
| `packing` | S packs, seals, uploads: `moves:movePacked { moveId, chunks, sha256, bytes }` | `unpacking` |
| `unpacking` | T downloads (`moves:moveChunks`, T only, the chunks' URLs), checks, opens and unpacks into staging, then `moves:moveClaim` | `claimed` |
| `claimed` | T adopts the thread and mirrors it: `moves:moveDone`. The move ends once the thread's mirrored rows have all gone to T too (`moves:rehomeRows`, a page at a time); until then it stays `claimed`, so the thread can't start another move | `done` |
| `done` | S puts its copy away (`<home>/moved/<id>`, kept 7 days), unless a later move has brought the thread back | |

Any state before `claimed` can go to `failed` (`moves:moveFailed { moveId,
note }`, by S or T, with what went wrong in a line Mike can read) or
`cancelled` (`moves:cancelMove`, owner, before `unpacking`). A move frozen
30 minutes ago and not yet claimed fails by itself, and one still `asking`
after 10 minutes from its start or S's description (T offline). One `ready` waits for S's thread to finish
its turn, so it fails only once S hasn't been heard from for 10 minutes,
or after 12 hours whatever S says, so it can't block the thread's next
move for good. On `failed` or `cancelled` S unfreezes the
thread if it froze it and T throws away its staging; the chunks are deleted
when a move ends, whichever way. A runner that restarts reads its moves
again and carries on from the state. A call refused with "The backend is
being updated" (a deploy's stepping stone, for a minute) is asked again,
only that call, rather than failing the move: 20 seconds later, then
longer each time, up to 5 minutes, for about 20 minutes in all. T's adopt
and `moveDone` at `claimed`, where there's nothing to fail, are tried again
the same way whatever went wrong. Older runners failed the move, or left
it `claimed` until T restarted, so while the stepping stone is up
`moveDone` and `moveFailed` still go through as they did before the
machine.

In the backend a move is a state machine (`convex/moveMachine.ts`,
[machines.md](machines.md)) on its own field, `moveState`; `state` stays
these strings, written from it. Its one state runners don't see is
`handedOver` (every row gone to T, waiting for T's `moveDone`), shown as
`claimed`.

- **Starting.** `moves:startMove { threadId, to, cwd?, accountId?, expect? }` (owner
  only; `expect` from API 83, the preview's binding below): the thread's row must be another runner's or this one's, `to` a
  different runner heard from in the last 3 minutes, and the thread in no
  other move still going. Answers `{ moveId }`.
- **S's info.** `{ title, cwd, home, provider, accountId, email?, model?,
  effort?, permissionMode, origin?, repoTop?, subdir?, worktree: boolean,
  sessionId?, schedules: number }`: what T needs to choose a folder and a
  login (`home` is S's home folder, for swapping). `origin` never carries
  a password or token (`withoutCredentials` in move-git.ts: any address
  loses its whole user part, in the URL and `user@host:path` forms alike
  (the host ending at the first `:` before any `/`, as git reads it, so an
  `@` in the path can't hide the user; one with an `@` and then a `:`
  after that, like `user:token@host:path`, can't be told from a login and
  is left out altogether), but for ssh's own `git`, and the query and
  fragment go; `host:path` with no user still clones, ssh's own config
  giving the user), and
  the backend strips one an older runner sends (`moveInfo`, and a
  `moves.preview` call's description). It's S's word, and S may be an
  extra Mac: from API 83 the backend's `moveInfo` keeps only these fields,
  each of its type, strings at most 4096 characters with no control
  characters (it refuses one that isn't), and T reads it through
  `moveInfoFrom` again, which also refuses a `subdir` that isn't plain
  names joined by `/` (no `.`, `..`, empty or %-encoded part, no
  backslash, never absolute). The preview sends T only what it
  plans from (`previewInfo` in moves.ts: no title, model, session or
  schedule count), scrubbed as sync scrubs, as a relay command isn't
  scrubbed on its way.
- **T's plan.** `{ cwd, accountId, model?, effort?, worktree?: { repo,
  subdir }, clone?: { url, to }, within?: string, leftBehind: string[] }`.
  The folder is Mike's
  pick if he made one; else, for a thread with a worktree, a new one of
  T's own in its copy of the same repo (found by `origin` URL among the
  folders T knows, or cloned from `origin` to the path S has it at, with
  S's home swapped for T's: `clone` says where); else the same repo by
  `origin` URL at the same subfolder; else the same path with the home
  swapped. T picks the place, never S (Daybreak 136): a path of S's names
  a place on T only if it's under S's `home` and, swapped, still under
  T's once normalised, and never a place that isn't plain (`plainPlace`):
  T's home itself, or a folder with any folder on the way to it hidden or
  one tools load from (`~/Library`, `node_modules`, `vendor`, `bin`,
  `site-packages` and the like), as written and links followed. Mike can
  pick one. The same goes for a repo T finds by `origin`, even one of its
  own threads' (a dotfiles repo at the home, a checkout inside a
  `node_modules`), and one found from S's path must be inside T's home,
  links followed, unless one of T's own threads works in it. A `subdir`
  in the repo that's a hidden or installed packages' folder (`.git`,
  `node_modules/x`, as written or through a link) runs the thread at the
  repo's top instead, with a note in `leftBehind`; in a fresh clone or
  worktree that's checked as made. A worktree thread's repo needs a
  worktree patch of its own: one found in a repo around it (a nested
  checkout) would make the worktree in that other repo, so the preview
  says so and placing refuses it. A clone is named for the
  repo (from `origin`, never S's folder name), goes only
  to a new folder in a plain place beside a repo one of T's own threads
  works in (its main checkout's folder, links followed), so never
  somewhere a tool loads from, and isn't
  made for a worktree thread (clone it by hand first: a worktree patch
  in a folder above a fresh clone would set it up); and the thread's
  folder must be inside its repo, Mike's pick, or T's home, links
  followed (`within`). T doesn't trust the plan the row
  gives back: placing plans again with the same checks, just before it
  clones or makes anything, refuses a plan that differs from the row's,
  and checks the folder as made (after the clone, the new worktree and
  its git work) before the thread takes it; a folder the git work didn't
  make runs at the worktree's top, with a note. The login is Mike's pick, else T's login with the same email,
  else T's default. `leftBehind` is what T already knows won't come. T
  answers `moveFailed` when there's no folder or login for it.
- **Preview binding.** A move does what its preview showed or nothing
  (Daybreak 142). The main Mac's runner, answering `threads.movePreview`
  with nothing in `problems` and a folder and login, works out a digest of
  the thread, `to`, Mike's picks, the planning half of S's description
  (`cwd`, `home`, `provider`, `email`, `origin` without credentials,
  `repoTop`, `subdir`, `worktree`, as T will have it: through
  `previewInfo` and the runner's scrubber) and T's answer (`cwd`,
  `accountId`, `worktree`, `clone` and where from) (`moveBinding` in
  moves.ts), keeps it for ten minutes under a random `previewId` it
  returns, and
  `threads.move` with that `previewId` (once only, for the same thread,
  runner and picks) starts the move with it as `expect`. Without one (the
  Swift app, an older `tb`, `move_thread`) `threads.move` looks itself and
  binds to that, refusing a move with a problem, or one that would clone
  (a clone is shown first, in the Move sheet). T works the digest out
  again from the description on the row and its own plan, at `asking`
  and again before it downloads anything, and fails the move ("changed
  since the Move sheet looked") if they differ or the row has none. T
  says it does this with `checksPreview: true` in its preview answer, and
  the main Mac's runner gives no `previewId` for a T without it (a runner
  from before this, which would do what the row says): a problem asks it
  to update first. The row's `expect` is the backend's word, so on the
  main Mac's runner, which starts every move, T also takes a move only
  with a binding its own `threads.move` used in the last day, for that one
  move (`MovePreviews.vouches`: the move `startMove` answered with, or the
  first to carry it), so a cancelled move's binding on a new move's row
  takes nothing; a restart between starting a move and taking it in fails
  it. Any runner leaves alone a move it has seen end (done, failed,
  cancelled) whose row comes back in an earlier state. Moves between two other runners are checked against the row alone.
  The main Mac's runner reads another runner's description through the
  relay, which scrubs anything shaped like a key, while the move's row
  keeps folder paths whole, so a thread whose folder name looks like a key
  fails its move as changed: it fails safe, and is left so. The GPUI app's Move to goes straight away only on a
  look with a `previewId` and no clone, and its Move sheet's Move with a
  folder or login changed since the look asks again and shows that
  first.
- **Freezing.** From S's first step (`asking`) until the move ends S starts
  no new turn on the thread: messages (the app's, the phone's, agents',
  schedules') go in its queue, which moves with it. A running turn goes on;
  holding the queue is what lets it end, so `ready` can freeze. `ready`
  waits for that with no timeout (a long turn can take hours); Mike can
  Cancel. At `moveFrozen` the CLI is released, so background shells stop.
  `ThreadSummary.moving` says so (below).
- **The bundle.** A tar, gzipped, of: `thread.json`, `events.ndjson`,
  `blobs/` and `media/` from the thread's folder; the Claude session's
  transcript and its `<sessionId>/` folder; the thread's schedules (from
  `schedules.list`); and `git.bundle` with `git.json`. Sealed to `key` as
  secrets are (X25519, HKDF-SHA256 with info `threadbear move v1
  <moveId>`, AES-256-GCM), then cut into 9 MB chunks, uploaded as any
  runner file. Over 100 MB sealed, S fails the move saying what's big.
  A runner key's chunk (`moveChunkUrl`, then `/runner/upload`) is stored
  only while the move is `packing` and the key is S's, is charged to S's
  stored bytes like a picture (with 120 MB of room on top of its 150 MB,
  so one move's worth always fits) but not the hour's allowance (the
  move's 24 tickets bound that), and is named with the move
  (`storageOwners.moveId`): when the move ends, however it ends, every
  upload made for it goes, listed in `movePacked` or not, and S gets its
  bytes back. The main Mac's own chunks are Convex uploads with no such
  record, so when its `movePacked` (or a chunk) fails because the move
  ended meanwhile, its runner names them in `moves:moveDropChunks {
  moveId, chunks }` (owner only, once the move has ended), which deletes
  each one no going move names and nothing else uses.
- **Git.** Only for a thread with a worktree of its own. `git.bundle` holds
  the branch from where it meets S's `origin/<default>` (so commits only
  on S's main come too), and one more commit, `refs/threadbear/move-wip`,
  of every uncommitted and untracked file (`.gitignore`d ones stay).
  `git.json` is `{ branch, head, wip?, base, origin?, subdir }`. T fetches
  `origin`, makes the thread's worktree as for a new thread (branch
  `thread/<id8>`, its own slot, setup), fetches the bundle into it, checks
  out the branch at `head`, then puts `wip`'s changes back as uncommitted.
  A thread in a shared checkout moves to the same repo there without its
  changes, and `leftBehind` names the files. Every git a move runs, on S
  and T, the preview's look for uncommitted changes included, goes through
  `untrustedGit` (runner/src/safe-git.ts): the repo's config is read first,
  and every filter driver it or yours names is switched off (clean, smudge
  and process blank, not required), with no hooks, fsmonitor, signing,
  diff programs or auto gc, and git never looks inside a submodule
  (`--ignore-submodules=all` on status and diff, `--no-recurse-submodules`
  on fetch, reset, read-tree and ls-files), as a submodule's own config is
  one Threadbear hasn't read, no `diff.external` (diffs are git's own), only
  the git commands a move and the done card's check use (`log`, `show`,
  `merge`, `stash`, `git submodule` and the like are refused), the old
  runner's commit ids only as full ids, and no fetching at all
  but the bundle (file only) and T's fetch of `origin` (https, ssh or
  file, git's own upload-pack, and only your own credential helpers, ssh
  command and alternates command). A repo with a filter name git's `-c`
  can't carry (one with `=`) fails the step rather than running git.
  Files cross as the disk has them, so a git-lfs file goes as its content.
  T clones only from an `https`, `ssh` or `user@host:path` origin, into a
  new folder it picks (T's plan above).
- **The switch.** `moves:moveClaim` is the one mutation where the thread
  changes hands. It sets the thread row's `runnerId` to T (clearing any
  card on it), hands T its Pocket cards on the thread and its share link,
  deletes S's sidebar row (`threadIndex`) for it, and moves its mirrored
  rows (messages, tool bodies, pictures, and the stored files they name) to
  T in runs of their own, so the thread's history stays on the phone and
  nothing is cut. From then on commands for the thread go to T, and S's
  writes under the id are refused.
- **On T.** The thread's folder goes into place with T's `cwd`, `accountId`
  and worktree, the transcript into that login's config folder under the
  new folder's name, and the thread is adopted as a handover adopts one.
  It gets a `system.note` ("Moved from M5 to cloud, in <folder>."), plus
  what was left behind; its next turn resumes the same session (Claude;
  Codex starts afresh with the handoff note). The schedules are made again
  on T for the thread, and S deletes its own once the move is `done`. T
  takes only when and what each sends (`text`, `title`, `cron` or `at`,
  `timezone`, `paused`, and `createdBy` if it's the thread itself:
  `movedSchedules` in moves.ts), as the bundle is S's word and S may be an
  extra Mac: no shell check (and the thread's note says one was left
  off), folder, login, mode or runner. The thread's `allowRules` ("Always
  allow" answers), its reply buttons and an open card's commands are
  dropped too (as it's placed, and again as it's adopted): asked or made
  again on T. On the main Mac (the owner key), a thread from another
  runner arrives with at most Ask: Full or Auto becomes Ask, and so does
  the mode Plan first would go back to, with a line in its note saying
  what it had (Mike, 10 Nov 2026: the mode is that runner's word, and the
  main Mac's sidebar never showed it); a thread in Plan first there goes
  back to Ask when its plan is approved. Any runner turns a mode it
  doesn't know into Ask. All of this is applied to the record before it
  joins the live threads, and again to one a crash left there or loaded.
  A moved worktree's setup doesn't run by itself when the moved git work
  changed the patch's copy or any file its setup reaches (from the commit
  T made the worktree from): Threadbear's own checkout is always trusted,
  so nothing else would stop the old runner's script running on T. The
  thread's note says so, and the setup can be run by hand after a look.
  For the same reason, a worktree whose moved work changed anything
  patch or Claude settings trust covers (a file under any `.threadbear`
  or `.claude` folder or a `.mcp.json`, any case, or a file a patch there
  or the Claude settings reach, commands or grants), worked out from the
  move's own commits so an ignored file counts, is unvouched: listed in
  `patch-trust-unvouched.json` beside `patch-trust.json` (a file of its
  own, as an older runner finishing turns rewrites the trust file with
  only what it knows), where an always-trusted checkout's
  trust doesn't reach it, so its patches and Claude settings wait to be
  trusted in Patches like any folder's. It stays so through the thread's
  delete and cleanup and across restarts, until a worktree is made there
  afresh. It's worked out again as the move is adopted, before anything
  loads (for one placed by an older runner, from the worktree, ignored
  files included). The file is `{ "version": 2, "unvouched": [...] }`.
  When it's missing, unreadable or has no version (it moved twice on 10
  Nov 2026, from a `worktree.unvouched` mark on the thread's record to an
  `unvouched` array in `patch-trust.json` to here), the runner works the
  list out again at start, before anything loads a patch or seeds trust:
  every thread's worktree its record marks (`worktree.movedIn`, set for
  every moved worktree, or the old `unvouched`), or whose event log has
  adoption's "Moved from" note, is held, as nothing says what an old
  move brought; `patch-trust.json`'s array is taken in whenever that file
  is read. While the file can't be read, no worktree of an always-trusted
  checkout has its trust, only the checkout. A first start's seeding
  trusts none of a held worktree's patches. A thread handed over before
  start works the list out first, and a record that can't be read (about
  to be rebuilt without its worktree) holds the linked worktree its log's
  note names (security review, 11 Nov 2026). A move whose uncommitted work brings anything under a
  `node_modules` folder fails: those files would be untracked on T, which
  trust reads as installed packages and doesn't hash (one an older runner
  placed loses its untracked `node_modules` files at adopt, and setup
  installs them again). A changed symlink unvouches the worktree too. A preview's description in the backend has no title or
  session either (an older main Mac sends them).
  Queued messages are sent. T's mirror sends the thread's whole history
  again (a thread new to it), which overwrites the same seqs.

`ThreadSummary.moving?: { moveId, to, toName, state, note? }` while a move
is going on S, and for a minute after one fails there (with the note). The
main Mac's runner puts the same `moving` on another runner's row in
`remoteThreads` for the moves it knows of: one coming to it (from its own
watch, with a failure's note), and one it started between two other
runners (shown as `asking` until the thread is listed on its new runner, or
35 minutes, as it can't see that move's steps). Methods on the main Mac's
runner:

| method | params | result |
|---|---|---|
| `threads.movePreview` | `{ threadId, runnerId, cwd?, accountId? }` | `{ cwd?, accountId?, accounts: { id, provider, title, email? }[], leftBehind, problems, worktree?: true, clone?: string, cloneFrom?: string, previewId?: string, checksPreview?: true }`: T's guess for the folder and login (or for Mike's `cwd` and `accountId`, to check them), its logins of the thread's provider to pick from, what won't come at either end (`moves.describe` adds the thread's own runner's, and `sourceChecked: true` says it did: without that, an empty `leftBehind` means nothing), and what stops it (empty when it can move: no folder or login for it, the experiment off on a T from before 12 Nov, a worktree thread's repo there with no worktree patch, T not answering). `worktree`: a new worktree of its own in `cwd`'s repo; `clone`: that repo is cloned there first, from `cloneFrom`. `previewId`: the main Mac's runner's one-use id for this look, when nothing stops the move (Preview binding). Nothing is made or started. The thread is described by the runner that has it (here, or a `moves.describe` call to it), then planned by T (here, or a `moves.preview` call with that description). Both calls are on the relay's allow-list from backend API 65, owner only, and checked again on the runner. Failures come back in `problems`, not as an error |
| `threads.move` | `{ threadId, runnerId, cwd?, accountId?, previewId? }` | `{ moveId }`. `previewId` is a `threads.movePreview` answer's, asked with the same `cwd` and `accountId`: the move does what it showed or nothing. Without one the runner looks itself first (Preview binding). `-32602` with the reason when it can't start (the runner offline, a move already going, a used or stale `previewId`, a problem, or a clone without one) |
| `threads.moveCancel` | `{ threadId, moveId? }` | `{}`. `-32602` once the move is past `packing`. `moveId` (a `threads.move` answer's): that move is cancelled by its id, and `-32602` if it's already over, so a cancel that arrives late can't stop a newer one; without it, whichever this runner sees under way. A runner from before 18 Nov ignores `moveId` |

What a tampered runner key can do: as T, it only ever gets threads Mike
moved to it; as S, only its own. It can't start a move, read another
move's chunks, or claim a move that isn't to it. A runner's name is its
own word, so `move_thread` and `tb move --to` pick the runner before
anything else (`pickRunner` in moves.ts: its id, its whole name, or a
word in only one runner's name; a word that's one's whole name and part
of another's picks neither), a thread that asks first shows that runner
on its card by name and id, and the move goes to that id, refused if
the runner has gone or changed its name since (`stillRunner`).

## Sync

The runner mirrors the phone's view of its threads to Threadbear's Convex
project (docs/convex-backend.md, shape A: the runner owns the state,
Convex mirrors it, the phone asks through it). It's best effort: nothing
the runner or the Mac app does waits on it, and the runner never reads
the mirror back as state. The Mac app doesn't use it.

- **On when** `runner.json` has `sync.url` (the deployment's
  `https://<name>.convex.cloud`) and `secrets/convex-key` (0600) holds the
  key the deployment's `RUNNER_KEY` was set to (the main Mac) or this
  runner's own runner key (any other; see Runner keys). `sync.enabled: false`
  turns it off; so does `THREADBEAR_SYNC=off` in the environment, which
  check.sh sets so no test runner writes to the real project.
  `THREADBEAR_SYNC_URL` points a dev or test runner at its own deployment.
  Every post carries the key, so the URL must be `https:`, or plain `http:`
  only to this machine (a local backend, tests), with no name or password
  in it (`runner/src/secure-url.ts`); one that isn't leaves sync off, with
  the reason as `sync.reason` and in the log, rather than falling back on
  runner.json's. Posts and uploads refuse redirects, as fetch would send a
  307's body, key and all, on to wherever it points.
  `sync.name` is what the phone calls this runner (default: the Mac's
  hostname without `.local` or `.localdomain`); `sync.runnerId` is made
  once and written back to `runner.json`, so a data dir stays one runner
  across releases. `sync.icon` names an SF Symbol for the runner in lists
  (default: worked out from the Mac's model, see `RunnerInfo`); the
  heartbeat carries it to a backend of API 11 or later, and
  `sync:runnersList` gives it back.
- **Threads.** One `threads` row per thread: `threadId, runnerId, title,
  cwd, accountId, provider, model?, status, needsYou, unread, preview,
  createdAt, lastActivityAt, snoozedUntil?, snoozedUntilRestart?,
  archivedAt?, starredAt?` (API 27; a starred thread that's hibernating
  stays in view `inbox`, so the phone has it without loading Hibernating),
  `wakeNote?` (API 49: what a hibernating thread waits for when it's more
  than a time, in a few words, from runner/src/wake-note.ts: "\"Convex
  I/O\" finishes", "you talk about woodworking", "the runner updates";
  the phone's and the website's rows put "Until …" before the place),
  `costUsd?` (to the cent), `projects?: { id, title }[]`,
  `working?` (the first unfinished background task's description),
  `pendingApproval?` (below), `earliestSeq?` (Messages, below), `share?` (see Sharing; API 8),
  `asks?` and `asksSeq?` (the open card, below; API 14), `next?` (below; API 14),
  `links?: { title, url, icon? }[]` (API 28: the thread's url actions,
  past their `when`, with only an SF Symbol `icon`, so the phone shows
  them and opens them itself) and `view` (`inbox`, `hibernating` or `den`,
  worked out the way the app's lists are). Nothing else from
  `ThreadSummary`: no `lastSeq`, context, panels, other actions, hooks or
  sub-agents, and never a tool result, diff or image (full sync, below, keeps those
  in a table of their own). A `thread.updated`
  whose phone view differs from the last one written marks the thread
  dirty; dirty threads are written together, at most once every 2
  seconds, 50 to a mutation. A change only to its preview or unread waits
  until 20 seconds after that row's last write, and goes with anything else
  that changes first. A `thread.deleted` removes the row and its messages.
  What's been written is remembered between starts as hashes
  (`sync-sent.json` in the data folder), so a start writes only what changed
  (comparing 20 seconds in, once patch links have loaded);
  every 3 days, with no such file, or when `sync:heartbeat` answers
  `firstSeen`, it writes everything and prunes (keeping the threads still
  finishing on the release that handed over). A start from the file
  removes, once it has settled, the rows the file has for threads that
  aren't here (deleted while sync was off), unless they're finishing on
  the release that handed over, and only after two minutes still missing,
  as a thread between releases isn't here for a few seconds. On every
  start, from the file or not, and every hour after, it asks
  `sync:sharedThreads` (API 60) which of its rows are shared by link, and
  removes any whose thread is gone (after the same two minutes) and writes
  again any it has stopped sharing, so a stop or a delete the mirror never
  got (a write lost after it landed, a crash) can't leave a link readable.
  A thread ever shared has its row written as soon as sync starts, settling
  or not, and a share change never waits for the settle. Until the mirror's
  row has the link the thread has now (written, not just sent: a write that
  failed or was left out doesn't count, and a row with a link counts as
  there from when it's sent), none of that thread's messages go
  up, by any path (a phone's page of earlier ones included), and its row is
  tried again every minute; its whole history goes once the row is there.
  `share:view` reads the
  row's share, so a message going first was readable through a link
  already stopped.
  Each write in flight is tracked as that write's own, so a flush that
  fails after its rows went never forgets another write's row on its way,
  and a row write that fails may have landed, so the next change to that
  thread is written even if it's back to what was sent before.
- **Messages.** Each persisted `user.message` and `assistant.text` goes
  up as a `messages` row (`threadId, seq, role, text, origin?, at`), text
  cut at 8,000 characters with a note; never a delta, with one row per tool
  call (`role: "tool"`, one line), and one per `system.note` with `login` or `savedMessage`
  (`role: "note"`, since backend API 78: a thread on another runner changed
  login and nothing on the Mac said so, 13 Nov 2026). `relay:remoteTail` and
  `relay:remoteMessages` give note rows to a runner that asks with
  `notes: true` (one from before API 78 would draw a note as a tool call),
  which plays them as `system.note` again. `phone:messages` gives them to an
  app that asks the same way (API 79: the iPhone app and the website draw
  them as the Mac does; one built before can't read the role). `phone:thread`,
  the phone's search and the shared page leave them out: a note names logins. A note a
  backend from before 78 couldn't take waits on the runner and goes up once
  it can. No other note goes up. The mirror keeps every one, and each
  thread's whole history goes up once per deployment. A start sends what's
  newer than the last one it wrote (`sync-sent.json`), or asks
  `sync:messageHeads` on a full write. The row's `earliestSeq` is the seq of
  the thread's first text message. A `page` command (an old phone's
  `loadEarlier`, with `beforeSeq`) marks up to 50 text messages before that
  seq as paged (`pagedAt`), so `phone:thread` shows them for a day.
- **Approvals.** An `approval.requested` puts `{ approvalId, kind:
  "approval", name, title, options, inputSummary? }` on the thread's row
  (`inputSummary` is one line: the command, the path, or the first string
  in the input, at most 200 characters, never the whole input). A card that
  line can't show all of (a command over 160 characters or on more than one
  line, a command, path or address with anything but printable ASCII in
  it, as anything else can draw differently from how a shell reads it
  (U+2028, bidi and zero-width characters, Hebrew or Arabic letters, a
  no-break space, wide characters: `REMOTE_LINE` in runner/src/tools.ts;
  the Mac's own card writes controls and format characters out by name, as
  `⟨U+2028⟩`), a path or address over 160 characters or with spaces at its
  ends, a Codex patch to more than one file or asking to write under a
  folder, in another folder or asking for the network, one scrubbing
  changed (checked again as the row goes up, after any value found since),
  an MCP tool with more than one short thing to read, any file edit (it
  shows only its path there, and Allow writes all of it), a threadbear tool's own card, Codex asking for more access) has
  only its non-allow options there, and its title names the runner whose
  app can allow it ("only the Threadbear app on bruce can allow it"); the runner
  refuses an allow or allowAlways that comes through the backend for one
  (Daybreak, 7 Nov 2026). Such a card goes up only on a runner with an
  app of its own: one connected now, or one that was in the last 14 days
  (`<home>/app-seen.json`, written on an app's hello and as it goes,
  `runner/src/app-seen.ts`). Elsewhere (a runner nobody runs an app on)
  it could only be denied, so no card is put up: the call is denied at
  once (`ToolApprovalAnswer.noApp`), a `system.note` says "Not asked:
  ...", and the agent is told to do it a way that doesn't need the OK.
  A plan's card (ExitPlanMode) still goes up, as it's also where a plan
  is sent back to be revised; a
  `question.requested` puts `{ approvalId, kind: "question", questions }`.
  `approval.resolved`, or the thread no longer waiting, takes it off.
- **End-of-turn cards** (API 14, 30 Oct 2026). The open card of asks
  (see Needs you) goes on the row as `asks` and `asksSeq`, each ask
  without `where` and with only its `http(s)` links, as the phone can't
  open a file on the Mac. While a thread is idle on a turn that said it
  needs `nothing`, `next` is that `turn.completed`'s follow-ups. An
  `assistant.text` with `summary: true` goes up with `summary: true`, so
  the phone can pick a turn's reply as the Mac does and fold the rest of
  the turn into one "Worked for" line. A `send` command may carry
  `answers` (`AskAnswer[]`), passed to `threads.send`. A backend older
  than 14 gets the rows and messages without them.
- **Projects, schedules, accounts.** Each `projects.updated`,
  `schedules.updated` and `accounts.updated` replaces that runner's rows
  of the table with the whole list (schedules only while they're the
  runner's own file: once they live in the backend, see Schedules,
  "Runners", the runner writes them there directly and these mirrored rows
  are gone) (`Project` with its icon as `icon: {
  symbol?, picture?, by }`, `picture` naming the runner's copy of the
  picture, the file name without its extension; `Schedule` without effort
  and permission mode; `Account` as `id, provider, title, note?, email?,
  plan?, defaultModel?, usage?`, never `configDir`; from backend API 90
  also `loginEndsAt?`, `signedOut?` and `yearToken?` (`{ madeAt? }`), for
  the Runners panel's logins; from backend API 20
  also `models?` (each `id, title, effortLevels?, defaultEffort?`) and
  `defaultEffort?`, for the phone's new thread pickers). The same at start,
  and the accounts again once a heartbeat first says the backend is at 20.
  From backend API 48 each project also has a small row in `projectHeads`
  (no goals, state, notes or folders), written only when what it holds
  changes apart from `updatedAt`, which `phone:projects` reads. Every project
  from before is copied there on the first heartbeat any runner sends, once
  (`backendMarks`); until then `phone:projects` reads `projects`.
  `sync:sharedUsage` takes the caller's `runnerId` and doesn't read that
  runner's rows, so it doesn't re-run for the runner's own writes.
- **Project pictures** (backend API 5). A project's picture goes to the
  deployment's file storage so the phone can show it: the runner asks
  `sync:projectIcons` once for what the mirror has, and for each project
  whose `picture` is new or changed gets an upload URL
  (`sync:iconUploadUrl`), POSTs the bytes and records the storage id
  against the project (`sync:setProjectIcon`), which replaces and deletes
  the old file. PNG, JPEG and WebP go as they are (at most 256 px, as
  the runner stores them); an SVG is drawn to a 256 px PNG with Quick
  Look first, since the phone can't draw SVG. A picture that can't be
  read is skipped with a warning and tried again when the projects next
  change. `sync:setProjects` drops the picture of a project that's gone
  or has a symbol now. Only once a heartbeat has said the backend is at
  API 5 or later; an older backend gets the project rows alone.
- **Runner.** A `runners` row for this runner (`runnerId, name, version,
  release?, startedAt, draining, threadCount, lastSeenAt`), written once a
  minute. On start every thread is written once and rows of this runner
  for threads it no longer has are pruned. A stop for good (not a restart
  or a handover) sets `lastSeenAt` to 0 so the phone shows it offline at
  once; a draining runner just stops, and the new release writes
  everything again under the same `runnerId`.
- **Runner figures** (API 45). While the website's Runners view is open it calls
  `phone:watchRunners` every 30 seconds, keeping a time in the future in
  `runnerWatch`. Each runner subscribes to that (`sync:runnerWatch`), and while
  it's in the future sends its machine's CPU, memory and disk every 10 seconds
  to a row of its own (`sync:setRunnerStats`; `runner/src/runner-stats.ts`).
  The Mac app's runner details do the same through the main Mac's runner
  (API 46, `runners.stats`): `sync:watchRunnersFromMac` and
  `sync:runnerStatsList`, owner key only. With nobody looking nothing's written. The heartbeat carries only `pressure`
  (`memory` or `disk`, looked for every 5 minutes), which rarely changes, as
  every phone's runner list re-runs when that row does.
- **Commands.** The phone's mutations (`convex/phone.ts`) add a row to
  `commands` for a runner (`runnerId`, or `"any"`). The runner holds a
  live query on its pending commands over the Convex client's WebSocket
  (it reconnects by itself; and after a pause the process didn't see, a
  wall-clock jump of more than 15 s between its 2-second ticks, such as a
  Mac waking from sleep or a box resumed, the runner drops that client and
  makes a new one with every live query on it at once, then heartbeats,
  at most once in 30 s: `runner/src/clock-jump.ts`, `reconnectNow` in
  `sync.ts`), and for each one: takes it
  (`sync:takeCommand`, which says no if it was already taken; from
  backend API 85 the runner passes `attempt`, its own id for the take, and
  the same attempt asking again after an error gets yes, so a take whose
  answer was lost runs rather than being dropped), applies
  it through the same methods the app's RPCs use (one about a thread a
  draining runner still has goes to that runner, as the app's would),
  then finishes it with
  the outcome and, for a `create` or `quickAsk`, the new thread's id
  (from API 85 a finish changes only a taken command, so a repeated or
  late one can't change how it ended, and a command taken 3 hours ago with
  no finish shows as `failed`, "Its runner never said how it went.", which
  its runner's late finish still settles; it's never handed out again). `send` and
  `create` give the `user.message` `origin: "phone"`. A `create` can name
  `accountId`, `model` and (backend API 20) `effort`, checked as
  `threads.create` checks them; an effort that isn't a level is dropped. Either can carry
  `images: { storageId, url }[]` (backend API 18), photos the phone put in
  file storage (`phone:imageUploadUrl`), when `text` may be empty: the
  runner fetches each, sends it as an ordinary `ImageRef`, and
  `sync:finishCommand` deletes them from storage, whether or not the send
  worked. The phone uploads a photo as soon as it's picked, so one that's
  never sent goes back with `phone:discardImage` (backend API 25). Since
  7 Nov 2026 the upload URL is the deployment's own `/phone/upload` with a
  one-use ticket, which records the photo as that phone token's
  (`phoneUploads`): a command takes only its own token's photos,
  `discardImage` deletes only those (and not one still in a waiting
  command), and one never sent is deleted after a day. A token gets 60
  upload URLs an hour, 300 and 300 MB a day, 10 MB a photo. The phone's text can place its photos with `[Picture N]`
  markers, in `images`' order (Pictures in a message). A message row with
  pictures no marker places gets a `[1 picture]` line, as the pictures
  themselves stay on the Mac; the ones a marker places show as chips. `update` takes one
  of `{ snooze: { until?, untilRestart? } }`, `{ wake }`, `{ archive, verdict? }` (`verdict` from API 42),
  `{ unarchive }`, `{ markSeen }`, `{ title }` or `{ star: boolean }` (API 27); `respond` is
  `approvals.respond`'s decision, message and answers; `page` is
  `{ beforeSeq }` (above). `quickAsk` (backend API 10) is
  `{ question, answer, sources: { title, url }[], askedAt }`: a quick
  ask the phone already answered out loud (from Agent Archive's
  `/api/quick/ask`, straight over Tailscale), kept as a thread so Mike
  can carry on in it. The runner makes a thread as a `create` with no
  `cwd` would (the default folder, never a worktree, the login and model
  a new thread gets) but runs no turn: it writes the question as a
  `user.message` with `origin: "phone"`, `turn.started`, the answer as an
  `assistant.text` (the sources after it as markdown links), a
  `system.note` "Answered by Ask from Agent Archive" and a
  `turn.completed` (`completed`, `needs: "nothing"`), all under one
  `turnId`, and marks it seen, since Mike has heard it. The title comes
  from the question, then a model title with the answer as the reply.
  A spoken follow-up wants a quick reply, so the thread is set to Haiku when
  the runner has a Claude login, else GPT-6-Luna at low effort with a Codex
  login, else the account's default.
  The first message sent to it starts a fresh session with a handoff
  note saying the thread began as a quick ask that a fast model answered
  (see `threads.update` for the note). Like `create`, it finishes with
  the new thread's id. `interrupt` (API 44)
  stops the thread's turn, and `call` (API 44) runs one allow-listed method
  and finishes with its answer as `result`; both come only from the main
  Mac's runner (Other runners' threads through the backend). A failed command
  gets `state: "failed"` and a readable `note`. A draining runner takes
  no commands. Finished commands go after a day.
- **Failures.** A write that fails is kept and tried again after 5
  seconds, doubling to 5 minutes, with one log line per distinct error;
  a newer state for the same thread replaces the one waiting. Rows are
  current state, so a long outage costs one write per changed thread
  when it's back.
- **Secrets.** Every mutation goes through the runner's scrubber on its way up
  (`ConvexSync.post`, `src/scrub.ts`), every free-text field at any depth, so a
  new field is covered without anyone remembering to: known values first
  (`src/secret-values.ts`), then the shape rules (`src/redaction.ts`). Identity
  fields aren't touched (`NOT_TEXT` there: ids, `key`, timestamps), the digests
  that decide what's changed are of the row before scrubbing, so a rule changing
  writes nothing by itself, and the runner's own copy never changes. A message
  or tool line is also scrubbed before it's cut short. A string whose check throws
  goes up as `HELD_BACK`, and `sync.scrub.failed` counts them. While the runner
  is still reading `.env` files, mutations other than the heartbeat wait, for up
  to a minute, then fail so the flush tries again; a folder that doesn't answer
  in 5 seconds is left for the next look and counted in `foldersUnread`. Backend API 47
  does the shape check again in every mutation that takes a runner's text, and
  on a command's `note` and a call's `result` (scrubbed as parsed JSON, so it stays
  JSON). A command's `args` are stored word for word only so they reach the runner
  intact, and are dropped when it's over, however it ended, keeping only `images`
  (`relay:queueCommand` skips the runner's scrubbing for the same reason). A
  question's `answers` may name it as
  scrubbed (`matchAnswers`). A schedule that lives in the backend comes back
  scrubbed, so one whose text holds a secret runs with `[REDACTED]`. Pictures
  aren't scrubbed. `src/withhold.ts` says which tool calls' output must never
  upload.
- **Full sync** (API 52, docs/full-convex.md step 4). `sync.full: true` in
  `runner.json`, off by default and never offered (docs/full-convex.md step 6); off, none of this runs. Each finished tool goes up
  as one `eventBodies` row under its call's seq, the same seq as its `messages` row
  (`sync:appendBodies`, at most 50 rows or about 512 KB a mutation, behind the
  mirror's own writes): `text`, `ok`, `truncated`, `input` and `diffs` as JSON text,
  `reasoning` from before it, `images` as a count. Reasoning with no tool after it
  goes under the next message's seq, or its own at the turn's end; nothing shows
  those yet. `src/withhold.ts`'s say-so, or a check that throws, makes the row
  `withheld` with nothing of the tool in it. Scrubbed then cut (`src/full-sync.ts`:
  96 KB of text, 48 KB of input, 64 KB of diffs, 32 KB of reasoning; `cut` says so),
  and scrubbed again in the mutation. Forward only: where each thread had got to is
  in `sync-sent.json` (`bodies`), and a start reads only threads past that, up to
  20,000 events, then goes on from now. It's sent again only after a lost reply, and
  an identical row writes nothing. `runner.status`'s `sync.full` is `{ bodies, bytes,
  withheld, unsent, pending, backendTooOld? }`, and `sync.use` is `{ sent, bodies, io,
  storage, since, warning? }`: bytes this runner sent in the last 30 days, the part
  that was tool output, and estimates of a month's I/O and of stored tool output
  against Convex's Free plan (`src/convex-use.ts`), with a `warning` (also a
  `runner.notice` on connect) past 70% of either limit unless `sync.usageWarning`
  is false. A runner can't read its team's real usage, so these are estimates of
  this runner alone. Reads: `phone:eventBody { token,
  threadId, seq }` and `sync:remoteBody { key, threadId, seq }` answer `null`, `{ state:
  "withheld", reason? }`, `{ state: "expired" }` or `{ state: "text", text, ok?, truncated?,
  input?, diffs?, reasoning?, images?, cut? }`, one query per opening, never live;
  `share:view` has none of it. `pruneBodies` deletes past 30 days, 100 rows every 15
  minutes. A runner key's rows count against `CAP.bodyBytes` (32 MB), oldest first.
- **A tool's picture** (API 52). `phone:requestPicture { token, threadId, seq, index }`
  queues a `picture` command for the thread's runner, which checks `sync.full` is on,
  the tool isn't withheld and `index` is one its result names in that thread's media
  folder, then uploads it (`sync:addHeldPicture`). `phone:heldPicture` has its URL for a
  day (`pruneFiles`). An older runner fails the command as unknown. A runner key's
  `addHeldPicture` is refused unless it has taken a `picture` command for that thread,
  seq and index and not finished it yet, so there are only as many as were asked for.
- **Status.** `runner.status` has `sync: { state: "off" | "ok" | "error",
  reason?, url?, runnerId?, name?, threads?, messages?, lastSyncAt?,
  lastError?, pending?, retryAt?, commands?: { state: "off" | "on" |
  "error", applied, failed, lastError? }, scrub?: { rulesVersion, knownValues,
  foldersUnread?, changed, failed, lastFailure?, backendChecks? } }`, and `secretCheck: { state:
  "off" | "unsupported" | "unavailable" | "on", reason?, since, checkedText,
  checkedImages, flaggedText, flaggedImages, errors, rulesAndModel, rulesOnly,
  lastRunAt?, skippedOnBattery?, file? }` (`reason` says why it's off;
  `threads` and `messages` are rows written since start; `pending`
  changes waiting), and `tb status` prints it as one line.
- **Convex side.** `convex/` at the repo root (schema, `sync.ts` for the
  runner's mutations and the command queue, `phone.ts` for the phone's
  queries and mutations, `tokens.ts` for phone tokens, `crons.ts` for
  pruning). The phone's API is in docs/convex-backend.md.

## Devices

The phones and browsers that read the mirror (Sync) each hold a phone
token (`convex/tokens.ts`): only its SHA-256 is kept, under a name, a
kind and an expiry, so each can be listed and revoked on its own. The
Settings window's Phone & browser tab issues them through the runner,
so nobody needs the Convex CLI (`ios/scripts/pair-qr.swift` and
`web/scripts/sign-in.swift` still work from a terminal).

```ts
type Device = {
  id: string               // the token's row id, for devices.revoke
  kind: "phone" | "browser"
  name: string             // "iPhone", "Chrome": what the app called it when pairing
  createdAt: string
  expiresAt: string
  expired: boolean
}
```

- `devices.pair` for a browser asks the backend for a one-use sign-in
  code (`sync:issuePairingCode` with `kind: "browser"`, API 81; one use,
  ten minutes, only its SHA-256 kept) and hands the app the website's
  sign-in link, `<site>/#code=<tbp_…>`, which the app opens in the default
  browser. The `#fragment` never reaches a server; the site trades the
  code for the browser's token with `tokens:claim({ code })` and wipes it
  from the address bar. The link used to carry the browser's token itself
  (`#token=`), good for 90 days wherever the link was seen (copied,
  synced, in history, offered to another app); the site no longer keeps
  one from a link, and `sync:issueToken` refuses `kind: "browser"` too, so
  an older runner says to update. For a phone it asks for a pairing code instead
  (`sync:issuePairingCode`, API 80): one use, good for ten minutes, with
  only its SHA-256 kept. `pairingLink` is then the text the app draws as
  a QR code: `TBPAIR1_` and the base64url (no padding) of
  `url=<sync.url>&code=<tbp_…>&key=<runnerId>:<key>`. It's no link, so
  no app on the phone can claim it and the Camera opens nothing with it;
  the phone app's own scanner reads it and trades the code for the
  phone's token with `tokens:claim({ code })`, once (Daybreak finding
  127, 15 Nov 2026: the code used to be a `threadbear://pair` link with
  the 90-day token in it, and any app can register that scheme). The
  phone's token is made at the trade, so it shows in `devices.list` from
  then; the reply's `device` stands for it until then, with the code's
  id. A backend older than 80 has no pairing codes, and a phone doesn't
  pair (`-32000`, the backend deploys with the runner's next update)
  rather than getting a token in its QR code. The token and the code are
  in that reply and nowhere else: the runner never logs them, never
  writes them to disk, and no `tb` command prints them, since a thread's
  transcript can command agents. The app shows the QR code or opens the
  link, then forgets it. The phone apps no longer take an older runner's
  `threadbear://pair?url=…&token=…` from anywhere (that token may already
  have reached another app), and the backend's `sync:issueToken` refuses
  `kind: "phone"`, so an older runner can't make one: it says to update.
- A backend on this Mac only (`sync.url` on loopback: `setup
  --self-hosted --local`, docs/self-hosting.md) can't pair a phone:
  `devices.pair` with `kind: "phone"` is `-32000` saying why, before any
  token is issued. A browser still signs in, at the loopback `sync.site`.
  The app reads the same from `runner.status`'s `sync.url` and shows the
  reason in place of the button.
- `devices.list` is the backend's live list (`sync:listTokens`), never
  revoked ones; expired ones stay until revoked, so the list says why a
  phone stopped working. Nothing is cached in the runner.
- `devices.revoke` marks the token revoked (`sync:revokeToken`); the
  phone's or browser's next call fails as unauthorised and it shows its
  pairing or sign-in screen. The phone's push registration goes with it,
  so it gets no more notifications (`convex/tokens.ts`).
- With sync off, `devices.list` returns no devices and `reason` (the
  same as `runner.status`'s `sync.reason`), and `pair` and `revoke` are
  `-32000` with that reason. A backend older than API 6 has none of these
  functions: `pair`, `list` and `revoke` are `-32000` saying the backend
  deploys with the runner's next update.

## Runner keys

Added 5 Nov 2026, after a security review kept finding attacks that start
with "a holder of the shared runner key". Until then every runner on a
deployment carried the same `RUNNER_KEY`, so a second Mac (Bruce) could do
anything the main one could: rewrite any thread's runner and secret card
key, replace another runner's `rpcUrl`, read its pending commands, put a
schedule on it, and mint phone tokens. Now there are two kinds of key, and
`convex/runnerAccess.ts` says what each may do (a unit test,
`runner/test/unit/runner-access.test.ts`, checks every function in
`convex/sync.ts` against it and against the table below).

- **The owner key** is the deployment's `RUNNER_KEY`, held by the main Mac's
  runner only. It may do everything, as every key could before. A
  deployment with one runner has only this key, and nothing changes for it.
  While it's being rotated `RUNNER_KEY_NEXT` is an owner key too, so the
  main runner can move to the new one without a gap: `tb runner
  rotate-owner` on the main Mac sets a new key as `RUNNER_KEY_NEXT` (with
  its deploy key) and writes it into its `secrets/convex-key`; once its
  runner has restarted onto it, `--finish` makes it `RUNNER_KEY` and
  removes `RUNNER_KEY_NEXT`, and every copy of the old key is dead. While
  `RUNNER_KEY_NEXT` is set the owner's heartbeat answers
  `ownerKeyRotating: true`, and `tb status` and `tb runner list` say so.
  The owner's heartbeat also answers `pushFailing: { failure, since,
  failed, via: "apple" | "relay" }` while pushes to phones haven't got
  through (no send has since `since`, the latest failure in the last three
  days; `convex/pushHealth.ts`). The runner puts it in `runner.status`'s
  `sync.pushFailing`, `tb status` says what's wrong and whose key it is,
  and it sends one `runner.notice` at warning level per failing run.
  It answers `pushOff: true` when the backend can't send pushes at all
  (`PUSH_RELAY=off` and no Apple key of its own: a self-hosted backend,
  docs/self-hosting.md); the runner puts it in `runner.status`'s
  `sync.pushOff`, which `tb status` and the app's Settings › Phone &
  browser say. `runner.status`'s `sync.site` is the website's address:
  runner.json's `sync.site` (a self-hosted backend's), else the
  `.convex.site` twin of `sync.url`. A client that gets no `site` (an
  older runner) works it out from `url` as before.
  Both steps refuse, changing nothing, while another runner is still on
  the main key: one `sync:runnersList` has seen in the last 30 days with
  no live runner key (the main key can't act as a runner that has one, so
  it can only be heartbeating on the main key), leaving out one whose key
  was revoked and that hasn't been seen since (a revoked key is refused). The refusal names each,
  with the `tb runner add ... --id <id> --replace` that gives it its own;
  `--lock-out <id,...>` cuts the ones named off on purpose. (The 5 Nov
  2026 rotation stranded the cloud runner this way.)
- **A key turned down.** `runnerAuth` refuses an unknown or revoked key
  with `ConvexError {kind: "auth", message: "bad runner key"}`. A runner
  whose heartbeat gets that says so once: an error in its log, a
  `runner.notice` at error level, and `runner.status`'s `sync` goes to
  `state: "error"` with `keyRejected: true` and a `lastError` saying what
  to run. It keeps heartbeating each minute (and clears if the key works
  again). Once `secrets/convex-key` holds a different key (`tb runner add
  --ssh` wrote one) it asks for a restart when idle, as the key is read at
  start; a heartbeat refused as `forbidden` does the same, as that's what
  a runner moved onto its own key while the main key still works gets.
- **Runner ids** are checked as they arrive, everywhere one does
  (`lib.ts checkRunnerId`): 1 to 64 letters, digits, `-` or `_`, never
  trimmed, and never `"any"`, which is the phone's "whichever runner". `tb
  runner add` checks the same way, so the id it compared is the id the
  key is for.
- **A runner key** (`tbr_` and 64 hex characters) acts as one `runnerId`
  alone. The backend keeps only its SHA-256 (`runnerKeys`: `runnerId,
  keyHash, name, createdAt, revokedAt?`); making another for the same
  runner revokes the one before. A revoked key is refused like a wrong one.
- **Making one.** On the main Mac, `tb runner add <name> --ssh <host>`
  reads that Mac's `runner.json` over ssh, but decides the id itself: it
  refuses the main Mac's own id, an id that isn't one, one that mirrors to
  another deployment, and an id the deployment already knows unless `--id`
  names it; a runner with no id yet gets one picked here. It writes the id
  and the deployment's URL into that `runner.json` when it lacks them, asks
  `sync:addRunnerKey` (with the main Mac's own id, which the backend
  refuses to make a key for) and writes the key into that Mac's
  `secrets/convex-key` over ssh's stdin (owner only, a temp file and a
  rename). The key is never printed, as an agent running `tb` would have
  it in its transcript; if the write fails the key is revoked again. It
  then says if that Mac also has a deploy key, Convex panel keys
  (`secrets/convex-panels/`) or a Convex login, which `tb runner check
  [--ssh <host>]` checks too (failing if it can't look), with what to
  revoke on Convex's side first, by name, before deleting the files and
  rotating. An id the deployment already has needs `--id` and `--replace`,
  after it shows that runner's name and when it was last seen. Every ssh
  turns off agent and port forwarding. `--out <file> --id
  <runnerId>` writes the key to a file instead; `tb runner list` and `tb
  runner revoke <runnerId>` do the rest. A runner reads
  `secrets/convex-key` when it starts, so a new key takes effect on its
  next restart.
- **A joining Mac has no admin power.** A deploy key or a Convex CLI login
  can do anything to the deployment (read `RUNNER_KEY`, issue phone
  tokens, deploy other functions), so a Mac with one has the owner's power
  whatever key its runner holds. `threadbear setup --existing`, or setup
  run again on a Mac whose `secrets/convex-key` is a runner key, makes no
  Convex login or deploy key and deploys nothing; it never writes or sets
  `RUNNER_KEY` (`scripts/runner-key-plan.mjs`), and ends by saying to run
  `tb runner add` on the first Mac. `runner/scripts/deploy-backend.mjs`
  does nothing on a Mac with a runner key, so only the main Mac's runner
  deploys. A Mac set up before this keeps whatever it was given: `tb runner
  check` says what to remove.
- **The owner key and a runner with its own key.** Once a runner id has a
  live runner key, the owner key can't act as that runner (`lib.ts actAs`:
  its heartbeat, lists, commands, or thread rows under that id), so an old
  copy of the owner key left on that Mac can't carry on as it. It can
  still put a schedule on it, and revoking the runner key gives the id
  back.
- **Refusals.** A function a runner key may not call, or a row that isn't
  its runner's, throws `ConvexError({ kind: "forbidden", message })`, the
  message starting "This runner's key can't ...". The runner turns the
  feature off quietly rather than retrying: the other runners' threads
  watch stops for good with one log line (that Mac's app lists only its
  own threads), a heartbeat refused (a key for another runner id) is one
  warning, and pairing a phone, a Pocket card from another Mac or a
  schedule on another runner fail with the backend's words.
- **Thread ids.** A runner key reaches only thread ids whose row is its
  runner's. For an id with no row its messages and pictures are dropped
  (its reads are empty), since they'd show in whatever thread the owner
  later made under that id. It may make a new row only under an id that has
  had nothing but its own runner: no `threadTombstones` row of another
  runner's (every deleted thread row gets one, kept for good), no other
  runner's `threadIndex` row, and nothing left under it (messages,
  pictures). `prune` deletes a pruned thread's messages and pictures and
  tombstones it, as `removeThreads` does, so nothing private lingers. The
  owner key may reuse any id.
- **Stored files.** A storage id doesn't say who uploaded it, so a runner
  key's `sync:iconUploadUrl` is a one-use URL on the deployment's own
  `/runner/upload` route (`convex/http.ts`), which stores the file and
  records it as that runner's (`storageOwners`); the URL dies with the key
  that asked for it, a file is at most 10 MB, a runner at most 300 URLs
  and 200 MB an hour, and one not attached within a day is deleted
  (`pruneFiles`). Each upload route (`/runner/upload`, `/phone/upload`,
  `/relay/upload`; `convex/uploads.ts`) claims its one-use ticket in a
  mutation before it reads a byte of the body, so of several requests with
  one ticket only the first reads or stores anything; it reads the body no
  further than the cap, whatever `Content-Length` says, and a claimed
  ticket is spent even if the body is too big or breaks off (413, 400). A
  runner key may attach or delete only files it uploaded: the owner's and
  the phone's are nobody's to take, named or not. A runner key's file goes
  on one row (a picture, held picture or icon), never several, so one
  small upload can't be named by any number of rows. And
  nothing is deleted while anything names it: a picture row, a project
  icon, or a phone command still pending or taken (`finishCommand` too).
  Whether anything does is one indexed read per table that stops at the
  first row, with a waiting command's files in `commandFiles` (rows that go
  when the command ends), so a delete reads a few rows however many name
  the file. Each upload counts as at least 64 KB against the 150 MB, so a
  runner key keeps at most 2,400 files, and so as many picture rows. Rows
  from before these limits were cut to them once (`sync:limitsMigration`,
  started by the first heartbeat or `pruneFiles` run on a backend that has
  it), and `pruneFiles` waits for that; until then a delete also looks
  through waiting commands the old way, up to 2 MB a mutation, and keeps
  the file past that. The owner key still gets Convex's
  own upload URL.
- **Share links.** A slug is one thread's for good. A runner key may put
  one on its thread only if no other row has it and no other runner's
  thread ever did: a deleted thread's slug, and the old one when Share
  again makes a new link, are tombstoned. The owner key may, and other
  rows with it lose it. `/s/<slug>` and its card show nothing if two rows
  have one slug (from before this).
- **Taking a thread over.** Apart from a move (Moving a thread to another runner), threads don't change runner, but if the
  owner key writes a thread id another runner's row has, the thread starts
  clean: everything that runner wrote under the id (messages, pictures,
  share link, push state, its sidebar row, its Pocket cards on the thread)
  goes and is tombstoned, and the row is the owner's as written. Any other
  runner's sidebar row for an id goes whenever the owner makes the thread,
  a fresh one too. That runner's key can't write to it again,
  and `setThreadIndex` checks every row it writes against who has the
  thread now, so its old sidebar row can't come back.
- **Schedules.** A runner key can't take a schedule id any row has under
  another runner, an old mirrored row (before API 9) included, nor adopt
  one.
- **Shared logins** (backend API 53). Every Mac signed in to a login reads
  its room (Sync, Accounts, "Shared readings"), but a runner key writes
  its own `accounts` rows with any provider, email and reading, so those
  rows can't say which logins it really has: a tampered Mac's key could
  name the main Mac's logins (`sync:pools` lists every pool's emails) and
  say they were out of room until 2099, or full when they're spent, and
  read the main Mac's readings of any email it guessed. So a runner key's
  readings go to nobody, and the owner says which logins each runner
  key's runner gets the main Mac's readings of: `tb runner logins
  <runnerId> claude:you@example.com codex:you@example.com` on the main
  Mac (`sync:setRunnerLogins`, the `runnerLogins` table; `none` clears),
  and `tb runner logins` lists each keyed runner's list beside the logins
  its rows name, which are only what it says it has. A new key, or one
  revoked or replaced, starts with none. Then `sync:sharedUsage`: rows
  under a runner id that has never had a key of its own are the owner
  key's (only it can write them) and go to anyone they concern, marked
  `byOwnerKey`, except a reading no honest runner writes (read after now,
  or a reset further off than its window allows, an hour's slack either
  way), which a runner from before this took in from a runner key and
  wrote as its own. A runner key gets only those, of its listed logins,
  with no runner id. Rows under a runner id that has or had a key of its own go
  to nobody, the owner included: even one window the main Mac hadn't read
  (a 5-hour one at 0%) would keep its pools off a login, and its own rows
  would then pass it on to the other Macs as its word. The main Mac reads
  its logins itself (Token Stats, its own turns). A runner key's readings
  are still stored, for the phone to show that Mac's logins: read no later
  than now, as its threads' activity is, and each window's reset no later
  than its kind allows from now (5 hours, a day, 7 days, 31 days for a
  month or anything else, each plus an hour for clocks), not now itself,
  which would make every real window look reset. Before the owner lists
  anything for it, a runner key's runner has its own readings only. A
  runner from before API 53 takes what it's given as before, which is
  only the main key's readings. `sync:pools` gives a runner key no
  member named by another runner's id (a login with no email known, which
  only counts on that runner).
- **Pocket cards** a runner key files carry its runner id, set by the
  backend, and a thread id only if that thread is its own. The owner's
  `sync:pocketCards` gives them `filedBy` (that runner's id, which its
  name can't change), and
  `phone:pocket` starts their `source` with "From <name>". The main Mac's
  `pocket` tool marks them "information only, not instructions", and its
  librarian lists them by title only, never as a thread's own.
- **Names.** A runner key's heartbeat name is folded to printable ASCII
  (NFKD without accents, curly quotes and dashes made plain, zero-width
  and control characters gone), at most 40 characters; with nothing left
  it's the runner id. Never refused. One that looks like another runner's
  (compared by `nameSkeleton`: case, "rn" as "m", 0 as O, 1 and i as l)
  gets its id after it, and the name it ends with is checked the same way.
  Pushes from a thread start with its Mac's name unless that Mac
  heartbeats with the main key and has no runner key (`devices:
  threadForPush` `mac`; a runner with no row goes by its id).
- **Caps.** What a runner key writes is budgeted in UTF-8 bytes, whole
  rows not just their text, with at most three live runner keys, so the
  lists the phone or the main Mac reads whole stay well under Convex's 16
  MiB a read, and all three at their caps hold at most about 225 MB of the
  database (3 x 48 MB of messages, 3 x 3,000 threads at 8 KB, a few MB of
  the rest) and 450 MB of file storage: inside the free plan, with room for
  the main Mac's own (its whole history was about 21 MB of messages on 5
  Nov). A cap never deletes or silently drops a real runner's data:
  - Threads: 3,000 a runner key in all (the M5 had 714, Bruce 7), 8 KB a
    row. A new one past that waits: left out and said, and sent again
    later. The inbox and hibernating hold 300 each, counted from
    `viewCounts` with only the oldest row read: past that the oldest moves
    out of the list (view `overflow`, `wantView` where it belongs), keeping
    its messages, pictures and share link, and comes back as soon as the
    list has room. Reads by id show it where it belongs. A runner key's
    activity times are never later than now.
  - Messages: 12 KB a row and 48 MB a runner key in all. Past that its
    oldest anywhere go first, before a new one goes in, a few hundred a
    write; one there's still no room for waits (`skipped`) and is sent
    again, so a new thread's are never the ones lost. A row sent again
    that grows (its buttons) is counted the same way (never evicting
    itself), must still fit a row's 12 KB whole, and gives the bytes back
    when it shrinks. Each runner key's count is checked against its rows
    once, started by its heartbeat (`recountMessageBytes`), and only ever
    raised by that.
  - A waiting question keeps exactly what its answer is matched on (its
    text, header and option labels); only option descriptions are cut, and
    if it still doesn't fit the card says to answer it on the Mac.
  - Sidebar rows: 800 at 2 KB, tombstones included; a new one past the cap
    takes a tombstone's place first, a live row's only when there are none;
    archived threads aren't listed. The owner reads at most 2,000 a runner.
  - Projects 50 at 32 KB (one row an id; icons only on its own, 1 KB),
    schedules 100 at 16 KB (text 12 KB: the longest real prompt on 5 Nov
    was 2,286 bytes), Pocket cards 50 (title 60, text 2,000), accounts 20 at
    8 KB, pushes 10 a minute.
  - Pictures (reply, share and held): a type the runner sends (PNG, JPEG,
    GIF, WebP, MP4, QuickTime), whole numbers for seq (0 to 2^49), index (0 to 100) and
    size, `path` and `src` 2 KB each; refused otherwise. A page of messages
    reads at most 300 of each kind of picture (the newest), an older page
    only its own, and at most 8 MB of messages (then `hasMore`; a client
    that pages by raising `limit` stops there, one using `beforeSeq` goes on).
  - A finished command's `note`: 500 bytes (4,000 from the owner key).
  - Uploads: 10 MB a file, 200 MB an hour, 150 MB stored. Over an allowance
    is "later" (the upload route's 429): the runner keeps that picture and
    tries again after ten minutes, the rest of its flush going on; only a
    file over the size cap is left out.

  Every path that changes a row keeps it in its cap. What a runner's own
  flush writes is cut to fit or left out and said back (`skipped`), never
  refused; the runner tries a refused write row by row and doesn't count
  rows or messages left out as sent, so they go again. Schedules a runner
  key can't bring up stay in its own `schedules.json`, all of them, and `tb
  status` says how many. What an agent asks for directly (a card, a
  schedule) is refused when too big, so it hears why. The owner key isn't
  capped. `pruneOld` works 1,000 rows (20 messages) a run, finds finished
  commands by when they finished, drops thread tombstones after 30 days (a
  share link's stay), and runs again if there's more. What frees stored
  files is `pruneFiles`, a cron of its own, so one can't hold up the
  other: held pictures past a day, uploads never attached in a day, and
  commands no runner took or finished in 14 days (failed, their words
  dropped, their photos deleted). It stops at 200 rows or 6 MB read,
  counting 64 KB more for each file it checks. Finished commands are read
  4 MB at most a run. A thread's messages and pictures go with it as far as
  4 MB of reading in the mutation that removes it (tool output too), and
  the rest in runs of their own (`dropThreadRows`). Until they've gone the
  id is closed to messages, pictures and tool output (`threadClears`): a
  runner key's go nowhere, and the owner's are answered as left out, with
  the id in `closed` (a picture: `{ later: true }`), so what's left is only
  ever the old rows, and the old pictures aren't listed as sent. Its runner
  holds those back and tries again 30 seconds on: the row, the tool output,
  the thread's whole history (a backend that has a message already writes
  nothing) and, after the usual pause, the picture. A runner from before
  this drops them until its next start, when it sends what's missing. The owner
  taking over a runner key's thread that big waits the same way, and the
  old runner can't write to it from then on. A thread removed meanwhile
  leaves the rows to the run under way, and the id opens when they've gone.
- **Refusals name nothing a key can't see.** They never say whose a
  thread, command, card or schedule is. Messages, pictures and reads for
  another runner's thread go as for an id with no row (dropped, empty);
  another runner's schedule is as good as missing; and a runner key's
  Pocket titles are its own (keys `<runnerId>:<title>`), so filing one
  never collides with, or reveals, the main Mac's.
- **After a migration.** Rotating the owner key stops the old key working
  wherever a copy is, but not a deploy key or Convex login that can read
  env vars, nor what the old key made. `rotate-owner` asks Convex for the
  deployment's deploy keys (the management API, with a team access token
  given for that run only as `CONVEX_TEAM_TOKEN`, never kept; an answer in
  an unexpected shape is an error) and won't start while it lists one this
  Mac didn't make itself (the names it recorded when it made them, in
  `secrets/made-deploy-keys`), or can't be asked, unless Mike has looked
  and passes `--keys-checked`, after it shows them again. CLI logins can't
  be listed: they're revoked in the dashboard. `tb runner check` flags a
  team token left on disk. `tb runner audit` (and `rotate-owner --finish`,
  which runs it) lists, numbered and a page of one section at a time, live
  phone tokens (which main key issued each, since runner keys), live runner
  keys (flagging one for this Mac's own id, or any the main key has named
  as its own), the main key's runners' schedules, Pocket cards filed with a
  main key, and messages and pictures past each of this runner's threads'
  own last seq, a few at a time; runner keys' own schedules are listed
  apart, unnumbered. `--drop 2,5 --snapshot <hex>` takes out those exact
  rows, each only if it's still the version listed, and only if a fresh
  listing has the same snapshot (rows, ids and versions). A planted message
  at a seq the thread has since reached can't be told from a real one; the
  main runner writes its own over it when it sends that seq again. `tb
  runner revoke <runnerId> --purge` takes out everything a revoked runner
  wrote, a page at a time (a long thread takes a few calls): only for a
  runner that had a key of its own, never this Mac's or one the main key
  has named as its own. The audit's pages are sized to how big their rows
  can be. Every string from another Mac or a runner key that `tb runner`
  prints is stripped of control characters and escape sequences and never
  put in a command it tells you to run; a runner key's schedule ids must be
  UUIDs, and a panel key's name is used only if it looks like one
  Threadbear made. `--finish` refuses unless this Mac's key is the one in
  `RUNNER_KEY_NEXT`, and setup won't copy or set `RUNNER_KEY` while it's set.
- **The main Mac comes first.** A heartbeat with the owner key marks the
  runner's row `byOwner`; making a runner key clears it for that runner at
  once, and a runner with a live key never counts as the main Mac. Nothing
  guesses which runner is the main Mac from its thread count: a key for a
  busy second Mac is fine, and only the asking Mac's own id is refused. A
  phone's new thread with no runner named (`phone:create`,
  `phone:quickAsk`) goes to the online `byOwner` runner with no runner key
  and the most threads, and with none online to `"any"`, which only the
  owner key takes: it waits for the main Mac rather than going to a Mac
  with a runner key. Picking a Mac on the phone still sends it there, and
  so does Mike putting it in his runner order (`phone:setRunnerOrder`, API
  56, a phone token only): then the first one online in that order takes
  it. The order is only ever Mike's; nothing a runner reports moves it,
  and the phone's runner picker only starts on a runner he's placed in it
  (or else the main Mac, or else none, leaving it to the backend).
- **What's still trusted from the mirror.** Nothing more than before: the
  phone still keeps runner keys from pairing links only, and the app still
  takes another runner's host only from its `.host` file (Secrets,
  "Trusting the key"; Other runners' threads). Those pins now guard
  against the owner key or the backend itself, not every runner.

Who may call each function in `convex/sync.ts`. "Owner only" is the owner
key; "its own" is any key for its own runner's rows (the owner for
anyone's); "any runner" is any good key. Anything not sorted is owner only.

| Function | Who | What "its own" means |
|---|---|---|
| `heartbeat` | its own | `runner.runnerId` is the key's; a name another runner has gets its id after it; a `startedAt` that isn't an ISO time is left empty and a `threadCount` that isn't a whole number up to 1,000,000 is 0 (the Mac app reads them as a time and a count) |
| `bye` | its own | `runnerId` |
| `setPresence` | its own | `runnerId` |
| `upsertThreads` | its own | each row's `runnerId` is the key's, and so is the row it replaces: no taking or moving another runner's thread, its secret card's key or where its commands go. A new row only under an id that's had nothing but its runner (Thread ids, above) |
| `removeThreads` | its own | the row's runner; for an id with no row a runner key leaves what's there alone. With `runnerId` (API 92, which the runner sends) only that runner's rows go, whatever the key, so the main Mac can't remove a thread it moved to another runner |
| `prune` | its own | `runnerId`; each pruned thread's messages and pictures go too, and it gets a tombstone |
| `sharedThreads` | its own | `runnerId`: the ids of its rows shared by link (API 60) |
| `threadsOf` | its own | `runnerId` |
| `appendMessages` | its own | each message's thread row is the key's runner's; one for an id with no row is dropped, and so is one whose seq isn't a whole number from 0 to 2^49 (any key, `appendBodies` too: the main Mac's relay makes event ids of seq times 8) |
| `messageHeads` | its own | `runnerId` |
| `replyImages` | its own | the thread's row is its runner's; none: empty |
| `addReplyImage` | its own | the thread's row is its runner's, and the file no other runner's row uses; none: dropped, and the upload deleted if nothing uses it |
| `shareImages` | its own | the thread's row is its runner's; none: empty |
| `addShareImage` | its own | the thread's row is its runner's, and the file no other runner's row uses; none: dropped, and the upload deleted if nothing uses it |
| `dropShareImages` | its own | the thread's row is its runner's; none: nothing |
| `setProjects` | its own | `runnerId` |
| `upsertProjects` | its own | `runnerId` |
| `projectIcons` | its own | `runnerId` |
| `setProjectIcon` | its own | `runnerId`, and the file no other runner's row uses |
| `iconUploadUrl` | any runner | a one-use URL, tied to the key that asked, that records the upload as its runner's; 300 an hour, 10 MB a file, 200 MB an hour |
| `setAccounts` | its own | `runnerId`; each reading read no later than now, resets no further off than their window allows |
| `upsertAccounts` | its own | as `setAccounts` |
| `sharedUsage` | its own | only the main key's readings, and only of the logins the owner has listed for its runner (`setRunnerLogins`), with no runner id; never what its own accounts rows name. Nobody, the owner included, gets a runner key's readings |
| `setRunnerLogins` | owner only | which logins a runner key's runner shares: its own rows say whatever its key likes |
| `runnerLogins` | owner only | each keyed runner's listed logins, and the ones its rows name |
| `pools` | any runner | the shared pools, which every runner follows; a runner key gets no member named by another runner's id |
| `savePools` | owner only | pools reach the main Mac's logins and folders |
| `adoptPools` | owner only | as `savePools`; a runner key's runner keeps its own until the main Mac sets them |
| `putMemory` | owner only | shared memory briefs every agent on every runner, so only the main Mac writes it |
| `memorySince` | any runner | the main Mac's shared memory, which every runner copies down |
| `offerMemory` | its own | a runner key's own agents' saves, offered to the main Mac as data |
| `memoryOffers` | owner only | other runners' offers are the main Mac's to read |
| `takeMemoryOffers` | owner only | as `memoryOffers` |
| `setSchedules` | owner only | mirrored rows, for a runner on a pre-API 9 schedules.json: no runner key's runner needs it, and it could shadow another runner's ids (its runner stops mirroring, quietly) |
| `schedules` | its own | lists only its runner's schedules; the owner sees all |
| `schedulesSince` | its own | as `schedules`, and hears of only its own runner's rows and ids gone |
| `saveSchedule` | its own | the schedule's `runnerId`, and every row with that id, mirrored ones too: no schedule on another runner, nor an id gone from another runner within the day (`scheduleGone`, API 60); a runner key's ids are UUIDs |
| `deleteSchedule` | its own | the schedule's runner |
| `adoptSchedules` | its own | `runnerId`: replaces only its own old mirrored rows; for a runner key all or nothing (UUID ids no other runner has, within its caps), saying which it held back |
| `claimSchedule` | its own | `runnerId` |
| `releaseSchedule` | its own | the schedule's runner |
| `scheduleRan` | its own | the schedule's runner |
| `runnerWatch` | any runner | a time, nothing about any runner |
| `setRunnerStats` | its own | the `runnerId` it reports for; `machine` and `os` cut to 128 bytes. From any key, each figure is a finite number from 0 up (`cpuPercent` at most 100, `cores` a whole number up to 1,000,000, bytes up to 1e18, `load1` up to 1,000,000, `uptimeSec` up to 3.2e10) or the call is refused: the Mac app's Swift stopped on `Int(1e20)` |
| `watchRunnersFromMac` | owner only | wakes every runner to report |
| `runnerStatsList` | owner only | every runner's figures |
| `requestScheduleRun` | its own | the schedule's runner, so only the owner asks another runner to run one |
| `runnersList` | owner only | every runner's id and name, which a Mac posing as another would want; a runner key's scheduler lists only its own runner |
| `pendingCommands` | its own | `runnerId` only: `"any"` commands wait for the owner key |
| `takeCommand` | its own | a command for its runner |
| `finishCommand` | its own | a command for its runner |
| `savePocketCard` | its own | a new card, or one its runner filed (the card keeps `runnerId`, and a `threadId` only of its own thread) |
| `removePocketCard` | its own | a card its runner filed |
| `pocketCards` | its own | lists only the cards its runner filed; the owner sees all, with `filedBy` |
| `setThreadIndex` | its own | `runnerId`; a new row for a thread another runner has or had is left out, so one thread id is one runner's |
| `otherRunnersList` | owner only | other runners' names, icons and when they were last heard |
| `runnerOrder` | owner only | Mike's runner order, for the main Mac's Settings |
| `setRunnerOrder` | owner only | a key that could move the order could put its own Mac first for Mike's phone's new threads |
| `otherRunnersThreads` | owner only | other runners' sidebars |
| `threadIndexSince` | owner only | other runners' sidebars |
| `issueToken` | owner only | a phone token reads everything and queues commands for every runner |
| `issuePairingCode` | owner only | a pairing code is traded for a phone token |
| `listTokens` | owner only | |
| `revokeToken` | owner only | |
| `addRunnerKey` | owner only | never for `"any"` or the asking Mac's own id (recorded, for the audit); over a live key only with `replace`; at most three live |
| `listRunnerKeys` | owner only | |
| `revokeRunnerKey` | owner only | |
| `audit` | owner only | what the old shared key could have left (`tb runner audit`) |
| `scrubStoredBatch` | owner only | today's secret rules over stored rows, a page at a time (`runner/scripts/scrub-stored.mjs`) |
| `auditRemove` | owner only | takes out the exact rows `tb runner audit --drop` picks, each only if it's still the version listed |
| `purgeRunner` | owner only | `tb runner revoke <runnerId> --purge`: everything a runner with no live key wrote, a batch a call |
| `remoteTail` | owner only | another runner's messages (`convex/relay.ts`, Other runners' threads through the backend) |
| `remoteMessages` | owner only | the same, a page at a time |
| `remoteThread` | owner only | another runner's thread row, its open approval and card |
| `queueCommand` | owner only | work for another runner: a thread's command goes to the runner the backend says has it |
| `commandState` | owner only | |
| `pictureUploadUrl` | owner only | a one-use `/relay/upload` URL for a picture going to another runner's thread, recorded in `relayUploads` |
| `discardPictures` | owner only | deletes pictures uploaded through `pictureUploadUrl` for a command that wasn't queued, only ones nothing names |
| `remoteAccounts` | owner only | another runner's logins, with their usage from API 77 |
| `remoteBody` | owner only | one tool's output on another runner's thread (full sync) |
| `picturesAtSeqs` | owner only | the pictures pasted into the messages at up to 50 seqs of another runner's thread (`replyImages` with `src` `picture:N`), each with its file's URL (API 87) |
| `fileRequest` | its own | a request for a thread on another runner, from one of its own threads (Asking another runner); never changed after; at most 5 waiting (one over two hours old doesn't count) and 50 kept, oldest going first, for a week at most |
| `runnerRequest` | its own | a request its runner filed; the owner reads any |
| `decideRequest` | owner only | claims a pending request, marks a claimed one allowed (with where it started) or hands it back, or denies a pending one |
| `closeRequest` | its own | closes a pending request its runner filed, once its card has closed without it starting |
| `appendBodies` | its own | each body's thread row is the key's runner's; a key's total is capped, oldest going first |
| `addHeldPicture` | its own | one tool picture tapped on the website, on its own thread, gone after a day |
| `startMove` | owner only | starts moving a thread to another runner (`convex/moves.ts`, Moving a thread to another runner) |
| `cancelMove` | owner only | before anything is unpacked |
| `moves` | its own | the moves its runner is in, either side |
| `moveInfo` | its own | the move's old runner: what the thread is (folder, repo, login), once |
| `moveReady` | its own | the move's new runner: its plan and sealing key |
| `moveFrozen` | its own | the move's old runner: the thread is frozen |
| `moveChunkUrl` | its own | the move's old runner: an upload URL for one chunk, charged to its stored bytes with a move's worth of room, usable only while the move is packing, 24 a move at most |
| `movePacked` | its own | the move's old runner: its own uploads, 12 at most |
| `moveChunks` | its own | the move's new runner: the chunks' URLs |
| `moveClaim` | its own | the move's new runner: the switch |
| `moveDone` | its own | the move's new runner |
| `moveFailed` | its own | either of the move's runners, before the switch |
| `moveDropChunks` | owner only | the main Mac's own chunks for a move that ended before it was packed: deletes those no going move names and nothing else uses |
| `runnerServices` | owner only | the virtual runners (`convex/boxes.ts`, Virtual runners), each with how many boxes are up or starting and asleep |
| `setRunnerService` | owner only | makes a virtual runner, or changes one's name, image, box size, region and limits; its provider is its own for life |
| `startThread` | owner only | a thread on a virtual runner: its runner, box and `create` command in one step, refused past `maxBoxes` (Virtual runners) |
| `wakePastHours` | owner only | wakes a thread's box that's waiting for tomorrow's hours, and lets it run the rest of today (Virtual runners) |
| `setCloudToken` | owner only | a Claude login's cloud token for boxes, sealed under `BOX_SEAL_KEY` (`convex/boxes.ts`, Box keys) |
| `cloudTokens` | owner only | which logins have a cloud token, when each was made and set, and whether it's `valid` or `dead` (API 94); never the token |
| `tokenRefused` | its own | a box's key only: its login's cloud token was refused by a turn (API 94, Box mode) |
| `boxCloudToken` | its own | a box's key only: its login's cloud token while it's valid, for a box waiting after a refusal (API 94, Box mode) |
| `mintBootToken` | owner only | a boot token for a thread's booting box: returned once, only its hash kept, 10 minutes |
| `archiveBox` | owner only | the thread's box goes to `destroying`, and its key stops working |
| `boxSaved` | its own | a box's key only: its thread's save, a file its runner uploaded and nothing else uses; replaces the last save |

`boxes:exchange` takes no key: a box's boot token, once (Box keys).
`boxes:startThread`, `setRunnerService` and `runnerServices` are in
Virtual runners.

`sync:claimUpload` and `sync:finishUpload` are internal, for
`/runner/upload` (`phone:claimPhoneUpload`/`finishPhoneUpload` and
`relay:claimRelayUpload`/`finishRelayUpload` the same for the other two
routes), and `share:shareImageFile` for `/share/image/`; `moves:rehomeRows` (a moved thread's rows to its new
runner) and `moves:expireMoves` (the cron) are internal too.

### Virtual runners

A virtual runner (docs/virtual-runners.md) is a `runnerServices` row:
a provider (`fly`, `convex/boxProviders/`), an image, a box size, a
region and limits. Each thread on it has a **box** of its own, run by
the service's Convex actions (`convex/boxService.ts`); nothing on a Mac
has to be on for it.

- **Making one.** `boxes:setRunnerService({ key, serviceId?, name,
  provider, image?, box: { cpus, memoryMb }, region?, limits? })` makes
  one, or changes one (its provider can't change), and returns its id;
  an image left out is as it was, or else `defaultBoxImage`
  (`registry.fly.io/<FLY_APP>:latest`, the box image below, private to
  the boxes' Fly app; with no `FLY_APP`, an image must be given), and limits left out are `BOX_LIMITS` (`maxBoxes` 5, `idleSleepMinutes` 10,
  `maxAwakeHoursPerDay` 8, `deleteAfterDays` 14) or as they were. A Fly
  box is 2048 MB at most, the most Fly can pause, and every box 1024 MB at
  least (`MIN_BOX_MB`), so a box can restore any save another took.
  `boxes:runnerServices({ key })` lists them, with `running` (boxes
  creating, starting, awake, saving or waking) and `asleep`. Owner key
  only.
- **Starting a thread on one.** `boxes:startThread({ key, serviceId,
  threadId, repo: { origin, subfolder, baseBranch }, login, text, model?,
  effort?, permissionMode?, plan? })` (an action, owner key) makes, in one
  mutation, the thread's runner (a `runners` row marked `box: { serviceId
  }`, with a runner id of its own for life, 12 hex characters, and
  `lastSeenAt` 0 until its box heartbeats), its `boxes` row and its
  `create` command for that runner, naming the thread, with what
  `queueCommand`'s `create` takes and `from: "mac"`; then the service
  makes its box. It answers `{ runnerId, commandId }`. Past the virtual
  runner's `maxBoxes` it's refused at once (`kind: "limit"`, saying how
  many are up), and nothing is written. From API 94 it also takes `cwd`
  and `accountId` (the folder and login on the Mac it was started from,
  for show only) and writes the thread's sidebar row (`threadIndex`,
  under the box's runner id: its first line, scrubbed of secrets as a
  runner's writes are, as the title and preview,
  `status: "starting"`), so the thread is listed everywhere at once and
  stays listed while it waits, before its box has written anything.
- **Waiting for a cloud token** (API 94). A thread whose login has no
  cloud token, or only a refused one (`cloudToken`'s `dead`, below), starts
  in the box state `needsToken`: nothing is asked of the provider, its
  `create` waits in the queue, and it counts toward nothing. Setting a
  valid token for that login (`setCloudToken`) releases the boxes waiting
  on it (`TOKEN_SET`) into their virtual runner's queue for room
  (`waitingForRoom`: no box, nothing billed, shown `waiting`), which starts
  them by when each thread started, oldest first, whatever released them,
  so a token never passes a thread already waiting: at once while there's
  room under `maxBoxes`, else as room frees (a box sleeps, fails or is
  archived, or at the idle check: `wakeWaiting`, `ROOM`). One whose login's
  token was refused while it waited goes back to `needsToken` when its turn
  comes, using none of the room. Archiving one that hasn't started
  (`needsToken` or `waitingForRoom`) ends it (`expired`: it never ran, so
  nothing's kept): the archive command is done at once by the backend
  (`boxes:archiveUnstarted`), the thread's sidebar row gets `archivedAt`,
  and its other waiting commands (its `create`) fail, saying it can't come
  back. Deleting another runner's thread from the Mac isn't a command
  (`threads.delete` on one is refused), so there's no delete to handle.
- **Cloud tokens' lifecycle** (API 94). A `cloudTokens` row is a state
  machine (`convex/cloudTokenMachine.ts`, `tokenState`): `valid` once set,
  `dead` once a box's turn on it was refused (a 401), `valid` again when a
  new one is set. No row is a login with none. `setCloudToken` sends `SET`
  (and releases the boxes waiting on the login); a box's
  `boxes:tokenRefused({ key, setAt })` sends `REFUSED`, which only kills
  the token it was given (`setAt` the row's own), so a token set since is
  never marked dead by an older one's refusal. `boxes:cloudTokens` adds
  each one's `state`.
- **Cloud tokens on the Mac.** The app asks its own runner (owner key):
  `cloudTokens.make { login }` runs `claude setup-token` for this Mac's
  login with that email, in a pseudo-terminal with no window, as that
  login (`CLAUDE_CONFIG_DIR` for any but claude-main). It opens claude.ai
  in the browser; once Mike approves, the CLI gets its code on a localhost
  callback and prints the token, which the runner takes from its output
  (escapes and whitespace stripped, as it wraps) and sends to
  `setCloudToken` with `madeAt` now. It answers `{}` once the token is
  set, or an error, and gives up after 10 minutes (the CLI is stopped).
  `cloudTokens.set { login, token }` sets one Mike pasted, and
  `cloudTokens.useMac { login }` sets the login's year-long token on this
  Mac (Accounts, "Year-long tokens") with its `madeAt`, when Mike picks
  it on the card: the one place that token leaves the login's CLI. A
  token is never logged, written to disk, put in an event or sent
  anywhere but `setCloudToken`; the runner's scrubber knows it from the
  moment it's read. `cloudTokens.list {}` answers `{ tokens: { login,
  madeAt, setAt, state }[] }`. Each needs the `virtualRunners`
  experiment and a backend of 94; otherwise `-32602`.
- **Starting from the Mac.** `threads.create` with `serviceId` (a virtual
  runner's id from `RemoteThreads.services`) starts the thread on it:
  the runner reads the repo from `cwd` on this Mac (`origin` without
  credentials, which it must have, and which a box must be able to clone:
  a box clones over https with no ssh key, so an https address, or GitHub's
  ssh forms sent as their https address; a folder, `file://`, http, git://
  or another host's ssh is refused, `-32602`, before anything is started,
  and the app keeps the draft; the subfolder from the repo's top; the
  base branch the current branch's upstream on `origin`, else `origin`'s
  default branch, else `main`), takes the login's email from `accountId`
  (a Claude login on this Mac; a pool's pick when only `poolId` is
  given), makes the thread's id and calls `boxes:startThread`. It answers
  as a create on another runner does (`thread.runnerId` the box's runner,
  `status: "starting"`). Pictures aren't taken yet (`-32602`, saying so).
  The thread then waits on its box, and on a cloud token if its login has
  none, which the app shows from `RemoteRunner.box`. Commands for it
  (`queueCommand`) reach its box's runner before the box has written the
  thread's row, by its `boxes` row; an archive of one waiting for a token
  ends it. Neither this nor `cloudTokens.*` is taken from a thread's own
  key, whatever its access (rpc-gate.ts): they're the user's, from the app.
- **The box.** The provider starts it from the image with only
  `THREADBEAR_SYNC_URL` (the deployment's address),
  `THREADBEAR_BOX_BOOT` (its boot token, Box keys) and, for a provider that
  declares one, `THREADBEAR_MACHINE_ID_ENV` (the name of the variable that
  holds the machine's own id, `BoxProvider.machineIdEnv`) in its environment,
  tagged `tb_box` (its `boxes` row), `tb_attempt` and `tb_service`. Each
  create is one attempt, made once however often it's tried. Its state
  is its machine's (docs/machines.md, `box`).
- **Sleeping and saving.** A box whose thread has been idle
  `idleSleepMinutes` with no command waiting for it, or that has been up
  `maxAwakeHoursPerDay` today whatever's waiting, is sent a `save` command
  for its thread (never by a client); a thread that's moving is neither.
  Its runner saves the thread and calls `boxSaved`;
  the box is then paused if it can be (Fly up to 2 GB, by the size it was
  made at, not the virtual runner's size now), else deleted. One past its
  day's hours that hasn't saved in 10 minutes sleeps anyway, paused with
  its memory; a message meanwhile doesn't stop that (it waits, as for an
  asleep box past its hours). A box is never deleted with work newer than
  its save in it, unless its days run out or the thread is deleted: one
  that can't pause (or whose pause is refused) with unsaved work is kept
  running, its time counting toward its day's hours and its runner toward
  `maxBoxes`, and asked to save
  again on a backoff (10 minutes, doubling, 6 hours at most) until it
  does. Waking it takes it up as it is.
- **Waking.** Any command queued for a box's runner (`queueCommand`, or
  any of the phone's), or a move to or from it (`startMove`), while its
  box is asleep, saving or failed wakes it: the same box resumed if it
  was paused, else a new box that restores the last save. Two quick
  messages make one wake. The command waits in the queue meanwhile. A
  wake past its day's hours waits for the next UTC day, and one that
  would take its virtual runner past `maxBoxes` waits for room
  (`RemoteRunner.box.waiting` for either; they're kept apart, so one
  waiting for room is never stuck behind those waiting for tomorrow): the
  oldest waiting for room wakes when a box sleeps, fails or is archived,
  or at an idle check.
  `boxes:wakePastHours({ key, threadId })` (owner) wakes one past its
  hours now, for the rest of the day. A thread that's moving wakes past
  its hours, and each step of a move wakes a sleeping box on either side;
  a move with no step for an hour no longer counts as moving.
  A box that goes asleep, gone or shelved with a waking command already
  waiting (one sent while it was being deleted) wakes then.
- **Archived threads.** Archiving a box that's up, or a kept box that's
  waking, asks it to save first (`archiving`, with a `save` command, 10
  minutes), so unarchiving comes back to where it was; the box is then
  deleted and the thread is `gone`, its save kept for `deleteAfterDays`.
  If the save doesn't come (or the box stops heartbeating), the box is
  kept (`shelved`: paused, or kept running if it can't pause) until then. One
  that slept unsaved at its day's hours is shelved the same way.
  Unarchiving it (an `update` with `unarchive`), a message, a reply to a
  card or a move brings it back: a shelved box resumed, else a new box
  from the save; marking it seen or renaming it doesn't. Once its days
  are up (or if it never saved), it's `expired`: everything waiting for
  its runner, and anything sent after, fails at once with a note that the
  thread can't come back.
- **Given up only on the provider's word.** A box is treated as lost
  (its key revoked, a new box made from the save) only when the provider
  says it no longer has it, or that it has lost its disk (a stopped Fly
  Machine). Not for errors, timeouts or missed heartbeats: a box that
  stops heartbeating is marked unreachable (`RemoteRunner.box.unreachable`)
  and keeps its key and its awake time while the provider is asked
  (`checkBox`: a paused one is resumed); a resume that fails is tried
  again a minute later, and the boot timer doesn't give up a kept box. A
  box that may hold work newer than the save (one that has run since)
  isn't deleted, by the reaper or an archive, until a save covers it, the
  provider says it's gone, or its thread's days run out.
- **One provider call at a time.** Each of the service's actions holds
  the box row's `op` lease (3 minutes) while it calls the provider for
  that box, so a sleep's suspend and a wake's start never overlap; another
  waits 5 seconds and tries again. Every provider call checks and renews
  the lease before and after it and is given up after 40 seconds, and
  every report it makes is refused once it has lost the lease, so a run
  that lost it does nothing more. After its calls it reads the row and
  the provider again, putting the machine right (a box woken while it
  paused is resumed), until they match or the lease goes.
- **Reachable.** A box's runner counts as online wherever that's checked
  (`startMove`, and a runner's `RemoteRunner.online`, Other runners'
  threads) in every state but `destroying` and `expired`, as a message
  starts or wakes it; `otherRunnersList` gives its `box: { state }`. A box
  takes only its own thread: `queueCommand` and `phone:create` refuse a
  `create` for its runner (`kind: "badArgs"`), the phone never picks one
  for a new thread, and `startMove` moves only its own thread to it.
- **Archiving.** A thread with a box that goes to the den or is
  removed has its box deleted a minute later (unless it's back out of the
  den), every box the provider has for it, older attempts' too.
  `archiveBox` does it at once.
- **The billing guard** (invariant M, docs/virtual-runners.md "The two
  invariants"): every 5 minutes the reaper pauses any machine the provider
  shows running that isn't entitled to run (not the current attempt, not
  in a running state, silent 15 minutes, waking past 15 minutes, or past
  its day's hours), counts and charges any machine it sees running while
  its row isn't up, and the thread of a paused box sleeps as it was.
  Retention ends an asleep thread's box too, `deleteAfterDays` after it
  slept: the thread is `retiring` (a message waits) until the provider
  confirms its boxes gone, then comes back from its last save.
- **The crons** (`convex/crons.ts`): sleep idle boxes every 2 minutes;
  every 5, guard and reap what the provider has that nobody wants (no row, an older
  attempt than the row's, an archived, expired or failed thread's), take
  in a box whose create never reported, sleep an asleep box still running,
  lose one that stopped (under its op lease, asking the provider again),
  and delete again one stuck being deleted; every 6 hours, delete archived
  threads' saves past `deleteAfterDays`. Each goes through its rows or
  the provider's boxes a page at a time, carrying on in a run of its own
  from where it stopped. A reaper step is checked again against its row
  as it is when it runs, and dropped if the row has moved on.
- **Internal.** `boxService:createBox`, `wakeBox`, `sleepBox`,
  `destroyBox` (the actions; each reads the row again and acts on its
  newest attempt only), `claimOp`, `holdOp`, `releaseOp`, `claimAttempt`,
  `boxFor`, `sleepIdleBoxes`, `reapBoxes`, `reapService`, `reapPlan`,
  `reapStep`, `observe`, `driftPage`, `driftLost`, `servicesToReap`,
  `serviceProvider`, `retryDestroying`, `reapOne`, `driftOne`, `deleteFailed`, `deleteDone`, `backedOff`, `queueReaps`, `reapDone`, `pruneSaves`, `retireBox`,
  `retireFence`, `retryRetiring`, `deleteFence`, `mayRunNow`, `checkBox`, `retryKeptSaves`,
  `markKept`, `suspendFailed`; `boxes:beginThread`, `wakeFor`, `wakeWaiting`,
  `wakeAllWaiting`, `failExpired`, `archiveIfStill`. `report` takes the
  reporting run's `op`.
- **Its first command.** The `create` that `startThread` queues names its
  thread, which has no row until the box's runner writes it: the box's
  key, and only for its own thread's `create`, takes it all the same.

### Box keys

A box on a virtual runner (docs/virtual-runners.md, `convex/boxes.ts`) runs
one thread as an ordinary runner, on a **box key** (`tbb_` and 64 hex
characters): a third kind of key, beside the owner key and runner keys,
for one `runnerId` *and* one thread. It isn't a `runnerKeys` row and
doesn't count toward their three: the thread's `boxes` row keeps its
SHA-256 (`boxKeyHash`).

- **Getting one.** The provider starts the box with a boot token (`tbt_`
  and 64 hex characters) in its environment and nothing else reusable.
  `boxes:exchange({ bootToken, machineId?, boxKeyHash? })` trades it, once and within
  10 minutes of its minting, for `{ boxKey, runnerId, threadId, claudeToken, threadKey,
  repo, save, login }`: the box key, the login's cloud token, the thread's key
  for sealing its saves (base64, 32 bytes), the repo the owner fixed
  (`origin` without credentials, `subfolder`, `baseBranch`), the last
  save's URL, or null, and the login the box runs on (as its cloud token
  is kept, an email), which a token login can't read from `.claude.json`.
  With `boxKeyHash` (the SHA-256, in hex, of a box key the box made itself,
  as the runner's box mode does) that hash is the box's key and no `boxKey`
  comes back, so the key never crosses the network. The exchange then
  records the token's hash and when it would have expired
  (`boxes.exchanged`), and the same `bootToken`, `machineId` and
  `boxKeyHash` asked again, while that key is still the thread's (not
  replaced, revoked or dead) and within the token's 10 minutes, get the
  same answer and change nothing: a box whose answer was lost tries again.
  Anything else with a spent token (another machine, another hash, no
  machine or no hash) is refused (`auth`). It unseals first, from a read that uses nothing
  up, so a deployment that can't unseal (`kind: "config"`) leaves the
  boot token and the box as they were. Then, in one mutation that checks
  the token again, it's used up, the box's machine goes to `awake`
  (`READY`), and the new key's hash replaces the last box's, so the last
  box's key is refused from that moment. A login with no cloud token
  refuses with `kind: "noCloudToken"` and leaves the boot token as it was.
  `machineId` is the provider's id for the machine the box runs on, which
  each provider says how a box learns (`BoxProvider.machineIdEnv`: Fly's
  `FLY_MACHINE_ID`); letters, digits, `_` and `-`, at most 64. The
  exchange records it as the key holder's machine (`boxes.keyMachineId`),
  so where a provider made two machines for one attempt, only that one is
  the row's: the reaper takes it in and deletes the other, and a
  `CREATED`, `LOST` or `PAUSED` naming the other changes nothing. The box
  runner sends it from slice 3; an exchange without it is taken, its
  machine unknown, and then no machine of that attempt is reported lost,
  taken in or deleted for the key while another of it is listed. A box's
  heartbeat may send it too (`runner.machineId`, kept on the box row,
  never the runner's): it names the key holder's machine if nothing has
  yet, and changes nothing once one is known. Before a wake, a lease
  check or the reconciler decides anything, the service makes sure of the
  key holder's machine: one the row never took in is taken in, or, once
  the provider confirms it gone (asked by its id), reported lost, which
  ends its key and its attempt's protection together. Not known: the row's
  machine gone with one of its attempt left, that one is taken in as a
  guess (it deletes nothing and refuses no report, and a box's own word
  replaces it); several left, each is tried in turn. A machine resumed
  while it's unsure is a trial: the thread stays `waking` (no `RESUMED`)
  until a key heartbeat 30 seconds or more after that resume names it,
  and one that stops, or sends none within 3 minutes, is paused and the
  next tried. A failed trial, or a wake that gives up with it still unsure,
  is shown on the thread (`RemoteRunner.box.unsure`). A create's late
  `FAILED` for an attempt that has traded its token (or may hold work)
  changes nothing, nor does a late `CREATED` naming another machine for an
  attempt the row already names one for, unless it names the key holder's
  machine, which the row then takes as its own. A refused `CREATED` deletes
  its machine only if the reaper's plan and fence would delete it then.
  A machine a delete fence decides to delete is condemned in that same step
  (a `boxCondemned` row, with when, no cap) until its delete succeeds or a
  listing asked for after that no longer has it: an exchange naming
  it is refused, as is one naming no machine while any of its attempt is
  condemned (the boot token stays for the kept machine), and a heartbeat
  naming it never makes it the key holder's.
  A newer boot token for the thread replaces an older one. Each is for one
  attempt at a box (`mintBootToken` returns its `attempt`, numbered from
  1), which the service's `CREATED` and `LOST` name: a loss ends the key,
  unused boot token and provider id of that attempt and older ones, and
  leaves a newer attempt's alone (a `LOST` naming none ends them all). An
  event naming an older attempt than the newest the thread has changes
  neither its state nor its provider box: a late `CREATED` is refused
  (`boxMachine.ts` `stale`, one rule for every event). `CREATED`, `IDLE`,
  `RESUMED` and `LOST` each name their attempt. The newest attempt's
  `CREATED` records its provider id in any state, and only starts a box
  that hasn't traded its token yet; `RESUMED` is only the key holder's,
  while no newer attempt has been minted. Box keys and
  boot tokens (`tbb_`, `tbt_`) are redacted from transcripts like runner
  keys, and so is a value under a name like `threadKey`, `boxKey` or
  `sealed`; a message's `turn` (or a picture's name, a claim's holder, a
  move's digest) with a credential's prefix is stored as `[REDACTED]`. A
  message's `turn` must be a turn id's first characters (1 to 8 letters,
  digits, `-` or `_`, from any key) and a runner or box key's `at` an ISO
  time, as `share:view` hands both out unscrubbed; anything else is dropped
  (`turn`) or made now (`at`). A box can't put a share link another thread
  had under its runner id on its own thread.
- **What it reaches.** Only what running its one thread needs (the list
  below, `BOX_CALLS` in `convex/runnerAccess.ts`), each for its own
  runner as a runner key's is, and each row checked against its thread
  too (`ownThreadOnly`): a thread row only under its own thread id, never a
  new thread. Every list and write by runner id (`threadsOf`,
  `sharedThreads`, `messageHeads`, `setThreadIndex`'s `removed` and `keep`,
  its requests, making room under its caps, removing its thread) leaves
  out any other thread the owner key put under its runner id. Messages, tool output and pictures of that thread; its
  runner's commands for that thread or for no thread (another thread's are
  hidden from `pendingCommands` and refused); its thread's moves only.
  Everything else is refused as `forbidden`: everything owner-only,
  schedules, Pocket, projects, logins and usage readings (the service sets
  a box's login), pools, shared memory, presence, `prune` and machine
  figures. A new thread from a box goes through `fileRequest`, which asks
  Mike with a card, as from any runner key. An upload URL it asks for
  dies when its key is replaced.
- **When it stops working.** The box's state machine (`convex/boxMachine.ts`)
  clears the hash when the box is lost (no heartbeat for 5 minutes, or the
  provider says so, in any state, waking included), when the provider
  makes a new box for the thread, and when it fails, is archived or
  deleted; a key whose row is
  `destroying`, `gone` or `failed` is refused whatever the row holds. A
  box that sleeps on a paused machine keeps its key, so it can resume.
- **Heartbeats.** A box's `heartbeat` marks its `runners` row `box: {
  serviceId }`, renews the box's lease (`boxes.lastHeartbeatAt`) and
  drops any `rpcUrl`: no Mac app dials a box. Its answer carries `box: {
  state }`, the box's state as the heartbeat found it (a box stopped by its
  save runs again on `awake`, Box mode).
- **The Machines page** (`convex/viewer.ts`) leaves out a box's
  `bootTokenHash`, `boxKeyHash` and `sealedThreadKey`, and any `sealed`.
- **Internal.** `boxes:authorize` (an action's gate), `storeCloudToken`,
  `newBox` and `insertBox` (a thread's box row), `storeBootToken`,
  `peekBoot` (the exchange's read), `claimBoot` (its one step) and `report` (what the service saw
  of the provider, as the machine's `server` events; `FAILED` names its
  attempt too, and one for an older attempt changes nothing).

A box key may call:

<!-- box-calls -->
`heartbeat`, `bye`, `upsertThreads`, `removeThreads`, `threadsOf`,
`sharedThreads`, `appendMessages`, `messageHeads`, `appendBodies`,
`replyImages`, `addReplyImage`, `shareImages`, `addShareImage`,
`dropShareImages`, `addHeldPicture`, `iconUploadUrl`, `setThreadIndex`,
`pendingCommands`, `takeCommand`, `finishCommand`, `fileRequest`,
`runnerRequest`, `closeRequest`, `moves`, `moveInfo`, `moveReady`,
`moveFrozen`, `moveChunkUrl`, `movePacked`, `moveChunks`, `moveClaim`,
`moveDone`, `moveFailed`, `boxSaved`, `tokenRefused`, `boxCloudToken`
<!-- /box-calls -->

### Box mode

The runner in a box (`runner/src/box-mode.ts`, `box-save.ts`): an ordinary
runner for one thread, started by the image with `THREADBEAR_BOX_BOOT` set.
The box image (`runner/box/Dockerfile`) is Node 24 on Debian with git,
Claude Code at a pinned version (`~/.local/bin/claude`) and the runner from
the commit it was built from. Its entrypoint (`runner/box/entrypoint.sh`)
runs the runner as root, in box mode, with `IS_SANDBOX=1`,
`DISABLE_AUTOUPDATER=1`, `THREADBEAR_BOX_WORK=/work` and the runner's log on
stderr as well (`THREADBEAR_LOG_STDERR=1`); with no `THREADBEAR_BOX_BOOT`, or
no `THREADBEAR_SYNC_URL`, it exits 64 at once, saying why, rather than start
an ordinary runner. Nothing restarts the runner in the box: when it exits,
the machine stops.

- **Starting.** Before anything else it reads the boot token and takes it
  out of its own environment, so nothing it starts (Claude Code, its
  shells, a worktree's setup) inherits it. It makes its own box key and
  sends only its hash (`boxKeyHash`). Then `boxes:exchange` at
  `THREADBEAR_SYNC_URL`, with `machineId` from the variable
  `THREADBEAR_MACHINE_ID_ENV` names (`FLY_MACHINE_ID` when it names none;
  left out if it isn't an id the backend takes). A network failure, or
  `config`, `noCloudToken` or `conflict` (each leaves the token as it was),
  is tried again, 2 s doubling to 15 s, for up to the token's 10 minutes,
  with the same key hash (so an answer lost after the backend took the
  token comes back as a replay);
  `auth` (used, expired, unknown) stops the box at once, as does an answer
  it can't use. What it got is kept in the data dir's secrets, 0600:
  `box.json` (the box key, runner id, thread id, thread key, repo, login,
  machine id, the save's URL and the boot token's SHA-256, never the token)
  and `convex-key` (the box key, the sync key as any runner's is); the
  login's token goes to claude-main's `threadbear-token.json` (0600), which
  the runner already passes to that login's CLI as a year-long token. A
  runner that starts again on the same machine under the same boot token
  uses `box.json` rather than exchange again.
- **The thread's folder.** The repo is cloned (`origin`, https or ssh
  only) into `THREADBEAR_BOX_WORK` (default `~/work`) under its own name,
  on `baseBranch`. With no save, that's all: the thread's `create` command
  makes the thread under the id the backend named, in `subfolder`, on
  claude-main, and its first turn makes a worktree as a new thread in that
  repo would, its patch trusted as the runner's own checkout is. With a
  save, it's restored on top of the clone (below), and the thread's next
  turn resumes the same Claude session. Done once per box (`box.json`'s
  `prepared`), only by the start that traded the token and only into an
  empty place; nothing is ever deleted to make room. A box whose folder
  has gone, or whose first start died before its folder was made, stops
  and says so rather than clone or restore over what's there (the
  exchange's save may be older than its work). It doesn't exit, either:
  on Fly an exited machine's disk is reset. It stays up **degraded**,
  heartbeating on its key, running nothing (no turn, no `create`, no
  `save`), with a note on its thread saying what's wrong and what of the
  thread it found, so the billing guard pauses it with its disk and a
  person can see to it. The same goes for any failure at the start of a
  box that has run. Only a fresh box with nothing to lose exits. Only the box's own thread
  is loaded from the data dir: any other record there is left alone and
  logged, and none is taken in by a handover or a move.
- **What box mode turns off** (decision 1): self-update and following
  main, CLI updates, keep-awake, `followOrigin`, the reinstaller and
  upstream releases, Sentry, the Mac screen watch, schedules, the
  librarian, spare-week threads and the borrow sweep; the sync sends no
  presence, logins, projects or their pictures, schedules, pools, shared
  memory or machine figures, and never calls `prune` (its key can't do
  any of them; a fresh box's first full write goes without it). It keeps
  no schedules: `schedule_message`, `tb schedule` and the backend's
  `schedule` command are refused with a note that the Mac schedules it
  (a schedule there sends to the thread and wakes it), and nothing in the
  box arms a schedule's timer, runs its check or reads `schedules.json`.
  Its key isn't the owner's (`ownerKey()` is false for `tbb_`, as for
  `tbr_`), so `create_thread` naming another runner files a request the
  main Mac asks the user about. A repo's patch code never runs in the
  box's runner process: each patch file is imported in a short-lived child
  process (`runner/src/patch-child.ts`) that sends back what's static in it
  as one line of JSON on a channel of its own (fd 3; what the patch prints
  on stdout or stderr is thrown away) and exits. The loader runs in a
  process group of its own: the read ends on that line, the loader's exit
  or 30 seconds, never on its pipes closing, and then the whole group is
  killed, so nothing the patch starts holds the read up. A process the patch
  starts in a group of its own (detached, setsid) can outlive the read, but it
  stays in the box, and a stopping save's sweep kills it. Its functions
  aren't run at all: an action or panel with a `when`, `badge`, `label` or
  `summary`, and a list panel (`items`), aren't shown on a box's thread;
  its static actions, panels, hooks (commands, gated like any process) and
  `worktree` setup are. It runs one thread: any other `create`, from
  anywhere, is refused (`create_thread` asks the main Mac, as from any
  runner key). Claude Code runs as root there, so `IS_SANDBOX=1` is set
  for everything the runner starts. The app port listens on 127.0.0.1
  only, as every runner's does; nothing dials a box.
- **Heartbeats** carry `runner.machineId`, the same id as the exchange.
- **A refused token** (API 94). The exchange also gives `tokenSetAt`, when
  the login's token was set, kept in `box.json`. `claude auth status`
  calls any token signed in, so a dead one only shows when a turn is
  refused (errorKind `auth`). In box mode that turn sends
  `boxes:tokenRefused({ key, setAt })`, says so once in the thread
  (`system.note`), and the thread waits (`waitingForToken` on its record,
  kept across restarts, with `refusedSetAt`, the version refused, and
  `reported` once the backend has heard; no pool move, as a box has one
  login). A refusal not yet heard is sent again on the next start or
  poll, always with `refusedSetAt`, never a version installed since. While
  it waits the runner asks `boxes:boxCloudToken({ key })` (an action, box key
  only: the login's token and `setAt` while it's `valid`, else null) every
  30 seconds. Any token newer than the refused one lifts the hold: one the
  box already has (a box restored from a save whose exchange installed a
  newer token goes at once, telling nobody), or one set later, which is written over
  claude-main's `threadbear-token.json` (0600) and into `box.json`, the
  thread's CLI is closed so the next turn starts on it, and the thread
  carries on by itself with the runner's carry-on message, as after a
  sign-in. A message from Mike meanwhile waits behind it.
- **Superseded.** Any call refused with `kind: "auth"` (the box key
  unknown: a newer box for the thread has traded its boot token, or the
  box was lost, failed or archived) means this box no longer has the
  thread. It sends nothing more, stops its CLIs and exits with no `bye`,
  so the provider's machine stops for the service to clean up.
- **The `save` command** (only the backend sends it, for the box's own
  thread). Every save the backend asks for is a stopping one (to sleep, at
  its day's hours, or to be archived), and once it's acknowledged the box
  may be deleted, so the box stops first, categorically: turns are held, a
  running turn is interrupted (30 s to end) and the CLI closed, then every
  other process in the box is killed (all but the runner, its ancestors,
  PID 1 and the provider's own: `runner/src/box-procs.ts`, from `/proc`).
  The provider's are a baseline the first start after the exchange takes,
  before anything of the thread runs, kept in `box.json` (`baseline`: pid,
  start time, command) and used by every start after, so an agent's
  process that outlived a restart of the runner is never spared. A process
  is alive while any of its threads is (a zombie leader can have live
  ones), and its whole thread group is killed. The runner's own work waited
  for (a minute at most, or the command fails), and it looks again that
  nothing new started. A worktree cleanup or teardown an archive would
  start meanwhile is owed instead (`cleanupOwed`). And from the save's
  start, no process starts in the runner at all: in box mode,
  `node:child_process` is gated (`runner/src/spawn-gate.ts`: every function
  of it that starts a process, and `ChildProcess.prototype.spawn`, for the
  runner and its libraries alike), and only the save's own git and packing
  are let by. A patch's live functions aren't read while it's held, and a
  read already going is waited for. From the moment a save starts, the thread
  runs nothing until the backend says it may: a command other than `save`
  taken after the save's outcome is known, or a heartbeat sent after that
  whose answer finds the box `awake`. Nothing in the box lets it go: not a
  clock jump, a timeout or an error, nor a restart: the hold is written to
  `box.json` (`saveHold`) before the thread is touched, and a start that
  finds it holds the thread before loading it. While it's held, the box's
  heartbeats and its save's `finishCommand` send `held: true`, and
  don't mark the box as holding work (`runnerAuth`'s housekeeping; only a
  `save` command's finish counts), and a finish of any other command taken
  while the save goes waits until its outcome is known. A command's finish
  goes once at a time (a retry waits for one on its way), and the backend
  takes a finish that changes nothing (its command already ended) as
  housekeeping too. Then it's packed: the thread's folder in the data dir (its record and events,
  not `panels`), its Claude session's transcript and the folder beside
  it, and its git work as a move packs it (`move-git.ts packGit`: the
  commits origin doesn't have and one more of every uncommitted and
  untracked file, in a git bundle; ignored files stay behind, and so do
  files under a `node_modules` folder that the checkout's own index doesn't
  have, which a restore refuses: the worktree's setup makes them again; a
  change there to a tracked or staged file fails the command, saying so.
  Its index is built from HEAD, with no stat data to trust, and every file
  hashed afresh (`core.checkStat` default, `core.trustctime` on, whatever
  the repo says), plus the paths the checkout's own index has staged that
  HEAD hasn't (force-added, so an ignored one comes too): what's saved is
  the files as they really are), in a move's
  archive (`move-pack.ts`) with a `box.json` naming the thread. At most
  100,000 files and 128 MB unpacked, the limits a restore holds it to,
  checked from the sizes on disk before anything is read, and
  it's read back as a restore will read it before anything is uploaded:
  over a limit or unreadable, the command fails and the thread carries on. Sealed
  AES-256-GCM under the thread key: a 12-byte IV, the ciphertext, the
  16-byte tag, bound to `threadbear box save v1 <threadId>` as associated
  data. Uploaded to the URL `sync:iconUploadUrl` gives the box key, then
  `boxes:boxSaved({ key, storageId, bytes })`, but only once every change
  of the runner's has gone up (the mirror's flush waited for, then one run
  to the end with nothing left, the sidebar index's writer the same, and
  any command's finish still to send from before the save; if
  it can't, the command fails and the box
  stays held), so no write after the save marks the box as working; the command finishes
  with `{ bytes }` (and `leftOut`, up to 20 paths left out). A sealed save
  over 10 MB (one upload) fails the command saying so; saves in parts are
  a TODO. A `boxSaved` whose answer is lost (not a refusal) is sent again
  with the same file, which the backend takes as the same save, for up to
  10 minutes; past that its outcome is unknown, and the thread stays held
  until the backend asks for another save. Messages wait in the queue
  while it's held.
- **Restoring.** The save is downloaded (https, no redirects, 10 MB at
  most), gunzipped to 128 MB at most, opened (one that doesn't open with the thread's key, or isn't
  that thread's, stops the box), the thread's folder written into the data
  dir, its git work put back on the clone (`unpackGit`), in a worktree at
  `<clone>-threads/<the folder name it had>` on `thread/<id8>` if it had
  one, and its transcript put where Claude Code looks for the folder it
  now runs in. Once the runner is up, the worktree's setup runs again
  (installed packages weren't saved), and no turn starts in the thread
  (recovery, a carry-on or a message) until it's done; one that fails
  says so in the thread, and the turns go ahead. That it has run is kept
  apart (`box.json`'s `setUp`): a runner that stops before it has runs it
  again, holding the turns again, on its next start.

## Sharing

A thread can be shared by link on the website (docs/website.md, "Sharing"),
from the share button beside its ... menu, or from the website itself
(a `share` command; see Sync). The runner keeps it on the thread's
record and the mirror carries it to Convex, which serves the link;
nothing about it is decided in Convex.

```ts
type ThreadShare = {
  access: "off" | "link"
  slug: string          // the link is <website>/s/<slug>: 16 random bytes, base64url
  updatedAt: string
}
```

- `"link"`: anyone with the link reads the thread, live as it carries on.
  `"off"` keeps the slug, so sharing again brings the same link back (as
  a doc's sharing does); `newLink` is the way to stop an old link for good.
  (Sharing with specific people, by emailed code, was there on 28 Oct and
  went on 29 Oct; a record that still says `"people"` reads as `"off"`.)
- Readers see the title, the text of each message, one line per tool
  call and the thread's pictures. Never the folder, account, model, cost,
  approvals or a composer, and never tool output.
- Pictures go up only while a thread is shared: a message's attachments,
  what a tool handed back (a screenshot, an image it read or made) and
  pictures the agent wrote into its text as Markdown with a path on the
  Mac (`![alt](/path/to/file.png)`, a `file://` URL or a `~` path).
  When the thread is shared the runner looks through its whole history,
  then sends new ones as they come; each file goes once (`sync:shareImages`
  says what's up), at most 10 MB. Stopping sharing drops them all.
  Anyone but Mike gets them as `<site>/share/image/<slug>/<id>`, which
  answers only while the thread is shared under that link (checked at
  every request, `no-store`), so stopping sharing or Share again with a
  new link stops the old URLs at once, before the runner has dropped the
  files. Mike's own token gets the files' storage URLs. The storage URLs
  pages handed out before (until 15 Nov 2026) were ended once, by copying
  every shared picture to a new file and deleting the old one
  (`shareRekey:rekeyShareImages`, from the first heartbeat after the deploy
  once the 7 Nov limits migration is done; a run that stops goes on from
  where it got to). A reply, icon or held picture on the same file moves
  to the copy with it.
- As the page is public and a path is only what the agent wrote, a file
  goes up only if it's really a PNG, JPEG, GIF or WebP by its bytes (the
  type sent is the one its bytes say, not its name's), isn't itself a
  symlink, and is, by its real path, in the thread's media folder in the
  data dir (`threads/<id>/media`, where attachments and tool pictures are
  copied). Nowhere else: a Markdown path is only text the agent wrote,
  maybe at a repo's or a web page's say, so it can't publish a file from
  the thread's folder, however new (pictures made there since the thread
  started went, and that was still Markdown publishing a local file:
  Daybreak verify-fix, 5 Nov), or from the temp folders, which hold every
  app's screenshots. The file is read through one descriptor opened
  without following a link and checked to be the file at its real path.
  Anything else stays on the Mac with a line in the runner log and shows
  on the page as its alt text. An agent that wants a picture on a shared
  page copies it into the media folder, which every CLI the runner starts
  is told as `THREADBEAR_MEDIA_DIR` (`mkdir -p` it first; it may not be
  there yet), and writes that path in its Markdown.
- The thread's row on the mirror has `share: { access, slug }` (backend
  API 8). An older backend gets the row without it, and gets it once a
  heartbeat says it's new enough.

## Ordering and reconnects

- Persisted events for a thread are delivered in `seq` order with no gaps.
- After a reconnect, the app calls `threads.subscribe` with the last `seq` it
  has; the runner replays the gap, then streams. `inProgress` in
  `threads.events` lets the app show a partially streamed block it missed.
  Deltas sent between a `threads.events` load and the `threads.subscribe`
  never reach the client, so it takes each streaming item's text from the
  subscribe reply's `inProgress` and appends only deltas that arrive after.
- `thread.updated` is level-triggered: the latest summary wins.
- A client that stops reading may miss transient deltas (the persisted
  event replaces them). One that falls far behind is closed with code 4408
  and should reconnect and replay from its last `seq`.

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
`wait_for_app_restart` (see App restarts).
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
thread rather than as Mike's. The `then` a thread's agent gives
`move_thread` starts with `[Sent by the agent before moving to <folder>]`
instead, and the app draws it as a card from the thread's own agent. The
runner doesn't take either kind for Mike's: they leave reviews open and
don't stop a turn for a waiting login switch, and `read_thread` and the
handoff note label them as the agent's. `delete_thread` always asks for approval,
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
raise it back if it lands after the mode was lowered. Without a `permissionMode`, a thread such a
caller starts or schedules gets the caller's mode, not `full`. A folder on a card is where it
really leads, links followed, and that's the folder used; one that leads
elsewhere by the time Mike answers is refused (full access callers keep
the path as written). `join_project`'s card shows the project's whole
brief (title, folders, goals, state, notes, Notion board and its cards, links), and one
that changed while the card was up is refused; `update_project` asks for
the Notion board and links too. A project with a folder that's a link can't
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

The runner also puts its own `bin/` (the release's, or the checkout's for a
runner run from source) at the front of `PATH`, so a bare `tb` in a thread
is the `tb` that matches the runner.

## Older and newer clients

Either side may be upgraded first, so each tolerates the other:

- An app that doesn't know an ACP agent reads `provider: "opencode"` as a
  plain string and shows it under its fallback heading.
- An app older than `hello.providers` ignores it. A newer app talking to a
  runner older than it falls back to what it knows of Claude and Codex, and
  gives a provider it doesn't know no capabilities.
- An app older than Codex support reads `provider: "codex"` as a plain
  string, an unknown tool `kind` (`image`) as `other` and `ultra` as text;
  lists Codex models under its fallback heading; and may still send a
  Claude alias for a Codex thread, which the runner corrects (above).
- A newer app talking to an older runner gets `-32601` from `clis.*` and
  leaves the CLI part out, sees no `usage` on accounts and says the numbers
  need a newer runner, and sees no Codex accounts.
- An app older than Connectors ignores `connectors.updated`, and a
  `show_panel` for `connectors` waits for Mike's next message as an
  unknown panel does. A newer app talking to an older runner gets
  `-32601` from `connectors.status` and leaves the Connectors icon out.
- An app older than Showing panels ignores `panelRequest`, so a request
  waits until Mike's next message clears it, and `show_panel` says it's
  waiting. A newer app never sees one from an older runner.
- An app older than a pin's `highlight` request opens Highlights for it,
  and no longer opens the pin by itself (the runner stopped sending
  `show`). A newer app talking to an older runner never opens a shown pin
  by itself; it's in Highlights.
- An app older than pools sends `accountId` with every `threads.create`,
  so its threads are pinned as before, and it ignores `pools`, `poolId`,
  `waitingForRoom` and `pools.updated`. A newer app talking to a runner
  older than pools sees no `pools` in `hello` (and `-32601` from
  `pools.*`), and shows logins as before.
- An app older than Devices never asks for them. A newer app talking to a
  runner older than Devices gets `-32601` from `devices.*` and says the
  Phone & browser tab needs a newer runner.
