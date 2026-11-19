# What Threadbear does on your Mac

Everything Threadbear installs, runs in the background, reads, and talks to
over the network. It's here so you, or the agent installing it for you, can
check the code against it before running anything. If the code does
something that isn't on this list, treat that as a problem and say so.
File references are where to look.

## What setup and install add

- **Git remotes** (`scripts/setup.mjs`, "Your copy"): Mike's repo becomes
  `upstream`. If `gh` is logged in and you cloned rather than forked, setup
  forks the repo to your GitHub account (`gh repo fork --remote`).
- **Packages:** `npm ci` in the repo, in `runner/`, and in each runner
  release. esbuild and fsevents have install scripts.
- **Convex, in your own account:** a login (`~/.convex/config.json`), a
  project with a production deployment, a deploy key, and one environment
  variable (`RUNNER_KEY`). It deploys `convex/` and the `web/` site there.
  A second Mac set up with `--existing` gets none of these: its runner's
  key comes from your first Mac (`tb runner add`), which also writes the
  deployment's address into its `runner.json`.
  If that login goes missing or expires, the Convex panel's Sign in to
  Convex button runs `convex login` again from the runner, which writes
  the same file; you approve it in your browser on auth.convex.dev.
- **Or a self-hosted backend** (`setup --self-hosted`, docs/self-hosting.md;
  Convex cloud is the one we recommend): no Convex login or deploy key.
  Instead two Docker containers, `threadbear-convex` (Convex's open source
  backend) and `threadbear-convex-dashboard`, from pinned
  `ghcr.io/convex/*` images, with the data in the Docker volume
  `threadbear-convex-data`. They listen on this Mac's loopback only
  (ports 13210, 13211 and 16791), and `tailscale serve` puts them on your
  tailnet as `https://<this Mac>.<tailnet>.ts.net` ports 3210 (the API),
  3211 (the website) and 6791 (the dashboard), so nothing is reachable off
  your tailnet. The backend's admin key is in
  `secrets/convex-self-hosted.env`, and setup sets `PUSH_RELAY=off` on it,
  as the push relay only works with Convex cloud. runner.json gets
  `sync.site`, the website's address. With `--local` there's no
  `tailscale serve` at all: the three stay on 127.0.0.1, the API and the
  website on 13210 and 13211 inside the container as well as out, and
  only this Mac can reach them. Once setup has put them on the tailnet it
  leaves a note, `self-hosted-on-tailnet` in the data folder (the default one, whatever `--home` says, as the containers are the Mac's), so a later
  `--local` run won't finish until it has seen every one of those ports
  taken off again; it deletes the note then.
- **Apps:** `~/Applications/Threadbear.app` and
  `~/Applications/Threadbear Runner.app`, both built and signed on your Mac.
  If you press Start using the new app in the Swift app (or run
  `desktop/scripts/install-app.sh`), also `~/Applications/Threadbear GPUI.app`,
  which keeps its window and panel layout in `desktop-settings.json` and
  `gpui-prefs.json` in the data folder (with the local pages you chose
  Run them for, a digest of each), what a click on a link in a reply
  does (its menu's Default) in `desktop-links.json` there, the side pane's
  folded headings in `desktop-highlights.json`, and how it shows files and
  folders (Preview or Markdown, list or icons, the sort, hidden files) in
  `desktop-files.json`, the section and file or folder each thread's pane
  was left on (its last 300 threads) in `desktop-pane.json`, and the deployment each Convex panel shows in
  `desktop-web-panels.json`. Every file it writes there (those, and its
  drafts, review drafts, crash and hang records) is readable by your account
  only from the moment it's made (`desktop/core/src/private_file.rs`). Both apps claim `threadbear://` links (BrowserBear's
  Open thread pill), so install-app.sh makes the GPUI app the one macOS opens
  them with (`--keep-links` leaves them where they are), and
  `desktop/scripts/thread-links.sh swift` gives them back to the Swift app.
- **Rust, only if you start using the new app** (the Swift app's Start
  using the new app, which starts a thread that runs
  `desktop/scripts/switch-from-swift.sh`; that thread is an agent on your
  own login, so it uses your Claude or Codex tokens like any other thread):
  the new app is built on your Mac from your checkout's `main`, so if there's no `cargo`
  it installs Rust first, with rustup's own installer from
  `https://sh.rustup.rs` (the minimal profile, about 1 GB with the crates
  the build fetches, in `~/.rustup` and `~/.cargo`; it doesn't touch your
  shell's startup files). The build runs at background priority, takes
  20 to 40 minutes the first time (31 on a test Mac with no Rust, 15 Nov
  2026), and keeps about 2.3 GB in
  `~/Library/Caches/Threadbear/update-desktop`, which its updates reuse. It
  checks there's room for all that before it starts. Its
  output is in that thread. `rustup self uninstall` takes Rust off again.
- **The GPUI app's web runtime, only if you install it** (its Install web
  runtime button, or Settings > General > Web runtime; nothing is fetched
  until you press one): Chromium, as CEF's official minimal build 156.0.26,
  downloaded once from Spotify's CEF builds (135 MB, checked against the
  size and hashes pinned in `desktop/core/src/web_runtime.rs` before
  anything is unpacked), into
  `~/Library/Application Support/Threadbear/web-runtime/` (about 330 MB):
  the framework and five small "Threadbear Helper" apps beside it, copies
  of the GPUI app's own `threadbear-web-helper`, in `Threadbear
  Web.bundle` in a folder named for the build; `profile/`, Chromium's own
  folder, where the web panels' sign-ins and site storage are kept between
  launches (its cookies aren't locked with a Keychain key, as Chromium
  would otherwise ask the Keychain for one: like the Swift app's WebKit
  storage, they're protected by your account's file permissions); and
  `web-runtime.log`, Chromium's warnings. The download goes through
  `download/` and is deleted once it's unpacked. Chromium runs inside the
  GPUI app's own process, started the first time something needs it, and
  its helpers as child processes of the app (its renderers, GPU and network
  processes), all stopping when the app quits. Its own process sandbox is
  off for now, as it only covers a runtime inside the app's bundle
  (`desktop/web/src/mac/host.rs`). Removing the `web-runtime` folder
  uninstalls it. The pictures it draws of ```` ```mermaid ```` and
  ```` ```html ```` blocks go in `~/Library/Caches/Threadbear/rich`, the
  same files, under the same names, as the Mac app's (below), so a block
  either app has drawn shows straight away in the other. Diagrams use the
  Pele bundled with the app, as the Mac app's do.
- **A LaunchAgent:** `~/Library/LaunchAgents/com.mikerosoft.threadbear.runner.plist`,
  which keeps the runner going while you're logged in. A runner on a Linux
  server (INSTALL.md, section 6) has a systemd user service in its place,
  `~/.config/systemd/user/com.mikerosoft.threadbear.runner.service`, and no
  apps; it converts pictures with ImageMagick and rsvg-convert, and reads
  the account's full name from `getent passwd` rather than `id -F`.
- **A one-shot update job:** when the runner's LaunchAgent or
  Threadbear Runner.app is behind main and you press Update it in the
  Updates panel (or the `selfReinstall` experiment is on), the runner
  writes `<data folder>/runner/reinstall/<label>.reinstall.plist` and
  loads it with `launchctl bootstrap` (it isn't in `~/Library/LaunchAgents`,
  so it never starts at login). It runs `runner/scripts/install-runner.sh
  --stage` from your clone once, which rebuilds Threadbear Runner.app and
  rewrites the runner's own plist and launch.mjs without stopping
  anything (they take over at your next login), logging to
  `<data folder>/runner/reinstall.log`, and is left loaded but stopped
  until the next one replaces it. On Linux
  it's a transient `systemd-run --user` unit instead (`runner/src/reinstall.ts`).
- **Commands:** `~/.local/bin/threadbear`, a link into your clone, and
  `~/.local/bin/tb`, a three-line script that runs the `tb` of the runner
  release this Mac runs (`runner/scripts/link-tb.sh`; it leaves a `tb` that
  isn't its own alone, and `install-runner.sh --uninstall` removes it).
- **Shells, when you open the Terminal (⌘J):** the app starts your login
  shell (`$SHELL`, else zsh) in a pseudo-terminal, one per thread you open
  it on, in that thread's folder. They're its own child processes: a
  thread's shell stops when the thread is archived or deleted, and all of
  them stop when the app quits (`app/Sources/Threadbear/Views/TerminalPanel.swift`).
  The GPUI app does the same (`desktop/gpui/src/terminal.rs`), starting it
  as `/usr/bin/env -u THREADBEAR_THREAD_ID ... $SHELL -l` so it never
  inherits a thread's id, with a reader thread per shell; a program in it
  can put text on the clipboard (OSC 52) but not read it. Clicking a Terminal
  file link reads the OS hostname to recognize a link to this same machine;
  it does not look it up on the network. Links go through the usual open gate.
- **The Mac’s text services:** the GPUI app keeps the current selected plain
  words in memory for AppKit’s Services menu and discards that snapshot when
  the window closes. Choosing Look Up, Translate, Writing Tools, Share or a
  Service hands those words to that system feature or the service you picked.
  Passwords, revealed secret fields and one-time-code fields are excluded. A
  returned edit is checked against the same field, selection and original words.
- **Display preferences:** the GPUI Mac app reads the system appearance,
  accent colour, Reduce Motion, Increase Contrast and 12/24-hour clock
  preference to draw its interface. These readings stay on this Mac.
- **Files:** the data folder `~/Library/Application Support/Threadbear`
  (threads, settings, `secrets/`, runner releases, the pinned release key
  `upstream-signers`, the Mac app's `app-drafts.json` and the GPUI app's
  `desktop-drafts.json`, what's typed but not sent in each message box, so
  a quit or relaunch doesn't lose it, and
  `sync-sent.json`, hashes of what's already in your
  Convex mirror so a restart sends only what changed, and
  `shared-pools.json`, the last pools your Convex backend had, which every
  runner shares, so one starts with them while the backend can't be reached,
  and `shortcuts.json`, the keyboard shortcuts you've changed in Settings >
  Keyboard, which the app reads and writes and never sends anywhere,
  `schedule-runs/`, schedule runs your Convex backend hasn't been told
  of yet, a file each, kept only until it has, `activity/`, the activity
  log, only while Keep an activity log is on in Settings > General (what
  you click, open, choose and send in the app, never what you type; a file
  a day, each deleted after 30 days, left out of Time Machine and never
  sent anywhere; the Mac app's `ActivityRecorder.swift` and the GPUI
  app's `desktop/gpui/src/activity.rs` write the same files), and
  with the standing instructions experiment on, `instructions.md`, which every
  agent is given, and `instructions.sig`, which says Settings saved it). In `secrets/`, `asked/` holds the answers you
  type into an agent's secret card, one owner-only file each with a small
  script beside it that prints it for `sudo -A`, removed after 24 hours,
  and `secret-box.key` is the key your phone seals those answers to;
  `made-deploy-keys` lists, by name, the deploy keys this Mac made (setup's
  and the Convex panel's), so `tb runner rotate-owner` can tell them from
  others;
  `convex-key` is this Mac's key for your Convex backend (the deployment's
  `RUNNER_KEY` on your first Mac, a runner key of its own on any other);
  `~/Library/Caches/Threadbear/update`;
  the GPUI app's `threadbear-paste-*` folders under the user's temporary
  folder (0700, with picture files owner-only), holding copies of dropped or pasted
  pictures until the runner imports them, then removed. A promise's partial
  copies and source folder are removed if receipt is cancelled or times out,
  even if the source app never replies. On macOS the app
  reads Photos' clipboard image data and promised files itself, while it has
  access, rather than asking the runner to open a Photos library path;
  if the app quits while a picture is loading, or crashes or is forced to quit,
  private temporary copies can remain.
  Another live app instance can own folders with the same prefix, so launching
  the app does not remove folders by name;
  `~/Library/Caches/Threadbear/drags` (a copy of a video you drag out of the
  side pane, so what you drop it on gets the file you were watching; a
  clone that takes no space where the disk can make one, cleared after a
  day);
  `~/Library/Caches/Threadbear/previews` (private, read-only snapshots of
  Office and iWork documents and PDF link hovers, so Quick Look reads the file the open gate
  checked; removed after the thumbnail is made, with interrupted copies
  cleared after a day when another preview is made);
  `~/Library/Caches/Threadbear/opened` (only for a file on a disk with no
  file references, like ExFAT or a network share), and on Windows and Linux
  `%LOCALAPPDATA%\Threadbear\opened` and `~/.cache/threadbear/opened`
  (private, read-only copies of documents and programs you open from a thread, so the app that opens one gets the file the open gate
  checked; cleared after a day when another is opened);
  `~/Library/Caches/Threadbear/rich` (pictures of the ```` ```mermaid ```` and
  ```` ```html ```` blocks in replies, and each one's page for the side pane,
  newest 900 files kept). They're drawn on this Mac in web views that load
  nothing from the network: the diagram library, [Pele](https://pele.run/),
  is bundled with the app (`Resources/Rich/pele.js`, MIT), and a block's
  page runs no scripts;
  `~/Library/Logs/threadbear-runner.log` and `threadbear-update.log`;
  `~/Library/Logs/Threadbear/hangs` (the last 10 times the app froze: if its
  main thread is stuck for 4 seconds it runs macOS's `sample` on itself, in
  a sandbox, and notes the main thread's priority, the Mac's load average
  and how long since the last keyboard or mouse input (just how long, never
  what); nothing else ever reads these). The installed GPUI app keeps its
  own the same way in `hangs/desktop` there (`desktop/gpui/src/hang_watch.rs`),
  and its own log in `desktop.log` there (the one before it in `.log.1`
  once that passes 2 MB): when the connection to the runner went and came
  back, requests the runner turned down or didn't answer, the runner's
  notices, and messages held while it restarted, by thread id and never
  their words (`desktop/client/src/log.rs`),
  and its last 10 panics in `~/Library/Logs/Threadbear/crashes/desktop`
  (the message with anything in quotes and any paths taken out, the file and
  line in Threadbear's code, and the names of the functions it was in), with
  `crash-reports-seen.json`, the names of macOS's own reports of its crashes
  (`~/Library/Logs/DiagnosticReports/threadbear-gpui-*.ips`) it has looked
  at: each launch reads the new ones of its own for the exception and the
  crashed thread's function names, and nothing else of them
  (`desktop/gpui/src/crash_reporting.rs`); and `~/ThreadbearThreads`, the default
  folder for new threads. A folder you open from a link in the side pane
  is listed, and watched for changes only while it's showing. On Windows,
  a picture that fails to load is retried after a second while it is visible,
  backing off to once a minute if it keeps failing,
  using the same local-file guard as its first attempt. macOS may
  ask for permission the first time that's somewhere like Documents. The runner also runs `vm_stat` and `sw_vers` on a Mac, or reads `/proc/meminfo` and `/etc/os-release` on Linux, for the memory and system figures in the website's Runners view and the Mac app's runner details (`runner/src/runner-stats.ts`), every 5 minutes and while either is open. It also runs `ps`, and `sample` (in a
  sandbox, through `sandbox-exec`) on a thread's own CLI, when a turn has been quiet for a minute,
  to tell a CLI frozen on a macOS prompt from a long job. The sample is a
  temp file, deleted straight after. Taking over from a draining runner
  older than 5 Nov 2026, it runs `lsof` on that runner's pid once, to check
  the connection it's about to send the token over is really that runner's.
  `mac-screen.json` in the data folder
  remembers what it's said about dialogs on the screen (below).

## What runs in the background

- **Landing work** (`runner/src/worktrees.ts`): `tb land` keeps an empty
  `threadbear-land.lock` in the repo's common git directory. It runs
  macOS's `lockf` (Linux's `flock`) with a small Node child to hold an OS
  lock from before rebasing until the check and fast-forward finish.
  Another landing waits; exiting, including a crash, releases the lock.
  Beside it, `threadbear-land-times.log` records how long each landing's
  check took (branch, commit, step times, no output), cut back at 1 MiB.
  In a repo with a GitHub workflow marked `# tb land: hold while red`
  (this one's `desktop.yml`), it runs your `gh` to ask GitHub how that
  workflow's last runs on main went, when the landing changes files it
  checks (`runner/src/land-gate.ts`). Nothing of the branch is sent.
  A landing waiting for the lock leaves a small JSON file in
  `threadbear-land-queue/` there (branch, worktree, commits, process id),
  removed when it's done, and the lock's holder keeps
  `threadbear-land-running.json` (what it's checking, since when, its
  process id and the queue entry ids) while its check runs. The waiting
  status checks whether that process is still alive.
  `threadbear-land-done/` there keeps, for a week, what
  landed for a landing whose `tb` was stopped before it heard.
- **The runner** listens on `127.0.0.1:8797` only, and needs a token
  (`runner/src/config.ts`). It starts the official `claude` and `codex`
  CLIs for your threads. Each thread's CLI gets a key of its own in its
  environment (`THREADBEAR_THREAD_KEY`), never the token. When something
  connects, the runner runs `lsof` and `ps` on that one connection to see
  which process it is and whether it's under a thread's CLI
  (`runner/src/peer.ts`, docs/protocol.md "Who's really calling").
- **A pinned file being shown** (`desktop/gpui/src/highlights.rs`): if its
  Highlights request fails, the app retries after 1 second, then 2, then 4,
  up to 5 seconds between tries while you're looking at that thread. It
  stops retrying when you leave or the request goes away.
- **When OpenCode, Cursor, Antigravity or Grok's CLI is installed and logged in** it also starts the
  `opencode acp`, Cursor's `agent acp`, Antigravity's `agy acp` and `grok agent --no-leader stdio` CLIs for threads on them, runs each
  with `--version` when the runner starts, and runs its own updater
  (`opencode upgrade`, `agent update`, `agy update`, `grok update`) only when you press Update in the app, and each
  live thread on one has a listener on `127.0.0.1` on a port the system picks,
  serving that thread's Threadbear tools, needing a random token made for it.
  Antigravity runs with `--process-per-session`, default customizations disabled
  and its own `~/.gemini/threadbear-acp` profile. Before each start, Threadbear
  writes that profile's `settings.json` (0600) with strict tool permissions;
  terminal Antigravity settings are left alone. The runner reads the CLI's
  authenticated `agy -p '/usage' --output-format json` response when it starts
  and every two minutes thereafter, to show each model group's remaining
  five-hour and weekly quota and its reset time in the Usage panel. If the
  usage command fails, the runner keeps the previous reading and retries
  after five minutes. The official CLI keeps its own
  conversations and logs in this profile, shares your Google login through its
  keyring, and may run its own automatic updater.
  Grok is started with `--plugin-dir <data dir>/grok-guard/threadbear-<random>`:
  a folder the runner makes for each start (and removes after a week),
  holding a PreToolUse hook that runs `guard-ask.mjs` (`guard-deny.mjs` for a
  small job) from `grok-guard` with the runner's own node before each of
  Grok's tool calls, so they come to you first, and a UserPromptSubmit hook
  (`seen.mjs`, which does nothing) whose running Grok reports, so a thread
  whose plugin didn't load is stopped. The guard reads
  `~/.grok/trusted_folders.toml` (`runner/src/adapters/acp/grok-guard.ts`).
- **New installs start threads on Auto.** On Auto, Claude runs with its
  safety check approving or blocking each action, and Codex asks before
  edits. An install set up before 9 Nov 2026 keeps starting threads on
  full access (Claude with `bypassPermissions`, Codex with
  `danger-full-access`). `"defaults": { "permissionMode": ... }` in
  `runner.json` (`"full"`, `"auto"` or `"ask"`) sets it, and each thread
  can pick its own. The threads the runner starts by itself (bringing in
  Mike's releases, fixing a failed update to main and rebuilding your
  changes to the old Mac app, all below, and a note about this Mac) start on that default too
  (`runner/src/own-threads.ts`); on Ask, or Codex's Auto, what they can't
  do without a yes waits on a card for you.
- **Your phone and browser can drive the Mac.** A paired iPhone or a
  signed-in browser can start threads in any folder, send messages and
  answer approvals, through your Convex deployment (`runner/src/sync.ts`).
  Those threads start on your default mode like any other (full access on
  an older install), and can be switched to full access from there, so
  treat a pairing like a login to the Mac, and so is admin access to your
  Convex deployment.
  Pairings last 90 days unless set otherwise, at most 365
  (`convex/tokens.ts`); Revoke in Settings › Phone & browser ends one.
- **Following your main** (`runner/src/update.ts`, `app/Sources/Threadbear/AppUpdate.swift`):
  the runner and the app watch your local `main`, and look again every 5
  minutes. Within seconds of it changing, they rebuild themselves from it
  and redeploy your backend, so whatever reaches your `main` runs, with no
  signature check; only Mike's release tags are signed (below). Turn it
  off for both with `followMain: false` in `runner.json` (ask any thread
  to; it left Settings on 2 Nov). Around each step of the runner's build
  it reads macOS's sleep count (`pmset -g stats`, which changes nothing),
  so a step that failed while the Mac slept is tried again later (up to
  three times for the same commit) rather than taken as a broken main.
  When the runner can't build your main or deploy your backend, it starts
  a thread by itself, on your default mode with your own Claude or Codex
  login, in the release's checkout (`runner/src/fix-update.ts`). That
  agent reads the output, fixes the cause, lands the fix on your `main`,
  watches the next build and archives itself once it goes through, so you
  only hear about it when it needs you (including a step its mode asks
  you about). A later failure goes to the same thread.
  `followMain: false` turns this off with the rest.
  The GPUI app, once installed with `desktop/scripts/install-app.sh`,
  follows the `main` of the checkout it was installed from in the same way
  (`desktop/gpui/src/app_update.rs`): it reads main's `desktop/` tree with
  `git rev-parse` 20 seconds after it opens, every 5 minutes and within
  seconds of main changing. When that differs from what it runs, it waits
  until that tree has stayed the same for ten minutes, then runs
  `stage-update.sh` from its own bundle at background priority
  (`desktop/scripts/stage-update.sh`). That clones the checkout into
  `~/Library/Caches/Threadbear/update-desktop`, and with `updateBuildHosts` in
  `runner.json` (never `checkHosts`), copies the clone's files (not its history) with rsync over
  ssh to the first of them that's a Mac, answers and is free, builds there under
  `~/.cache/threadbear-check/gpui` and copies the two binaries back with scp
  (`desktop/scripts/remote.sh`). Remote commands and performance tools keep
  `~/.cache/threadbear-perf.lock` and `~/.cache/threadbear-check/lock` on the
  host while they run, waiting for other builds, checks and measurements.
  Real-input test tools read process names with `ps` and, on macOS,
  executable paths through system Python's `ctypes` and `libproc`. They use
  those names to refuse input while an ffmpeg encoder is running.
  Automatic update builds try both locks without waiting, and leave a host
  with live measurement waiters alone. A busy host makes the app try again
  at a later look, reading the latest main then; a build already running
  finishes with both locks held. The first has a note beside it
  (`threadbear-perf.lock.holder`: its pid, when
  it took the lock and what it's running) so a waiting run can say who it's
  waiting for. The holder deletes it when it finishes. Each waiting run keeps
  a file in `threadbear-perf.lock.waiting` until it gets the lock, so the
  others can say how many are queued ahead. An updater also checks the
  process start time, so a dead waiter's note whose pid has been reused
  cannot keep deferring updates. A deferred attempt removes its own helper
  folder on the host.
  Temporary wrappers under the run's temp folder background Cargo and Swift
  builds and are removed when the run ends. Performance runs register their
  process groups and start times in `~/.cache/threadbear-check/perf-children-*`
  until cleanup has stopped them. Registered processes also inherit an unlocked
  descriptor (197) for the registry's state file. Cleanup matches its device
  and inode through `lsof` on macOS or `/proc` on Linux to find terminal shells
  that outlived their app. It reads descriptor metadata, not process environments;
  command-line text does not count as ownership. Cleanup checks
  start times before signalling those processes and follows live ancestry for
  children that closed the descriptor. It repeats discovery until the lease's work
  stops, retaining both locks. A small sleeping process stays in each active
  group, keeping that group ID reserved even after its original
  process dies. Its PID and start time are recorded in `anchor-*` files in the
  same registry. It double-forks outside the worker's tree, holds no host lock
  or output pipe, and exits once its leader is gone and two snapshots find it
  alone. Before exiting it renames its record to `retired-*` under the
  registration gate, so reuse of that group number cannot block cleanup.
  Retirement records include the original leader start time; a new registration
  clears stale retirement and reuses an existing live holder when possible.
  It checks once a second, checking group membership every two seconds after the leader goes. It also exits if the reaper dies, with
  a start-time check every 30 seconds.
  Only a live matching anchor permits the final group kill; separate sessions
  need their descriptor or captured ancestry. The macOS descriptor probe avoids
  filesystem stats and has a two-second timeout. A failed probe still allows
  registered work to stop but prevents unlocking. Same-user processes that
  hide their descriptors cannot be attributed after losing their ancestry.
  Every descriptor scan must also find the reaper's own close-on-exec control
  descriptor before it can declare cleanup complete. If an anchor disappears
  while its group is still active, cleanup keeps the locks rather than guess
  who owns that group.
  A cleanup still blocked after 30 seconds
  records its process IDs in `~/.cache/threadbear-check/perf-cleanup.log`
  and keeps the locks until the work stops. With `remote.sh --perf`, the shared warm
  target is `~/.cache/threadbear-check/gpui/perf-target`, kept out of ordinary
  cache eviction; other builds keep their own target. Source/target `.in-use`
  markers are renewed while a remote run waits and works. With update build hosts set but none
  answering it waits and tries again later, with only check hosts set it
  builds nothing and says so, and with neither it builds in that cache
  folder here. The new app is put together and signed here as
  `~/Applications/.Threadbear GPUI.app.next` and goes in when the app quits
  or restarts, the old one kept as `.Threadbear GPUI.app.old` until the next
  launch. The app restarts onto it by itself once nothing's typed and
  nothing's open that a restart would close (a menu, a dialog, a drag, a
  Terminal shell running something, a web panel used in the last minute):
  straight away while you're in another app, and with the app in front
  once you haven't touched the Mac for five seconds (it asks macOS how
  long since the last key, click or pointer move, nothing more). With its
  window on screen the restart is a handover: the new app is opened beside
  the old one (`open -n`), and the two pass three small files (ready, go,
  done) through a folder named for the old app's process,
  `$TMPDIR/threadbear-handover-<pid>`, deleted once it's over. It writes what it did and the build's output to
  `~/Library/Logs/threadbear-desktop-update.log` (the one before it in
  `.log.1` once that passes 2 MB). `followMain: false` stops it too.
- **Idle benchmarks** (`features/tools/idle-perf.ts`), only when run explicitly:
  compile CPU counters, a window watcher and (for Swift references) an
  owned-PID activation helper into a temporary folder, removed at the end.
  A Swift reference checks its private executable path and build UUID before
  measurement and can activate that existing private app; it never launches
  the installed app. Every 250 ms during a sample, the watcher reads the foreground
  process, window bounds and stacking order, display sleep and console-session
  state. It rejects covered or inactive samples without sending Accessibility
  or automation requests to the app. Closing the benchmark's owner pipe stops
  the watcher. These helpers never run as part of the installed app.
- **Following GitHub on a second machine** (`runner/src/follow-origin.ts`):
  only with `followOrigin: true` in that machine's `runner.json`, which
  nothing sets for you. Every 5 minutes the runner runs `git fetch origin
  main` in its checkout (the only network call it adds, to whatever
  `origin` is), fast-forwards that checkout's `main` when it can, and builds
  and runs `origin/main`, with no signature check. It never resets or
  rewrites anything: a commit made only there stays, and `tb status` says so.
  `tb land` refuses in that repo. If `origin` is Mike's repo rather than
  your own, leave this off.
- **Convex heartbeat** (`runner/src/sync.ts`): with sync on, the runner
  tells your deployment it is online once a minute. Before the first
  successful heartbeat, a failed request is retried after 1 second,
  doubling up to a minute. Key refusals and rate limits wait a minute.
- **Schedule checks** (`runner/src/schedule-check.ts`): a schedule's
  check command, if it has one, runs in
  `/bin/sh` before each run, as you, for at most a minute (or up to five,
  if the schedule says). Each keeps a
  state file (and a note that a held check was told about, `<id>.held`) in `schedule-checks/` in Threadbear's data folder, and
  beside it what the check last printed (`<id>.<hash>.kept.json`, readable
  only by you) until a run carrying it has been sent, and, while a check
  runs, which runner process is running it (`<id>.running.json`).
- **Keeping the Mac awake** (`runner/src/keep-awake.ts`, on unless
  Settings > General > Sleep or `"keepAwake": false` in `runner.json`
  turns it off): while a thread is working and for 3
  minutes after, the runner runs macOS's `/usr/bin/caffeinate -i -w
  <runner pid>`, which stops idle sleep only (the display still sleeps
  and the screen still locks). While it does, it reads `pmset -g batt`
  every 2 minutes and lets go on battery below 15%.
- **Mike's releases** (`runner/src/upstream.ts`): every 6 hours it lists
  `upstream`'s `release/*` tags, fetches the newest few into a folder of
  their own (`<home>/runner/upstream-fetch`, deleted after each check),
  checks each with `ssh-keygen -Y verify` against the pinned key (the
  signature goes in a temp file under `$TMPDIR` for a moment), fetches
  upstream's `main` with them to check the tag's commit is on it, and
  copies the newest that passes into your checkout, as
  `refs/threadbear/upstream/`. A release's `scripts/release-signers` and
  `scripts/release-keys-revoked` can change the pinned keys
  (`<home>/upstream-signers`, `<home>/upstream-revoked`, and what's waiting
  in `<home>/upstream-keys.json`, changed by one runner at a time under
  `<home>/upstream-keys.lock`): a new key after a week, a revoked one at
  once (`runner/src/release-keys.ts`). It never changes your code by
  itself. Every 5 days, when there's one your copy doesn't have, it starts
  one thread (on your own Claude or Codex login, on your default mode) that
  works out the merge without checking it out (`scripts/merge-preview.sh`,
  in a throwaway repo under `$TMPDIR` it deletes), tells you what it brings
  and asks; it runs nothing from the release (no checks, installs or builds)
  until you say go, then merges, checks and lands
  (`runner/src/bring-in.ts`). A release Mike marks important starts one
  straight away. Settings › General › Updates from Mike, or
  `"releases": { "bringIn": 14 }` (or `"important"`, or `"off"`) in
  `runner.json`, changes it. It keeps what it last did in
  `runner/bring-in.json` in the data folder.
- **Your changes to the old Mac app** (`runner/src/swift-changes.ts`): a
  couple of minutes after the runner starts, then hourly, after each
  release check and when the new desktop app connects, it reads your
  checkout's git history (`git log`, nothing fetched or changed) for your
  own commits to `app/` and `dock/` that Mike's releases don't have, for
  the Updates panel's Not in the new app yet. The first time the new
  desktop app connects and there are some, it starts one thread (on your
  default mode) that asks before rebuilding them; never again after that.
  What it did and what you dismissed are in `runner/swift-changes.json` in
  the data folder. In Mike's own copy it finds nothing.
- **CLI updates** (`runner/src/updates/`): every hour it checks for new
  Claude Code and Codex versions and installs them. Claude Code is the one
  at `~/.local/bin/claude`, else the first `claude` on the runner's PATH
  (an npm or Homebrew install), unless `claudePath` in `runner.json` names
  another; its own `claude update` updates it. If you don't point it
  at your own Codex, it installs one into the data folder. It also runs
  any update commands you list under `cliUpdates.extra` in `runner.json`
  (none unless you add them), once a day each, and keeps when each last
  ran in `extra-updates.json` in the data folder.
  `THREADBEAR_CLI_UPDATES=off` stops all of this.
- **Small model calls** (`runner/src/models/`): thread titles, filing
  threads into projects (the librarian, every 5 minutes) and similar jobs
  send short excerpts of your threads through the selected Small jobs pool
  on your own Claude or Codex login. Claude uses `claude -p`; Codex uses
  a short-lived `codex app-server` with an ephemeral thread, agent tools,
  hooks and MCP servers disabled. The default pool remains Claude.
  It also asks for a few search words for each thread, and threads from
  before that get them in batches of 15 (title, first message and last
  reply), every 2 minutes until each has some, once.
  When a project's notes pass 12,000 characters, the librarian sends them
  the same way to be rewritten shorter, and keeps the old notes in the
  data folder's `project-notes/` (the last 5 for each project).
  Mike's publishing runner also sends commit messages to Opus through its
  Claude pool when preparing a daily release, to write the plain-language release notes.
  The input includes subjects and bodies of merged commits, including pull requests.
  If that call fails, the signed release still goes out without notes.
- **Dictation learning** (experiment, off by default): during the librarian's
  existing reviews, pending name corrections and up to 32 new user-message
  excerpts are sent on the same Small jobs pool. Private folders are
  excluded. No extra AI timer is installed. Confirmed rules use FluidVoice's
  opt-in local HTTP API at `127.0.0.1:47733` (health and dictionary endpoints
  only); Threadbear does not enable it. Vocabulary/evidence and sync
  provenance are kept in `dictation-learning.json`, per-write backups in
  `dictation-backups/`, a readable `dictation-vocabulary.html`, and an active writer uses `dictation-sync.lock`, all
  under the runner data folder. These files stay on the Mac and are written
  with user-only permissions. Threadbear never edits FluidVoice preference
  files, records audio, or changes its models. `tb dictation` lists the
  provenance and supports confirm/reject/undo. The API is not transactional:
  detected concurrent edits stop syncing and undo never restores a backup
  over a changed dictionary. A final read/write race on the same word cannot
  be excluded by this version of FluidVoice's API.
- **Housekeeping** (`runner/src/housekeeping.ts`): trims logs, deletes
  week-old copies of pictures pasted into drafts (a sent message keeps its
  own copy) and deleted threads after 30 days in the trash. Archived
  threads keep their pictures unless you set `"archivedMediaDays": <days>`
  in `runner.json`.
- **Moving threads** (`runner/src/moves.ts`, only with the Convex
  backend): watches your Convex deployment for threads you've
  moved to or from this machine. One moving away is packed (its folder,
  its Claude transcript, its worktree's git work), sealed to the other
  machine's key, uploaded in pieces and deleted from the deployment once
  it lands; this machine keeps its old copy in `moved/` in the data folder
  for a week. One arriving is unpacked in `moves/` first, and may make a
  worktree for it, write its transcript into a login's Claude folder, and
  `git clone` its repo from `origin` if this machine has no copy.
- **Presence** (`runner/src/presence.ts`): reads how long the keyboard and
  mouse have been idle (`ioreg`), so your phone knows whether you're at
  the Mac.
- **Dialogs on the screen** (`runner/src/mac-screen.ts`): every 2 minutes it
  runs `osascript` to count the windows of macOS's UserNotificationCenter, so
  it can tell you when a dialog has been left waiting. It sees how many, not
  what they say. `THREADBEAR_MAC_SCREEN=off` stops it.
- **Patches** (`.threadbear/patches/`): code from a folder runs only after
  you trust that folder (`runner/src/patch-trust.ts`). A folder's Claude
  Code hooks, other commands, `env` settings and (in Ask and Auto threads)
  permission rules in its `.claude/settings*.json`, its `.mcp.json`
  servers, and hooks in its `.claude/agents`, `skills` and `commands`, are
  held back the same way (`runner/src/claude-trust.ts`): the runner reads
  those files and the scripts they reach to hash them, runs `git ls-files`
  in the folder to find skills in folders under it, and keeps what you
  trusted in the same `patch-trust.json`. Beside it,
  `patch-trust-unvouched.json` lists worktrees a thread moved from another
  Mac changed the patches or Claude settings of, which Threadbear's own
  checkout's standing trust doesn't reach.
- **Menus on macOS 27.2** (`app/Sources/Threadbear/DragSpace.swift`): every
  5 seconds, and before a button opens a menu, the app asks the window
  server which Spaces its own windows are on, and takes them off the drag
  Space a window drag can leave them on, which hides their menus. A window
  filed under another display's Space than the one it's on (after a
  restart in the background) is put on its own display's. These are
  private window server calls, and they only touch the app's own windows.

## What it reads

- When you click a picture panel to open Simulator, the GPUI app looks up
  Apple's Simulator and runs `/usr/bin/codesign --verify --strict` with its
  Apple signature and bundle-id requirement before opening it. This runs
  off the main thread and does not launch an app with a copied bundle id.
- Whether `~/.local/bin/claude` or a `claude` on the runner's PATH is an
  executable file, following symlinks, to find native, npm and Homebrew
  installs. Only absolute PATH entries are used. An explicit `claudePath`
  or `THREADBEAR_CLAUDE_PATH` takes precedence (`runner/src/config.ts`).
- From your Claude, Codex and Antigravity logins: which account each is (whether
  `oauthAccount` is present and the email in `~/.claude.json`), a few
  settings, and the token counts in your session transcripts (including
  Antigravity's `~/.gemini/threadbear-acp/brain` and `~/.gemini/antigravity/brain`
  `transcript.jsonl` logs), so it can
  show how much room and model usage each login has (`runner/src/accounts.ts`,
  `runner/src/token-tally.ts`; `THREADBEAR_TOKEN_TALLY=off` stops the
  counting). A `.claude.json` with no `oauthAccount` (a signed-out CLI) is
  skipped. It never reads or copies login tokens or the Keychain.
- Whether `~/.opencode/bin/opencode`, an
  `opencode` or `cursor-agent` on your PATH, `~/.local/bin/cursor-agent` and
  `~/.local/bin/agent`, `~/.local/bin/agy` and `agy` on PATH exist and where they really lead, and whether
  `~/.cursor/cli-config.json` exists (never opened). OpenCode itself reads
  `~/.config/opencode` and, as it does anywhere, your `~/.claude/skills`; a
  folder's own OpenCode config and plugins are turned off.
- Whether `~/.local/bin/grok`, `~/.grok/bin/grok` or a `grok` on your PATH
  exists and where it really leads, and whether `~/.grok/auth.json` exists
  (never opened). Grok itself reads `~/.grok`, and as it does anywhere your
  `~/.claude` settings, hooks, skills and `CLAUDE.md`; its threads run your
  own Grok and Claude hooks.
- Token Stats' files, if you have that app, and any logins you've added
  under `accounts` in its data folder (`claude-1`, `codex-1`...).
- Your first name, from your Mac account's full name (`id -F`), so its
  agents know what to call you (`runner/src/user-name.ts`). It stays in
  the instructions your own threads get.
- Whether it has Full Disk Access, by opening macOS's permissions database
  (`~/Library/Application Support/com.apple.TCC/TCC.db`) and closing it
  again. It never reads it. Without the access macOS refuses, with no prompt.
- Whether `Threadbear.app` is in `/Applications` or `~/Applications`, as a Mac
  without it is probably one nobody sits at.
- The GPUI app, the first time it opens on the data folder: the Mac app's
  own settings (`defaults export com.mikerosoft.threadbear`) and its unsent
  drafts (`app-drafts.json`), to fill in its own files where they have
  nothing yet (`desktop/gpui/src/swift_import.rs`). Once: `swiftImport` in
  `desktop-settings.json` says when, and neither is read again.
- The `.env*` files in the folders your threads work in (the folder, the
  folders directly inside it, and up to its repo's root; not `.env.example`
  and the like, your home folder or external drives), and everything in its
  own `secrets/` folder, to know what to take out of text before it goes to
  your Convex deployment (`runner/src/secret-values.ts`). Looked at when a
  folder first turns up, when a thread has just touched a file of secrets
  (including a `.env` in a folder of its choosing), and otherwise at most
  every 5 minutes. Kept in memory, never logged, written down or sent anywhere.

## Who it talks to

| Service | Whose | What goes there |
|---|---|---|
| A browser picture's URL | the site you drag from | When a picture dropped on the GPUI composer offers only an HTTP or HTTPS URL, the app downloads it directly without browser cookies, credentials or a proxy (30-second timeout, at most 25 MB). Only public internet addresses outside this Mac and its directly connected networks are used, including after DNS lookups and redirects. It is staged privately until the runner imports it. |
| Your Convex deployment | yours | Thread titles and status, all message text (each message cut at 8,000 characters), one line per tool call, the line a thread writes when its login runs out and it moves to another or waits (your other machines, your phone and your signed-in website are given those, never a shared page), projects, schedules, your logins' emails and usage, whether you're at the Mac, whether this machine is low on memory or disk, and the pictures you paste into a message, up to 10 MB each, so your own website can show them. Those go up as they are, in your deployment's file storage: unlike text, nothing can scrub a secret out of a picture, so a screenshot of something sensitive goes too. `"sync": { "pastedPictures": false }` in `runner.json` keeps them on this Mac. While someone has the website's Runners view open, this machine's CPU, memory and disk use, its processor model, operating system and time since it started, every 10 seconds; with nobody looking, none of that is sent. Photos you send from the phone, and pictures you send from the Mac app to a thread on another of your Macs, deleted once that Mac has fetched them. Pictures and videos agents put in their replies or pin, at most 10 MB each, for the phone to show. Other images only for threads you share by link. Other tool output and files stay on the Mac, unless you move a thread to another of your machines: then the whole thread, sealed so only that machine can open it, goes through for as long as the move takes. Text has known secrets taken out first: see below. |
| Convex (the Convex panel) | yours | Only for a thread in a Convex project, when its Convex panel opens: the runner's Convex CLI asks api.convex.dev for the project's deployments and a deploy key, the runner asks the deployment whether a kept key still works (`/api/check_admin_key`), and the panel loads Convex's embedded dashboard (dashboard-embedded.convex.dev) with that key. Sign in to Convex goes to auth.convex.dev. (`runner/src/convex-keys.ts`) |
| Your other Macs, over ssh | yours | Only when you run `tb runner add <name> --ssh <host>` or `tb runner check --ssh <host>` on your first Mac: it reads that Mac's Threadbear `runner.json`, writes its id and the deployment's address there if it hasn't them, writes its new key into that Mac's `secrets/convex-key`, and looks whether that Mac has a deploy key, Convex panel keys or a Convex login (names only, never a key), through your own ssh setup with agent and port forwarding off (`runner/src/runner-keys.ts`). `tb runner audit` asks this Mac's runner for its threads' last seqs and your deployment for what the main key made. `tb runner rotate-owner` sets env vars on your deployment with your deploy key, and, if you give it a Convex team access token for that run (`CONVEX_TEAM_TOKEN`, never kept), asks api.convex.dev for the deployment's deploy keys (their names and dates) before it rotates. |
| Your update build hosts, over ssh | yours | Only from the installed GPUI app, when `runner.json` has `updateBuildHosts` and main's `desktop/` has changed: a copy of your main's files to build it from, rsynced to `~/.cache/threadbear-check/gpui` on the first one that's a Mac and answers, and the two built binaries copied back (`desktop/scripts/stage-update.sh`) |
| GitHub | Mike's repo | Release tags fetched every 6 hours; the fork at setup; from `tb land`, through your `gh`, a marked workflow's recent runs on main |
| cef-builds.spotifycdn.com | Spotify (CEF's official builds) | The installed Mac runner, only while a web runtime is installed, reads `/index.json` once a day, a minute after starting if due, to warn when this release's CEF pin is over 14 days behind stable (or checks fail for 3 days). Dev runners/tests do not poll; `THREADBEAR_CLI_UPDATES=off` disables it too. It sends no user content and stores the check in `<home>/runner/web-runtime-check.json`. From the GPUI app, only when you press Install web runtime: one download of the pinned build (135 MB), which nothing is sent with. Threadbear will publish its own signed copy later. Chromium itself then goes online only for the pages the GPUI app's web panels show; its own background requests are off (`--disable-background-networking`), and an agent's html and diagrams reach nothing (`desktop/web/src/mac/sealed.rs`). |
| downloads.claude.ai, registry.npmjs.org | Anthropic, npm | CLI version checks and installs; `npm ci` |
| Anthropic, OpenAI | yours | Your threads, through the official CLIs on your own logins. With the `cardReviewer` experiment on (off by default), an approval card in a thread on Auto, with the thread's first and latest messages, goes to Opus through the same CLI so it can decide in your place. Unless you turn off Settings > General > Code review (`"labReview": false`), a thread's code change, with your message and the agent's reply, goes to your other provider's CLI as a review thread, as if you'd started one (or a fresh session of the same provider, with no other login). After a turn fails because the API couldn't be reached, the runner itself opens (and straight away closes) a connection to api.anthropic.com or chatgpt.com on port 443, at most once a minute, until one opens and the thread carries on. Nothing is sent over it (`runner/src/net-probe.ts`). |
| OpenCode's Zen (opencode.ai), models.dev, and whichever providers you've logged it into | theirs | Only with a thread on OpenCode: that thread's prompts and tool output, through the official CLI, and small jobs' text when a pool of only OpenCode logins is picked for them in Settings |
| Cursor (api2.cursor.sh) | theirs | Only with a thread on Cursor: the same, on your own login |
| Google Antigravity (daily-cloudcode-pa.googleapis.com and its Google services) | theirs | Only with an Antigravity thread: prompts, files and tool output through the official `agy` CLI on your Google login. The runner probes that API host to resume after a network failure |
| xAI (cli-chat-proxy.grok.com and Grok's other services) | theirs | Only with a thread on Grok: the same, on your own login, and small jobs' text when a pool of only Grok logins is picked for them in Settings. After a Grok turn fails because the API couldn't be reached, the runner opens (and closes) a connection to cli-chat-proxy.grok.com as it does for the others |
| Mike's push relay | Mike's | Only when a paired iPhone or Android phone gets a notification (an Android phone's goes on to Google's Firebase Cloud Messaging, from the relay). It's sent from your Convex deployment, not the Mac. The text is encrypted for the phone; the relay sees the device token and thread id (`convex/push.ts`, `docs/push-relay.md`). The first time, your deployment registers with it, giving its own address; the relay keeps that address and checks it by posting a one-time code back to your deployment's `/relay/verify` (`convex/http.ts`). |
| A Connectors gateway | whoever runs it | Only if one is set in `runner.json` or `~/.claude.json`. Its `/health` every few minutes (and once more at the end of a turn where a call to one of its services failed, to see if it needs signing in), and for a project with a Notion page, a Notion read or two every 5 minutes for its task board (`runner/src/notion-tasks.ts`), signed with the header the `headersHelper` command in that `connectors` entry prints, which it runs for each read |
| Sentry | Mike's | Nothing from your copy. Only a copy whose `origin` is Mike's own repo reports errors or uploads the app's debug symbols (`runner/src/sentry.ts`, `app/Sources/Threadbear/CrashReporting.swift`, `app/build-app.sh`). The installed GPUI app of Mike's repo, on the real data folder, sends its panics, crashes and freezes of 15 seconds or more, each as one POST to Sentry's endpoint with the function names and nothing typed or opened (`desktop/core/src/crash_report.rs`, `desktop/gpui/src/crash_reporting.rs`); it uploads no symbols. The App Store iPhone app sends anonymous crash reports. |

An HTML file opened in the side pane (a mockup or report an agent made,
a page in a project) talks to nothing. It loads through the app's own
`threadbear-preview:` scheme, which serves only that page and the
styles, pictures, fonts and media its markup names in its folder:
never another page, a script file, SVG, a dotfile, a symlink or a file
outside it. Its web view
blocks every other load (a WebKit content rule list, which WebKit keeps
in its own store under `~/Library/WebKit`), sends any connection it would
still make to a closed port on this Mac (127.0.0.1:9) so no name is
looked up, runs none of the page's scripts (unless you choose Run them
over that page, which turns them on for that version of the file only,
remembered by its SHA-256 in the app's settings), has WebRTC off, and doesn't
follow links away from it, submit
forms, open windows or download
(`app/Sources/Threadbear/Views/LocalPreviewSchemeHandler.swift`,
`app/Sources/ThreadbearCore/Support/LocalPreviewSite.swift`).

On the Mac itself, a web link you click in the app first goes to
BrowserBear's socket (`~/Library/Application Support/BrowserBear/browserbear.sock`),
if you have BrowserBear, to ask whether an agent's Chrome tab is already
on that page (`app/Sources/Threadbear/BrowserBear.swift`,
`desktop/gpui/src/agent_browser.rs`). Only the link goes there, and only a
web address.

When Google Chrome is your default browser and is running, a web link's
right-click menu reads Chrome's `Local State`
(`~/Library/Application Support/Google/Chrome/Local State`) for the
profiles with a window open, their names and account pictures, so it can
offer "Open in Chrome: <profile>". Choosing one runs
`/usr/bin/open -na "Google Chrome" --args --profile-directory=<profile> <link>`,
only ever for a web address (`app/Sources/Threadbear/Transcript/ChromeProfiles.swift`,
`desktop/gpui/src/open_gate.rs`). Nothing else of Chrome's is read.

The Browser panel also uses that private socket to list the pages agents
associate with threads, ask for a small still of each and bring a page's real
window to the front (`app/Sources/Threadbear/Views/AgentBrowserPanel.swift`,
`desktop/gpui/src/agent_browser.rs`), looking at `agent/tabs.json` and the
socket every 0.75 seconds while the app runs, and asking for a still every 3
seconds only while the panel is on show. A debug build run by a script never
reaches it unless `BROWSERBEAR_HOME` points somewhere (the specs use a
stand-in).
Threadbear does not read Chrome's cookie database or copy credentials, and
stills stay on this Mac, in memory, not sent to Convex. BrowserBear stores
thread/tab/profile associations in `panel-tabs.json` in its own folder (0600).

The agents' own browser (`browserbear ... --profile agent`) is Helium where it's
installed, else Google Chrome, with its own profile folder; the panel reads
`agent/tabs.json` in BrowserBear's folder for its pages. Any program on this Mac
could reach its local debugging port, so it holds only what you sign it in to.

Nothing else: no analytics, no ads, no tracking.

## Secrets and your Convex deployment

Before any text goes to your deployment, the runner takes out what it can
recognise (`runner/src/scrub.ts`): shapes of keys and tokens
(`runner/src/redaction.ts`) and the actual values in `.env` files and its own
`secrets/` folder. Your deployment does the shape check again before storing it
(`convex/redaction.ts`), so an older runner can't put a known shape there. Your
own copy on the runner keeps every word. If the check itself fails, that text
isn't sent, and `tb status` says so.

**It isn't a guarantee.** It catches shapes and values it knows, so a secret in
an unfamiliar format can get through, and it can't read pictures at all: any
picture that goes up (ones agents post or pin, and anything in a thread you
share) goes as it is. Scrubbing also can't undo a leak. A key that shows up in
a thread has already been to the AI provider, so rotate it.

**Full sync** starts off. It lets your phone, the website and your other machines
show each thread's tool output and diffs, not just its messages, even when the
machine that ran it is asleep or gone, so it only helps once there's something
other than this Mac to read them on. The main runner asks once, in a thread of its
own, when that happens: a phone or the website paired, or another machine added.
Your pick on its card sets it (the runner does that itself, not the thread's agent),
and it never asks again (`tb settings full on|off` sets it any time). An install with `sync.full` set either way is never asked or changed; a Linux
runner has whatever its own `runner.json` says. `"sync": { "full": false }` keeps tool output,
diffs and tool screenshots on that runner, and then nothing below happens. With it on, from then on (older tools aren't sent), that
runner also sends each finished tool's output, its full input, its diffs and the
reasoning before it to your deployment, after the same scrubbing, where they're
kept 30 days. This lets you read them from any device while the runner's off. It's
the same not-a-guarantee as above, over much more text. A tool whose command or file
can hold secrets (`.env` files, `env list`, key files: `runner/src/withhold.ts`) sends
nothing of itself, and a runner without an on-device model relies on these checks
alone, which `tb status` says. A tool's screenshots stay on the runner unless you tap
one on the website, which uploads that one for a day.

`runner/scripts/scrub-stored.mjs` runs today's rules over what's already stored,
and only when you run it. Convex backups and snapshot exports keep their copies.

There's also a silent on-device check, off unless `runner.json` has
`secretCheck: { enabled: true }`, on a Mac with Apple Intelligence
(`runner/src/secret-check.ts`). It's an experiment: it builds a small helper the
first time (`<data>/tools/secret-check/`), and on mains power, at background
priority, it passes a sample of tool output and pictures to Apple's on-device
model, and Apple's on-device text recognition for a picture. Nothing leaves the
Mac and it changes nothing that uploads. It keeps counts, and the thread and
sequence number of what it flagged, in `<data>/secret-check.json`. Never the text.
