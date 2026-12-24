# Dev tools for working on Threadbear from inside Threadbear

Mike develops Threadbear from Threadbear threads, so the runner a thread
runs under is the thing being changed. Today that's fragile:

- The LaunchAgent runs `runner/src/main.ts` straight from the main
  checkout. Any merge to main changes the live runner the next time it
  restarts, and a runner that won't start takes every thread down,
  including the one that could fix it.
- Restarting the runner kills the turn that asked for it, and nothing
  carries on afterwards.
- An agent can't see the runner's state, read a thread as text, or
  reproduce a rendering bug from one of Mike's real threads without
  hand-made fixtures.

The built-in `threadbear` MCP server every session gets (create, update,
delete and move threads; `runner/src/threadbear-mcp.ts`) was built
separately and merged alongside this. Both are bound to the same thread
(see "Tools for agents" in `docs/protocol/tools.md`). A `restart_runner` MCP
tool would be a thin wrapper over `runner.restart` below; it isn't built,
since from a thread runner changes go out through the deploy script.

## Phase 1: runner side

### 1. Runner releases

The live runner runs from a snapshot, never from a checkout. Layout under
the data dir (`<home>`, normally `~/Library/Application Support/Threadbear`):

```
~/Applications/Threadbear Runner.app
                       the LaunchAgent's program: a small signed app that
                       runs `node launch.mjs` as its child, so macOS's
                       privacy prompts for the runner and its agents say
                       "Threadbear Runner", not "node", and the grants stay
                       with the app across Node updates and runner releases
                       (runner/launcher/; a sandbox's lives in its
                       <home>/runner/)
<home>/runner/
  launch.mjs           the runners' supervisor, started by the app:
                       small, no dependencies
  releases/<id>/       src/, bin/, package.json, package-lock.json,
                       node_modules/ (production only), release.json
  current -> releases/<id>
  state.json           { current, previous, lastGood, boots, rolledBack? }
```

- **Release id:** `<UTC yyyymmddThhmmssZ>-<short commit>`, plus `-dirty`
  when built from uncommitted files. `release.json` is
  `{ id, commit, dirty, builtAt, node }`.
- **state.json** (atomic writes: temp file then rename):
  `{ "current": id, "previous": id|null, "lastGood": id|null,
  "boots": [{ "release": id, "at": iso }], "rolledBack": { "from", "to",
  "at" }? }`. Keep the last 20 boots.
- **launch.mjs** records a boot. If `current` has booted 3 times in the
  last 2 minutes without being marked good (since built: 10 minutes, with
  clean stops not counted and a 90 s startup watchdog, so planned restarts
  never trip it and a hang does; see `runner/README.md`), and `lastGood`
  is a different
  release that still exists, it points `current` at `lastGood`, records
  `rolledBack`, and logs it. Then it starts `current/src/main.ts` as a
  child process (Node 24 runs TypeScript directly) with
  `THREADBEAR_SUPERVISED=1` and an IPC channel, and supervises it (below).
  Before 27 Oct it imported main.ts into its own process; a LaunchAgent
  installed before then still does, and can't hand over until Mike runs
  `install-runner.sh` once.
  A broken `runner.json` is never a reason to go back: the runner refuses
  to start on one (exit 78) and marks its own boot clean so it isn't
  counted, launch.mjs since 9 Nov holds the rollback while the file is
  broken, and `deploy-runner.sh` won't deploy or restore over one. A
  release from before then would read it as `{}` and write over it.
- **The supervisor** (launch.mjs since 27 Oct). A child counts as up when
  it sends `{ type: "listening" }` or prints `threadbear-runner listening
  on <port>` (older releases only print it), within 90 s or it's stopped
  and counts as a failed start. The newest child exiting 0 after it
  listened is a planned restart: it starts `current` again within a
  second. Any other exit is a failed start: with no other child running
  the supervisor exits 1 and launchd starts it again, as before; with one
  it tries again itself after 5 s. SIGTERM (launchctl, a reboot) goes to
  every child, which get 20 s before SIGKILL (the plist's ExitTimeOut is
  30). A child that loses its IPC channel stops.
- **Handovers** (docs/protocol/updates.md, "Handovers"). An idle restart with busy
  threads (a deploy, the runner following main) doesn't wait for them.
  The runner lets go of its idle threads and the port, writes
  `run/drain-<pid>.json`, and sends `{ type: "handover" }`; the
  supervisor starts `current` beside it and answers `{ type: "handover",
  ok, pid }`. The new runner connects to the old one and passes it
  requests about the threads it kept; each moves across when its turn
  ends, and the old runner exits when it has none left. Its exit isn't a
  restart. `tb status` shows it as "Old runner ..., finishing N threads".
  If the supervisor refuses, the runner restarts the old way.
- **main.ts** reports `RUNNER_VERSION` as `<package version>+<release id>`
  when a `release.json` sits next to its `src/`, else `+source`. Once it
  has been listening for 60 seconds it sets `lastGood` to its own release.
  If `state.rolledBack` is set and hasn't been reported, it sends a
  `runner.notice` warning at startup and to every client that says hello
  ("Release X kept crashing at startup, so the runner went back to Y."),
  then marks it reported.
- **`runner/scripts/deploy-runner.sh`**
  `[--skip-checks] [--allow-dirty] [--now [--force]] [--wait 30m]
  [--resume "text"] [--rollback] [--list] [--home DIR] [--label LABEL]
  [--dry-run]`:
  0. The Node: the one the installed runner starts releases with (the
     argument before `launch.mjs` in its LaunchAgent or unit). Started on
     another, it runs itself again on that one, so a release is built and
     tested on the Node it will run on; a LaunchAgent naming a Node that's
     gone, or a program that isn't one, is refused. install-runner.sh's
     own Node, which the plist may not name yet, is taken as it is
     (`THREADBEAR_DEPLOY_NODE_GIVEN`).
  1. Checks: typecheck and unit tests on that Node.
  2. Snapshot of the committed `runner/` at HEAD (refuse uncommitted
     changes under `runner/` unless `--allow-dirty`), then
     `npm ci --omit=dev` inside the release.
  3. Smoke test: start the release with a temp `THREADBEAR_HOME` and
     `THREADBEAR_PORT=0`, say hello over the WebSocket, check the version
     carries the new id, stop it.
  4. Activate: swap the `current` symlink atomically, record `previous`.
  5. Restart (section 2).
  6. Health: within 30 s of the restart, hello must report the new release
     id. If not, point `current` back at `previous`, restart, print the
     tail of the runner log and exit nonzero.
  7. Keep the newest 5 releases plus `lastGood`.
- **`install-runner.sh`** installs `launch.mjs`, builds the first release
  through `deploy-runner.sh`, and points the plist at
  `Threadbear Runner.app/Contents/MacOS/Threadbear Runner node
  <home>/runner/launch.mjs`. It builds the app (`launcher/build-launcher.sh`,
  one `swiftc`, signed like the Mac app) only when it's missing or
  `runner/launcher/` changed since, so a launcher change ships by running
  `install-runner.sh` again, which only Mike can do for the real runner;
  releases and Node updates never touch it. When it follows main, each
  check compares main's `launch.mjs` with the installed one, and main's
  `runner/launcher/` hash with the app's `build.json` (the app named by
  `THREADBEAR_RUNNER_APP` in the plist, else the process above
  launch.mjs), and a runner with neither still runs node as the program.
  Any of those sets `launcherChanged` and `launcherReason`, which
  `tb status` and the app's Updates panel show (`launchAgentBehind` in
  `src/update.ts`). The runner then runs `install-runner.sh --stage` by
  itself (`src/reinstall.ts`); the Updates panel's Update it
  (`runner.reinstall`) runs it again after a failure.
  `--stage` builds a new app beside the running one
  (`.Threadbear Runner.app.staged`, never over it: macOS refuses every
  privacy grant under a launcher whose bundle was replaced while it runs,
  which took Screen Recording from agents' shells on 15 Nov; launch.mjs
  moves it in when the job next starts, then exits so launchd starts the
  new one) and puts launch.mjs and the plist in
  place without stopping or loading anything, so it never waits for an
  idle moment; launchd picks them up the next time it starts the job (the
  Mac restarting, logging in again). The swap helper takes the stage into
  a fixed holding path and records its inode before atomically exchanging
  it with the installed bundle. The next job start retries an interrupted
  exchange or cleans up the displaced bundle if the exchange went through.
  A full install keeps a private copy of the helper to roll back even if
  the new launcher cannot start. For an earlier two-rename swap that left
  the installed path empty, rerunning the installer restores the signed
  `.<name>.old` bundle or a verified stage before validating the checkout.
  A full reinstall stops every runner at once, handovers and all, and on
  Mike's Mac there was never a moment with nothing busy (15 Nov).
  install-runner.sh refuses to run inside the
  runner's process tree, so the script runs as a launchd job of its own,
  `<label>.reinstall`, from a one-shot plist in `<home>/runner/reinstall/`
  (a transient `systemd-run --user` unit on Linux), from the checkout the
  release was built from. Its output goes to `<home>/runner/reinstall.log`
  and its exit code to `<home>/runner/reinstall/result`. A failed one
  isn't tried again by itself until main's launcher changes. Run by hand
  without `--stage`, `install-runner.sh` exits 75 when threads are busy
  (asked again right before it stops anything, as building can take
  minutes). `--uninstall` leaves the app
  where it is. `--from-source` keeps today's run-from-the-checkout mode for
  debugging. `--home`, `--label` and `--port` allow a sandbox install next
  to the real one (the plist then sets `THREADBEAR_HOME` and
  `THREADBEAR_PORT`).

### 2. Restarting without killing the turn

- **Protocol** (update `docs/protocol/updates.md` first):
  - `runner.restart { when?: "idle" | "now", resume?: { threadId, text },
    reason?: string }` returns `{ scheduled: boolean, waitingFor: string[] }`
    (`waitingFor`: the ids of threads keeping it from restarting).
  - `runner.status {}` returns `{ version, release?, pid, startedAt, home,
    liveClis, running: string[], pendingRestart?: { when, reason?,
    resumeThreadId?, requestedAt } }`.
  - `user.message` gains an optional `origin: "runner"` for messages the
    runner sends by itself. Old apps ignore it.
- **Idle** means no thread is running, starting, or waiting on an approval
  or a question. A pending restart is saved in `<home>/restart.json` so a
  crash doesn't lose it, and clients get a `runner.notice` ("The runner
  will restart when 2 threads finish."). A new `threads.send` while a
  restart is pending still works; the restart waits for that turn too.
- **When idle**, the runner shuts down the same way it does on SIGTERM and
  exits 0; launchd's KeepAlive starts it again. `when: "now"` does it
  straight away (threads mid-turn become `stopped`, as today).
- **On the next start**, if `restart.json` has a resume less than 15
  minutes old: append a `system.note` "Runner restarted: <old version> to
  <new version>" to that thread, then send the resume text as a new turn
  with `origin: "runner"`. At most 3 automatic resumes per thread per
  hour; past that, only the note. Delete `restart.json` once handled.
- **Environment:** every CLI the runner starts gets `THREADBEAR_THREAD_ID`,
  `THREADBEAR_HOME`, `THREADBEAR_RUNNER_VERSION` and `THREADBEAR_MEDIA_DIR`.
- **deploy-runner.sh's restart step:** by default it calls
  `runner.restart { when: "idle", resume }`. Inside a thread
  (`THREADBEAR_THREAD_ID` set) the resume defaults to "The runner restarted
  on release <id>. Check that your change works, then carry on." `--now`
  kickstarts the LaunchAgent, and is refused inside a thread unless
  `--force`. If the live runner is older and doesn't know `runner.restart`
  (method not found), poll until idle (`--wait`, default 30m) and then
  kickstart; inside a thread, print the command for Mike instead.

### 3. `tb` additions

- `tb status [--json]`: `runner.status`, readable.
- `tb self [--json]`: the calling thread, from `THREADBEAR_THREAD_ID`.
- `tb restart [--now] [--resume "text"] [--reason "text"]`.
- `tb show <id> [--last N] [--tools]`: the thread as plain text: user and
  assistant messages, one line per tool call (with `--tools`, results
  too), approvals, notes, turn footers. A call's diff, approval and result
  go under it, so parallel calls' results don't land under the wrong one.
- `tb events <id> [--from N] [--to M] [--json]`: events by seq, each line
  starting with its seq (Copy debug info gives the command). Every tb
  command refuses flags it doesn't read, and `tb <command> --help` shows
  just that one.
- `tb logs [-f] [-n 200] [--thread ID]`: the runner log, optionally
  filtered to one thread.
- `tb export <id> [--out DIR]`: `thread.json`, `events.ndjson` and
  `media/` in the mock runner's fixture format, by default under
  `.fixtures/threads/<id>` at the repo's top (private and gitignored), so a rendering bug
  in one of Mike's threads can be reproduced against the mock runner.
- `tb rpc <method> [json]`: a raw call, printing the result.
- `tb red-watch [--quiet]`: in a checkout, starts one thread to fix each
  workflow marked `# tb land: hold while red` that's red on main, and
  tells it when it fails again or passes (docs/thread-worktrees.md, "Red
  on GitHub"). A schedule's check runs it every 10 minutes on Mike's Mac.
- `tb activity` (and `--summary`): what Mike has clicked, opened, chosen and
  sent in the app lately, or what he uses most, while he has the activity log
  on (Settings > General; off by default, so other people's copies never
  record). Look before changing how something works, to see how he really
  uses it. It's his private activity: keep it out of git and out of anything
  posted or sent.

In a thread on the installed runner (`com.mikerosoft.threadbear.runner`) an
agent has the `threadbear` MCP tools and `THREADBEAR_THREAD_ID`, so `tb self`
and `tb status` show its thread and the runner. Both are bound to that
thread, and neither will delete, interrupt, snooze or archive it. The runner
puts its own `tb` on the thread's PATH; where `tb` isn't found (an older
runner, or outside a thread) use `runner/bin/tb`. `tb --help` lists the
rest, and `tb <command> --help` explains one.

### 4. Dev runner and one check command

- `runner/scripts/dev-runner.sh [--home DIR] [--port N]`: runs the working
  tree's runner in the foreground on a temp data dir (refuses the real
  one) and prints the `<home>/tb` for `tb` and the `dev-app.sh start
  --home` line for the app. A new data dir's `runner.json` defaults threads
  to `<home>/work`, the first Claude login that isn't hidden, noted,
  plan-ended or lately refused (the real runner's `sign-in-refusals.json`),
  else claude-main (`runner/src/test-login.ts`; `TB_E2E_ACCOUNT`
  picks one), and claude-haiku-5-5 (`defaults.model`, which
  the runner applies to a `threads.create` with no model), from `tb` or a
  debug app's composer alike. Run it in the background and use the
  `<dev home>/tb` it prints: a bare `tb` reaches the live runner unless
  `THREADBEAR_HOME` is set in that same command. Only the thread that
  started it (and what that thread runs), a terminal and the app can use it:
  another thread's tb is turned away with 4403 (Daybreak finding 177,
  docs/protocol/connection.md "Who's really calling"), so start your own.
- Leave `--home` out, or keep it and any extra work folders under `$TMPDIR`:
  Agent Archive skips transcripts from there, but not from `/tmp`, so a
  try-out thread in `/tmp` ends up in Mike's archive.
- Stop it with the `kill <pid>` it prints, never `pkill`, and wait for
  `The dev runner stopped.` before starting another on that data dir.
  `kill` returns as soon as it sends the signal; the wrapper waits for its
  child runner and CLIs to finish cleanup. Stop it before you
  deploy or end your turn: the live runner's restart waits for it. Its temp
  data dir goes with it (`--keep` keeps it).
- Trying something on real-sized data (a sidebar with hundreds of
  threads, a long transcript): `dev-runner.sh --clone-real [FROM]`, never
  `--home` on a copy of the real data dir. A copy's threads name Mike's
  real Claude sessions and folders, and on 11 Nov 2026 a dev runner on a
  plain `cp -R` carried on a thread the copy said was mid-turn: it resumed
  his live session in `~/dev/me/misc` and ran a command there.
  `--clone-real` makes a new temp data dir with only the threads and
  projects (`runner/src/real-copy.ts`; no `runner.json`, secrets,
  schedules, backend keys or sync state) and a `copy-of-real.json`
  marker. A runner that finds the marker makes every thread it loads (or
  takes in later) idle, strips its session id, queue, carry-ons, waits,
  schedule and worktree, moves its folder to `<home>/work/<the real
  folder's name>`, and never starts a CLI for one or goes back to an
  earlier message in it, which would put files back in the real folder
  (a send fails with a note saying why). Threads you start there run as
  usual. It also turns sync off (so no relay or moves either), fires no
  schedules, keeps the librarian off and forgets a copied `run/` rather
  than stopping the live runner's CLIs it names. `--home` on a folder
  holding a thread whose folder isn't under `$TMPDIR` is refused.
  `test/unit/runner-misc.test.ts` (`real-copy`) covers it.
- `./check.sh [--quick | --runner] [--all] [--fresh] [--e2e] [--only STEPS]` at the repo root:
  runner typecheck, unit tests and deploy tests, then the desktop app's
  Rust tests and build (its header lists every option). `--e2e`
  adds the runner's real-model e2e (cheapest model, temp dirs).
  `--app` and `--shots` were the Swift app's, deleted on 2 Dec 2026; they
  now only say so. `--only "step;step=files"` runs just
  those steps (and, for the runner's unit tests, those files); a failed
  run ends with the `./check.sh --only` that runs what failed again, which `tb land`
  uses to find the landing that broke a group
  (docs/thread-worktrees.md, "Finding who broke a group"). One line per step, nonzero exit if
  anything failed, on the Node `runner/scripts/find-node.sh` picks. A step
  or runner test file that passed in the last week with the same inputs is
  skipped, its ok line saying when (docs/thread-worktrees.md, "What passed
  before is skipped"); `--fresh` (`tb land --full`) and `--all` read no
  records.
  Unit tests preload `runner/test/helpers/clean-env.ts`: each process gets
  a temporary HOME and XDG folders, and inherited account/data overrides
  are cleared. `private-home.ts` rejects reads of real Claude, Codex,
  Cursor, OpenCode, Token Stats and Threadbear account/data folders,
  including through symlinks; a caught read error still fails the file.
  The original home paths stay guarded in child test processes after
  HOME has been replaced, including for a uid without a passwd entry.
  The shared fake-runner helpers also load this setup for single-file
  `node --test` runs. Discovery fixtures supply their own `userHome` and
  `pathEnv`, so installed CLIs on the check host cannot add accounts.
- What `./check.sh` runs: `--quick` is the runner's typecheck and unit tests
  (about a minute), and the GPUI port's core and client tests and a `cargo
  check` of the GPUI app when `desktop/` changed; the full run adds a
  `cargo check` of the whole workspace. Either way, when `ios/` changed it
  runs the iPhone kit's `swift test`, and when something the iPhone app
  compiles changed (its targets' folders, the project, the local packages)
  it builds the app for the simulator with `xcodebuild` ("iphone app
  build": arm64 only, unsigned, no simulator booted, its derived data kept
  in `~/.cache/threadbear-check/build/iphone-app` on a check host),
  skipping with a note on a host with no Xcode or no iOS Simulator SDK.
  Intel Macs skip both iPhone steps because the Convex library requires
  Apple silicon. The check lints the code files a landing changed (everything
  when the lint setup or packages change) with mikecann-lint
  (`eslint.config.mjs`): fix the cause the message names; old problems are
  exempt in `eslint-suppressions.json`, and a disable comment needs a reason
  after `--`. GitHub runs the same lint, all of it, on pull requests and
  main (`.github/workflows/lint.yml`). `eslint-suppressions.json` is ESLint's
  to write, never edited by hand: `npx eslint <file> --suppress-rule <rule>`
  records the problems a file has, `npx eslint <file> --prune-suppressions`
  takes out the fixed ones. The "lint suppressions" step
  (`scripts/check-suppressions.mjs`, when that file changed, and in the
  workflow) holds a change to it: a count it raised from main's, or an entry
  it added, must be exactly the number of problems ESLint finds for that rule
  in that file, and the file must be the JSON ESLint writes. A count bumped
  by hand past the real number is slack that lets the next problems in, and
  the lint itself passes it. Counts left as they were or lowered aren't
  looked at (one left too high after a fix is tolerated), and with nothing
  raised no lint runs; otherwise ESLint runs over just the files whose counts
  rose. Its failure names the file, the rule, the count written and the real
  one, and the command that sets it right. "Main's" is the main branch's
  copy where this checkout left it (never a tag called main), and a run that
  can't get that copy fails rather than passes: no main branch here, a base
  that didn't reach the check host (a file of that name the branch commits
  is never used), or on GitHub the commit before a push that couldn't be
  fetched. A branch can meet it with no hand
  edit in one case: main fixed problems in a file without pruning while the
  branch recorded new ones of the same rule there, so the rebased count is
  above the code's; `npx eslint <file> --prune-suppressions` settles it. Its "unused exports" step
  (`scripts/unused-exports.mjs`, whenever code changed, and in that workflow)
  fails on an export nothing imports any more, in runner/src, runner/evals,
  relay/, convex/, web/src or features/: delete it, or drop `export` if its
  own file still uses it. It reads every code file each time (a second or
  two), as the export that lost its last importer is in a file the landing
  didn't touch. One only tests import passes, as do Convex functions and the
  few that stay exported on purpose (`scripts/unused-exports-allow.txt`, each
  with its reason); one that must stay is added with `node scripts/unused-exports.mjs --update` and
  its reason after a `#` on its line. `--list` shows everything it found. It skips the deploy tests unless something they
  cover changed from main (`--all` runs them anyway). Nothing in it touches
  the live runner. In `--quick` (tb land's check), if any checks through
  desktop formatting fail, the run reports them before starting runner
  tests or compiling apps. In a split check each host makes this decision
  independently, so a Mac build already running can still finish. Full
  checks, `--all`, `--fresh` and `--only` still work through all their steps.
  In `--quick` the runner's unit tests
  stop at the first test file that fails, rather than finishing the rest,
  and run that file again alone: if it fails again the step fails there,
  with the files after it not run; if it passes (a test that only fails
  under load), the files that hadn't passed yet carry on the same way.
  After three of those the rest run to the end. Either way the ok line says
  which tests needed a second run. Files that failed last time run first
  next time, so a check after a fix hears about them in minutes. A failure
  prints what failed and keeps the logs; it says where, so delete them
  when you're done.
- Where it runs: on a check host (`checkHosts` in runner.json: Tinker Desk,
  or the cloud box for a `--quick` run), never Mike's Mac, as three threads'
  suites at once took it to a load of 75 and a test window came up over his
  browser (6 Nov); a hook blocks `npm test` and `check.sh --local` there. It
  copies the checkout over, runs it, brings back failed steps' logs and
  deletes the copy (`scripts/check-remote.sh`); one run at a time, so it may
  say it's waiting for another thread's. A landing's check (tb land sets
  `THREADBEAR_CHECK_FIRST`) goes ahead of everything else waiting on its
  host: other checks, GPUI builds,
  measurements and Tinker Desk's `heavy` jobs say they're letting it go
  first (`scripts/host-turn.sh` says how). It still waits for what's
  running; it doesn't get a slot of its own. A landing's check that needs a
  Mac is split when a Linux host and a Mac both answer: the steps a Linux
  host can run (`LINUX_STEPS` in check-remote.sh, `check.sh --part linux`)
  go to the cloud box and the rest (`--part mac`) to Tinker
  Desk, at the same time, and it passes only if both halves do. The Mac half
  also checks the desktop app's macOS build (`desktop macos check`), which
  the Linux host can't compile. Its output
  shows each half's lines marked `[no Mac]` and `[Mac]` as they come, then
  the two merged as one check, `Checking on cloud+tinker-desk`. With only
  one kind of host answering it runs whole as before; a Linux half no Linux
  host could take runs on the Mac too. A host short of disk is passed over
  (8 GiB free for Swift or desktop/'s Rust, 2 otherwise), and if none has
  room the check fails and names them. A check that fails on a host that ran
  under 1 GiB free during it is run again on another host (or the same one,
  after idle build folders there are given back), twice at most; out of disk
  every time, it ends as no host able to run it (exit 69 under `tb land`),
  which blames no landing. Under 12 GiB free, a run first gives back idle
  build folders, including cargo targets made by hand in
  `~/.cache/threadbear-check` (longest unused first; any idle three days go
  anyway), so build into those only through `desktop/scripts/remote.sh`.
  A host that stops answering partway is dropped for the
  next one. If none can be reached, `tb land`'s check and the runner's
  self-update wait and try again later, never running here; a bare
  `./check.sh` you run yourself falls back to running here at low
  priority. With no check host set at all, `tb land` checks each landing by
  itself here, never in a group. `--e2e`
  always runs here, as it needs the claude login. A tool the checks need
  that a host's system lacks (ImageMagick on a Linux box, installed without
  sudo) goes in `~/.cache/threadbear-check/bin` there: a run's PATH has it
  after the system's own folders.
- The short ssh setup commands in `desktop/scripts/remote.sh` each have a
  minute. A timeout returns 255 so an installed app can try another host
  or retry later. If the first folder setup stalls, the automatic app
  updater first tries `~/.cache/threadbear-check/gpui-update` on that
  same trusted Mac. A new cache needs 20 GiB free. This keeps the app building
  if the main cache volume is waiting on a permission prompt. A transfer
  times out after three minutes without data. The host queue and the build have their usual time to finish.
  A run waits in the host's queue once: it copies the checkout first, then
  gives back idle build folders and runs in the same turn. It takes a turn
  of its own before the copy only with `--try`, or when the host has under
  3 GiB free or this checkout hasn't run there for days (it says so, and
  then waits twice).
- The shared build folders there clear out what old builds left behind twice
  a day, after a build (`desktop/scripts/shared-cargo/tidy-target.pl`): object
  files from all but the newest build of each crate, and incremental folders a
  week old. By hand, only while holding that folder's `shared-<n>.lock`:
  `tidy-target.pl <target> now`. Not under `taskpolicy -b`, which made it
  about ten times slower.
- Tinker Desk's GPUI build folder (`~/.cache/threadbear-check/gpui`) is a
  volume on its external SSD mounted there, not a link (remote.sh refuses
  links on that path). A `--desk` run that sits with no output may be waiting
  on macOS asking Desk Runner to reach a removable volume:
  `desk "screencapture -x /tmp/s.png"` shows the screen (17 Nov). Fix that
  yourself, never ask Mike (19 Nov: "I want you to be able to access that
  hard drive"):
  `desk "open 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_FilesAndFolders'"`,
  click Desk Runner.app's row open with a CGEvent click run through `desk`
  (it has Accessibility) and see Removable Volumes is on. On 19 Nov it was on
  already, and opening the row was enough. Close System Settings after. For `@real-screen` test gotchas on Tinker Desk (locked screen via
  `CGSSessionScreenIsLocked`, stuck Command key `0x100000`, stale BetterDisplay
  overlays, and synthetic `NSEvent`s vs real HID wheel events), see
  `features/README.md`, "Real screen".
- Builds on Mike's Mac go one at a time: `scripts/one-build.sh <command>`
  holds a lock for the machine while it runs (three threads' app and iPhone
  builds at once, 9 Nov). The build scripts (dev-app.sh,
  sim-shots.sh, install-phone.sh) take it themselves, and his hook puts a
  bare `swift build`/`swift test`/`xcodebuild` through it; a build that says
  it's waiting for another is that, so give it a longer timeout.

#### Writing runner unit tests

Keep the unit suite fast and cache-friendly (`scripts/check-cache.mjs`):
- **Write unit tests where they pay off:** pure logic, protocol/security boundaries,
  git/worktree/deploy invariants, and non-trivial state transitions. Don't add a new
  `makeHarness` unit test for copy tweaks or UI wiring already covered by `features/`
  or `runner/test/unit/scenarios.test.ts`.
- **Add to an existing area file rather than spawning a 1-test `makeHarness` file:**
  every standalone `makeHarness` file pays ~4–7 s of Node + TypeScript startup on
  every runner commit. Put small runner tests in their area suite (or
  `runner-misc.test.ts` / `runner-sync-misc.test.ts`). Conversely, if a single
  shell/git test file grows past ~90 s on cloud, split it so parallel workers don't
  sit behind one file.
- **Keep helper imports narrow:** import `tmpDir`/`isMadeTmp` from
  `runner/test/helpers/tmp.ts` (not `fakes.ts`) and pure-git helpers from
  `runner/test/helpers/worktrees-git.ts` (not `worktrees-harness.ts`) whenever a test
  doesn't need `Runner`, so unrelated `runner.ts` edits keep hitting the pass cache.
- **Property tests for bug families:** `runner/test/helpers/prop.ts` is a small
  seeded kit (generators that shrink, `check()` printing `PROP_REPLAY=seed:size`),
  used by the `*-property.test.ts` files in `runner/test/unit/` and `web/src/`. Not
  fast-check: worktrees share the main checkout's `node_modules`. Defaults stay
  under a few seconds; `PROP_RUNS=5000` (and another `PROP_SEED`) for a deep pass.
  A counterexample it finds gets a fixed regression test in the area's own file.
- **Keep `git` reads scoped when checking specific paths:** pass explicit literal
  pathspecs after `--` (and `-e <pattern>` for dynamic `git grep` patterns) so
  `check-cache.mjs` hashes only those paths instead of the entire checkout.

#### Mutation testing

`runner/scripts/mutate.ts` answers "would the tests catch a planted bug?" (Mike
asked on 8 Dec 2026). It plants one small bug (a mutant) in a module of
`runner/src`, runs the test files that reach that module, puts the module back
and goes on to the next. A mutant some test fails on is killed; one every test
passes with has survived, so a real bug of that shape would have gone unnoticed.
The mutants: a comparison or arithmetic operator swapped, `&&` for `||`, an `if`
or ternary condition negated, `true` for `false`, a guarded `return`, `continue`
or `throw` taken out, a small number moved by one, and a string that decides
something emptied. Types, imports, and what's said to a log or put in an error
are left alone, and so are regular expressions: a module that is all pattern
(`terminal-text.ts`) has no mutants, and says nothing about its tests. It only
ever edits a scratch copy of the checkout. Its own tests
are `runner/test/unit/mutate.test.ts`.

- **On one file:** from `runner/`, `node scripts/mutate.ts --list src/secure-url.ts`
  prints the module's mutants and the tests that would run, and runs nothing.
  `taskpolicy -b node scripts/mutate.ts src/secure-url.ts --cap 5` runs five of
  them, which is as much as belongs on Mike's Mac. A whole module, as it is on
  main, runs on Tinker Desk from the evening job's own copy, with results in a
  folder of your own:
  `ssh tinker-desk 'cd ~/.cache/threadbear-check/mutation/src && ~/.local/bin/heavy scripts/nightly-mutation.sh try /Volumes/TinkerSSD/agent-work/<name> src/cron.ts --cap 0'`.
  For a module as your branch has it, copy the checkout there first, as for any
  heavy job. The top of `mutate.ts` lists the options.
- **Which tests run:** every test file that reaches the module through imports
  that run, read from the syntax, nearest first (a test that imports the module
  itself, then one that imports something that does), then quickest. Not the
  test file of the same name: most tests here live in shared area files. Most
  modules are reached by over a hundred test files through `runner.ts`, so only
  the nearest are run, until their own times add up to `--budget` (60 s), and never one slower than
  `--slowest` (30 s). The tests that import the module themselves get five
  times the budget and may be three times as slow: they are often its slowest,
  and the ones that matter. The line
  for each module says how many that was ("34 of 234 test files"), and names
  any of its own tests that were still too slow to run. A test's time is the
  smaller of `check.sh`'s and the one a run here last measured, and a module is
  run again when a test left out as too slow no longer is: one slow
  measurement on a busy night would otherwise leave a test out for good, as
  nothing would run it again. A module only a started process
  reaches (`bin/tb`, a script run by name) reads as reached by fewer tests than
  it is.
- **Reading a survivor:** `survived  src/secure-url.ts:48:32  early-exit  throw
  new Error(…) -> ;` says that with that `throw` taken out, every test that ran
  still passed. Open the line and ask what a user would see if the code really
  said that. One of three things is true. (1) Something would go wrong: it's a
  gap, so write the test that fails with the mutant in (make the edit by hand,
  see the test fail, put it back), in the module's own area file. (2) Nothing
  could: the mutant means the same as the original (the next line throws
  anyway, the two ends never meet), so mark it and it isn't planted again. (3)
  A test further away would have caught it: before writing anything, try that
  line alone against more of the tests, `--line 48 --budget 240` (with
  `--results` a folder of its own, or through the `try` above).
- **The skip comment:** `// mutate: skip <why>` at the end of a line leaves out
  that line's mutants; on a line of its own, the statement under it.
  `// mutate: skip(comparison, number) <why>` leaves out only those kinds (the
  kinds are the first word of each `--list` line). The reason is required, and
  a skip without one is reported and ignored: a skip nobody can check is a hole
  in the net.
- **The score** is killed out of killed plus survived. Read the survivors, not
  the score: a kill can be a test that fails on a busy machine, a survivor
  never is. A mutant that only made a test hang is counted beside the score
  (timed out), as are the mutants of a module no test reaches, and of one whose
  tests fail with nothing changed ("could not be tested").
- **Each evening on Tinker Desk** (Mike's setup only): `scripts/nightly-mutation.sh`
  runs it from 20:30 to 22:30, the priority modules first (the list at the top
  of the order in `mutate.ts`: path, URL, quoting and parsing code, gates and
  trust, cron and schedule maths, state machines), then the rest of
  `runner/src` by name. A module is only redone when it, the tests run for it,
  or the test files nearest to it change, so each evening carries on where the
  last stopped. Everything is in `~/.cache/threadbear-check/mutation` there:
  `src/` (its copy of main), `state.json` (every module's results),
  `nights/<date>/mutation.json` (what ran, the score, the new survivors) and
  `night.log`, kept two weeks.
  `ssh tinker-desk '~/.cache/threadbear-check/mutation/src/scripts/nightly-mutation.sh --report'`
  prints the latest night in a few lines: the score, the weakest modules and
  the new survivors. Survivors are gaps in the tests, not bugs, so they don't go
  to the morning bug-hunt job: they wait to be read. The top of the script says
  why 20:30, and why it's started by launchd directly rather than through Desk
  Runner.

### 5. Docs

`AGENTS.md` (kept short, pointing here), `runner/README.md`,
`docs/protocol.md`.

## Phase 2: app side

Built on 2026-10-27 for the Swift app, which was deleted on 2 Dec 2026, so
this section and the next are history. The GPUI app has the same tools:
`desktop/scripts/dev-app.sh`, in `desktop/README.md` ("Seeing and driving
it on a Mac").

- `app/Tools/dev-app.sh start [--mock [--fixtures DIR]...] [--home DIR]
  [--appearance light|dark] [--size WxH] [--id NAME]`, then `do
  '<json>'...`, `shot <file>`, `dump [--json]`, `rebuild`, `log`,
  `stop [--all | --everyone]`, `status`. Each instance is a debug build in
  a temp bundle with its own bundle id (its own settings), data folder,
  automation notification name and pasteboard (`--automation-id`), so
  several run at once. Instances belong to the thread and checkout that
  started them: commands take `--id`, defaulting to the caller's newest,
  never another thread's, and `stop --all` stops only the caller's. An
  instance quits after an hour with no command and its mock exits with it;
  `start` and `status` clean up after ones that quit. `shot` runs
  screencapture from the caller's shell (the temp bundle has no Screen
  Recording permission) and falls back to the app's own drawing. It
  launches with `open -g` and the app orders its window to the back as soon
  as it exists. `do` tags each command with a request id and waits for that
  result line; an error result or a timeout exits 1. `--fixtures` takes
  `tb export` folders; `--home` a dev runner's data dir (never the live
  one). `stop` quits the app, stops its mock and deletes the bundle, the
  data, the logs and the bundle id's preferences.
- The scripted app refuses the installed runner's data folder unless
  `--automation-allow-live`, never saves window sizes, and has `focus`
  (counts as looking, so threads get marked read) and `window` (its id for
  screencapture); `options` refuses unknown keys and reports what's set,
  and `dump` shows what a send from the composer would run on.
- Automation commands added or rounded out: `open` (waits for the rows),
  `screenshot` (in-process when the screen is locked), `dump` (sidebar
  rows by section; transcript rows with id, kind, height, open or not, on
  screen or not, an excerpt; selection, composer text, banner), `hover`
  (sidebar or transcript rows), `expand` and `collapse` (groups, tools,
  changed files, whole diffs), `scroll`, `appearance`, `resize`,
  `waitFor` (row, kind, status, text, banner, connection, ready, with
  `not` and a timeout), `new`, `type`, `send`, `menu` (a row's context menu,
  or one of its items), `debug-info`, `copy-thread-id`, `clipboard` and
  `mock` (`mock.*` methods only). Still debug builds only.
- The app's own log (connection, RPC errors, runner notices, automation
  commands) goes to the unified log, and with `--automation` to a file
  beside the automation log too (`--app-log`); `dev-app.sh log` tails it.
- A pending runner restart is a quiet grey line under the toolbar ("The
  runner will restart when 2 threads finish.", or "when 1 thread finishes
  and you answer 2." when some wait on Mike; the threads in its tooltip),
  from `runner.notice` and `runner.status`; while the runner is down it
  says "The runner is restarting. Reconnecting…" with a spinner and the
  app retries every half second. A `user.message` with `origin: "runner"`
  is a centred note over its text, saying why from its `wakeReason` ("Sent
  by the runner: moved to another login"; the Swift app and a restart or
  missing reason say "Sent by the runner after it restarted").
  The mock has `runner.status`, `mock.restartPending` and `mock.restart`,
  and `Tools/screenshots.sh --only 11` shoots all three states.
- A thread whose turn ended with background sub-agents or shell jobs
  still going (`ThreadSummary.background`) sits under Running with a grey
  spinner and what's running ("3 sub-agents"), and its transcript ends
  with the bear and "3 sub-agents working in the background · ...", until
  the CLI has read every result. The demo thread "Rebuild the three
  landing pages" starts that way; `mock.background` sets it on any thread.
- "Copy debug info" on every transcript row (thread, row, kind, turn, the
  seqs of the events it came from, the runner's version) and "Copy thread
  id" in the ... menu. A scripted app copies to its own pasteboard.
- "Start runner" only shows when the app uses the installed runner's data
  folder, so a debug app against the mock or a dev runner can't kickstart
  the live one.

## After the phase 2 reviews

Three reviewers used the tools to fix planted bugs, read the code, and ran
everything in a sandbox. What changed (2026-10-27):

- tb's suggested commands (`restart --cancel`, `events`) name the tb that
  was run: a dev runner's `<home>/tb` sets `THREADBEAR_TB`, and the deploy
  script puts `THREADBEAR_HOME=<home>` in front for a sandbox. A bare tb
  pasted in a thread reached the live runner, where `restart --cancel`
  withdrew the deploy waiting for that very turn. `tb restart --cancel` now
  only withdraws the calling thread's own restart on its own runner;
  `tb rpc runner.restart` is always refused, `tb rpc threads.update` won't
  snooze or archive its own thread, and flag errors never list `--force`.
- The deploy watches a new release for 20 s (or until it's marked good)
  before saying it's up, `runner.status` and `tb status` say when the
  runner went back to its release after a crash, `launch.mjs` logs an
  unclean exit, a redeploy of a commit that crashed gets a note, and
  pruning drops crashed releases first.
- A crash rollback's resume replaces the crashed release's in the hourly
  count, and `runner.restart` returns `noResume` when the resume won't be
  sent, so the deploy script and tb say so instead of promising it.
- dev-app.sh's mock runs in its own session (a live runner restart used to
  stop it), `status` and the commands notice a stopped runner, `rebuild`
  can't lose the mock, the bundle is `LSUIElement`, and in-process shots
  are moved from the agent's shell. Automation commands that act on a
  thread take `id` or the open thread and refuse an ambiguous one, `send`
  prints a new thread's id, `debug-info` copies, `mock` refuses params
  that aren't an object (they crashed the app), and dump's columns fit
  real ids. Copy debug info names the runner the app is on.
- `./check.sh` prints what failed before the end of the log;
  `screenshots.sh` takes `--help` and options in any order; dev-runner.sh
  deletes the temp home it made when it stops; the mock moves the demo
  threads' times to now and finishes the threads a restart waited for.

## Safety during the build

- Nothing touches the live runner, its LaunchAgent
  (`com.mikerosoft.threadbear.runner`), `~/Library/Application
  Support/Threadbear` or `~/Applications/Threadbear.app`. Trials use a temp
  `--home`, a free port and a test label such as
  `com.mikerosoft.threadbear.runner.devtest`, booted out and removed
  afterwards.
- The real switch to releases happens after review, when no thread is
  running, through the deferred restart itself.

## The app updating itself

The installed GPUI app follows main on its own (`desktop/core/src/app_update.rs`,
`desktop/gpui/src/app_update.rs`, `desktop/scripts/stage-update.sh`): it
notices a change to the app on main, builds it in the background from a
clone (never the working tree), on an update build host when runner.json
names one, and swaps it in when it next starts or restarts itself.
desktop/README.md, "Installing it on a Mac", and docs/guide.md say more.
(The Swift app did the same from `app/AppUpdate.swift` until its deletion
on 2 Dec 2026.)

## The runner updating itself

Shipping a runner change, in short: merge it to main (`tb land` from a
thread's own worktree), and the live runner builds a release of main within
about five minutes and restarts onto it once no thread is busy, which ends
your turn if it's still running then (`tb status` shows the update's state
and the pending restart; `tb logs` the result). To ship it sooner, or to get
a resume into your thread afterwards, run `runner/scripts/deploy-runner.sh
--dry-run` and then `runner/scripts/deploy-runner.sh` from main: it ships
HEAD of that checkout. When it says so, end your turn: the runner restarts
once no thread is busy and resumes the thread so you can check the change
(if it says it won't resume it, tell Mike in your reply).
`deploy-runner.sh --list` shows what's running. If the message that resumes
you says your release isn't running, read `tb logs` before anything else.
To undo a deploy, `deploy-runner.sh --rollback`; after an automatic crash
rollback there's nothing to undo. A release that failed to build from main
is said once in the app and in `tb status`, with its output in
`<home>/runner/update.log`; fix it on main and it tries again.

Until `deploy-runner.sh --list` shows releases, the live runner still runs
from the main checkout and only Mike can switch it (one `install-runner.sh`
from a terminal), so runner changes wait for him. Once `launch.mjs`
supervises the runner (since Mike's `install-runner.sh` after 27 Oct), a
restart with busy threads is a handover: the new release takes over at once,
and busy threads (the deploying one included) finish their turns on the old
runner, then move across. `deploy-runner.sh` says which happened. Otherwise
a restart waits for other threads' turns and background jobs (tests,
builds, subagents; background ones for 30 minutes at most). `tb status`
shows what it's waiting for, or the old runner and what it's finishing;
don't try to hurry either.

The LaunchAgent's program is `~/Applications/Threadbear Runner.app`
(`runner/launcher/`), a small app that runs `node launch.mjs` so macOS's
privacy prompts say "Threadbear Runner", not "node". Releases never rebuild
it: a change under `runner/launcher/` only ships through a reinstall. Once
it's on main the runner stages it by itself to take over at Mike's next
login (`runner/src/reinstall.ts`; the Updates panel's Update tries again
after a failure); say so in your end_turn too.

The details:

Added 2026-10-27, the same day. A runner that runs from a release follows
main too (`runner/src/update.ts`). Starting 30 seconds after its release
is marked good, and every five minutes after that, it brings its own clone
of the checkout it was built from (`release.json`'s `checkout`, under
`<home>/runner/update/src`) to main and compares what a release holds of
`runner/` there (`src`, `bin`, `package.json`, `package-lock.json`: the
`tree` in `release.json`, the joined `git ls-tree` hashes) with what's
running. A commit that only touches tests, scripts or docs changes nothing.
When main differs it runs `deploy.mjs --no-restart` from the clone, which
is the deploy script's own steps (typecheck and unit tests in the clone,
snapshot, smoke test, point `current` at the release) and nothing from
the working tree, then asks `runner.restart` for the usual restart once no
thread is busy (background work holds it 30 minutes at most; under
`launch.mjs` it's a handover instead, see protocol.md) with the
reason "Updating to main at <short>: <subject>". `launch.mjs`'s crash
rollback covers a release that doesn't come up.

- With a check host in `runner.json` (`checkHost`/`checkHosts`), the
  typecheck and unit tests go there through `check.sh --runner`, the same
  way a thread's checks do. When no host answers the update waits and
  tries again later, keeping the release it has: an update nobody is
  watching never runs the suite on this Mac (the fork-aware council, 20 Dec
  2026). Mike, 9 Nov: six updates that morning each ran the whole unit
  suite on his M5 for ten minutes. While it waits, the Updates panel and
  `tb status` name the hosts it's waiting for and when it gives up
  (`hostWait`); before 21 Dec they said up to date. With no check host they
  run in the clone as before.
- A commit that `tb land` checked on a check host isn't checked a second
  time. Main only moves to a commit a landing's check passed, and that
  check leaves a line in `threadbear-land-times.log`
  (docs/thread-worktrees.md, "Where a landing's time goes"). When the
  commit to build has a line there that's proof (a real check, not a dry
  run, by `./check.sh --quick` or `./check.sh`, passing, on a check host,
  with the worktree still at that commit and unchanged when it ended, and
  the runner's typecheck and unit tests run and not skipped), the build
  runs `deploy.mjs --skip-checks` (`landChecked` in `runner/src/update.ts`;
  the runner's log says `checksLeftOut`). The snapshot, the smoke test and
  the crash rollback are as before. Someone else's copy that pulled Mike's
  main as it is has no such line, so there the proof is his main having
  the commit, fetched fresh from whichever remote is his (`onMikesMain`; a
  fork's runner ran the whole suite for each update before, 19 Nov). On 13 Nov each landing that changed the
  runner had the same tests run twice on the check hosts, five minutes
  apart (a build's `check.sh --runner` is those two steps and nothing
  more): about two hours a day of the hosts. The checks still run for a
  landing checked in its worktree (no check host, or none could take it):
  that check has the worktree's `node_modules`, usually a link to the main
  checkout's, which stays on the old packages after another thread lands an
  upgrade, and every file git ignores there, where a build's check has a
  clean clone and packages installed from the lock. They also run for a
  commit that reached main some other way (`scripts/sync-main.sh`, a push),
  and always on a machine that follows GitHub's main, which has no landings
  of its own to go by.
- A build that fails starts a thread in the background to fix it
  (`runner/src/fix-update.ts`; Mike, 6 Nov: the old banner came up often,
  mostly for tests that flaked on a busy Mac, and told him nothing he could
  act on). The thread reads the output, fixes the cause on main (or clears
  `update.json` when a rerun is all it takes), watches `tb status` until
  main goes through and archives itself, so Mike only sees it when it needs
  him. One at a time: a failure at a newer commit goes to the open thread.
  A failed backend deploy does the same. The read that checks each backfill
  (`migrations:done`) gets one minute. If it times out or gives no usable
  answer the deploy stops before changing the schema and releases the lock.
  The updater retries on its next two checks before reporting the failure.
  Only when no thread can be started
  (a release that doesn't record its checkout) is it a `runner.notice`
  warning instead. Either way `tb status` shows it. The failure is
  kept in `<home>/runner/update.json`, and not tried again until
  something under `runner/` changes on main. That includes a fix to a
  test alone, though it changes nothing that runs: a failure in the checks
  is often fixed that way. Its output is in `<home>/runner/update.log`. A tree whose
  release crashed at startup isn't built again either. A deploy that
  couldn't run (another deploy holds the lock) is just tried next time.
- A build that fails while the machine is short of something a build needs
  (no file watches left, under 1 GB free, can't start processes:
  `runner/src/machine-trouble.ts`) isn't the code's fault, so it gets no fix
  thread, just one notice. It's kept in `update.json` with what was wrong
  (`machine`), and built again as soon as a five-minute check finds the
  machine well, up to three tries at one build tree before it counts as a
  real failure. If it's still sick six hours on it goes to a fix thread
  anyway, so a machine that never recovers can't hide a broken commit. A new
  commit is still built meanwhile, so a sick machine can't stop every update.
  The check only runs here: a failure on a check host is treated as the
  code's, as before. The cloud box sat 13 hours behind main
  on 9 Nov after its watches had come back.
- While `current` names a release that hasn't started, the updater waits
  for its pending restart. The automatic deploy records `stagedUpdate` in
  `<home>/runner/state.json` after the smoke test and backend deploy, just
  before swapping `current`. If the deploy process stops after the swap,
  the updater can finish recording the activation and request its restart
  without rebuilding. A manually staged release waits for a restart to be
  requested separately. The updater is off when run from a checkout or
  a release built before `release.json` recorded its checkout (deploy once
  by hand, or reinstall, to get one that does).
- The updater passes `--follow <checkout>` to deploy.mjs, so each release
  it builds records the checkout it was following, not its own clone. A
  release that names the clone (built before 27 Oct's fix) can't see main
  and says so in `tb status`; one deploy by hand from the checkout fixes it.
- A second machine follows GitHub rather than a local main. With
  `followOrigin: true` in its `runner.json` (Mike's bruce, Pixel and
  Hetzner; off by default, since whatever `origin` has gets built and run
  unsigned) each check runs `git fetch origin main`, builds
  `origin/main`, and moves the checkout's `main` along when that's a
  fast-forward (`runner/src/follow-origin.ts`). It's read at each check, so
  setting it needs no restart. A commit made only on that machine, or
  uncommitted changes git won't overwrite, are left alone and said; the
  runner keeps updating from GitHub either way. `tb land` refuses in the
  followed repo, and the fix for a failed update is made on the main Mac
  (Mike, 9 Nov: hand-made pull jobs on bruce and the Pixel failed quietly
  for days behind one commit a fix-update thread had made on their main).
  From backend API 91 the machine starts no thread for it: its heartbeat
  carries `updateFailed` (the commit, the error's last 2 KB, the log's
  path), and the main Mac's runner, reading the other runners every 2
  minutes, starts the fix thread in its own checkout (`RemoteUpdateFixer`
  in `runner/src/fix-update.ts`): once per runner and commit, whatever kind
  it says, at most one thread or message per runner every 10 minutes, and
  only for a commit on its own main or GitHub's. Its prompt has only what
  the main Mac checked itself (the runner's id, the kind, the commit's
  short id and subject from its own repo), never the machine's error text,
  log path or name: those are that key's words, and the thread starts with
  no Start card (Codex Security, 21 Nov). It reads them on that machine,
  through a thread there. A report the main Mac
  hasn't fixed in 12 hours (its runner older than the backend, say) is
  handed over from the machine as before.
  Before, that machine's thread asked the main Mac for one, and a runner
  key's ask is a Start it card (Mike, 19 Nov: "why do we have to treat
  different runners differently?"). The brief names the machine by its
  runner id; its name, error and log path are quoted as its words, never
  instructions (Codex's review found the path and name outside the quote
  at first). To see more, the thread starts one on that
  machine, which the main Mac does without asking. Against an older
  backend the machine still hands the fix over itself.
  `followProblem` in `runner.status`'s `update` says what's wrong: a local
  main that can't follow, GitHub out of reach for over an hour, or something
  that runs on GitHub's main and not here for over six hours. It goes up
  in the heartbeat, and the main Mac's `tb status` and Updates panel list it.
- `followMain: false` in `runner.json`, or `THREADBEAR_FOLLOW_MAIN=0`,
  switches it off. `runner.status` reports it as `update`; `tb status`
  shows the line.
- `deploy-runner.sh` still works as before, for a deploy that shouldn't wait
  five minutes, a branch, or a dirty build; the updater sees the release
  waiting and stays out of the way until it's running.

## Cross-platform UI stories

`shared/stories/catalog.json` lists core Threadbear UI states across all four
platforms (Mac GPUI, iPhone SwiftUI, Android Compose, and Web React). Run
`node scripts/stories/capture.mjs --status` (works from worktrees too, falling
back to the main checkout's cache) to see which platforms are fresh or stale,
`node scripts/stories/capture.mjs --stale-only --bundle` to refresh only out-of-date
platforms into git-ignored `.stories/`, and `node scripts/stories/serve.mjs` to
browse them side by side with freshness badges, zoom, and baseline diffs.
`scripts/stories/nightly.sh --check` provides an optional silent schedule check
for nightly stale-only refreshes. Everything is opt-in and stays out of
`./check.sh` and CI (`shared/stories/README.md`).
