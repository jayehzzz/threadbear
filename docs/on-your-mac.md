# What Threadbear does on your Mac

Everything Threadbear installs, runs in the background, reads, and talks to
over the network. It's here so you, or the agent installing it for you, can
check the code against it before running anything. If the code does
something that isn't on this list, treat that as a problem and say so.
File references are where to look.

[Stop the background runner and uninstall Threadbear](uninstall-mac.md),
even if you've already removed the app or the checkout.

Project coordinators were removed on 16 Dec 2026. A runner that had them may
still have `coordinators.json`, `coordinator-history.jsonl`,
`coordinator-tasks-moved.json`, a `coordinators/` folder and their hidden
helpers' thread folders in its data folder. Nothing uses, changes or deletes
them now, and they can be deleted.

The optional `taskWorkspace` experiment enables Project tasks too. It keeps
task changes and comments in `tasks.json` until Convex accepts them, or
locally for a standalone runner. Connected runners advertise the switch in
their heartbeat. Convex stores task history in `taskActivity`, including the
source thread id for agent changes. The signed-in website and phone can write
there while the runner sleeps. The librarian can send open task titles and
ids from relevant projects to its small model to match a thread to work.

The optional `taskReady` experiment uses the librarian’s strong model
when words in your latest message or a completed reply overlap a condition
in a task title. It sends that title and a bounded excerpt, including for
tasks without a project. The runner stores match explanations and dismissal
records locally in `tasks.json`. Every 30 seconds the existing task sync
timer clears expired suggestions. These hints stay out of Convex.

With the optional `projectTasks` experiment on (`runner/src/project-tasks-store.ts`),
each project's tasks and open questions are kept in `tasks.json` in the runner
data folder and, with sync on and a backend of API 122 or later, in your Convex
deployment's `projectTasks` table: the runner follows that table and sends its
changes there, checking every 30 seconds whether it can. The librarian's looks
(below) also send a project's open question titles to the small model. A `project-tasks.json` there is an older runner's
copy of Notion task boards, which nothing reads now: it can be deleted.

When your Convex deployment is connected, opening a local HTML preview in the
desktop app asks the local owner runner to upload that one file (UTF-8, up to 10 MB)
to your own Convex deployment's file storage, along with its title, SHA-256
digest, and a hash of its path (never the path itself). New uploads start as
**Private** so only a browser signed in to Threadbear can open them (using a
one-use HttpOnly ticket cookie via `POST /a/auth`); switching to **Anyone with
link** makes the URL public. No files beside the HTML are uploaded. Visiting
the link serves only the uploaded file in an opaque sandbox isolated from
Threadbear's sign-in, with background requests, subresources and forms blocked.
Removing the web copy deletes the row and its stored file.

The Live pages list is this Mac's own record, `live-pages.json` in the runner's
data folder: the path of each HTML page an agent showed in a reply or pinned,
or that you opened in the side pane, the title the agent gave it, which threads
it came up in and how many times you opened it. None of that is uploaded: the
path, the threads and the count stay on this Mac. To show each page's link the
owner runner reads the list of your web copies from your own deployment
(`sync:artifactsList`: link, title, visibility, size and the hash of the path)
when it starts and when the list is refreshed. If the local file is missing,
opening the page asks the runner for that page alone (`sync:artifactPreview`).
The viewer keeps the HTML in memory and runs it as a single file without
network access.

The quilt's squares (an experiment) are in `quilt.json` in the same folder: which
you've earned, when, and the most threads you've had. To find two of them it looks
once through your past threads' events for a message sent from the phone or the
website, and for a patch an agent wrote, and keeps only yes or no. None of it is
uploaded. A picture you share has the squares and your number of threads.

## What setup and install add

Tool-result image copies use owner-private `threadbear-tool-image-*` folders
under the system temporary folder, removed after success or failure. Base64
images use private temporary files beside their final media files. Pictures
converted to PNG use `sips` on macOS (including a dimension-only query),
ImageMagick on Linux or Windows imaging, with bounded dimensions and bytes.
Subagent reads cache parsed output in memory, at most 32 MiB in all. Separate
per-thread import history keeps at most 1,024 image attempts and charges at most
1 GiB of decoded import work until the runner restarts, so evicting parsed
output cannot renew image work. Rejected oversized output imports no images.

- **Git remotes** (`scripts/setup.mjs`, "Your copy"): Mike's repo becomes
  `upstream`. If `gh` is logged in and you cloned rather than forked, setup
  forks the repo to your GitHub account (`gh repo fork --remote=false
  --clone=false`, run outside your clone), then renames `origin` to
  `upstream` and adds your fork as `origin`.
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
  backend) and `threadbear-convex-dashboard`, from
  `ghcr.io/convex/*` images pinned by digest (`scripts/self-hosted-plan.mjs`), with the data in the Docker volume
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
  taken off again; it deletes the note then. With `--url`, setup keeps
  the addresses you gave it in `self-hosted-own-addresses.json` there
  (the same default folder), as a move off does with the old ones it
  finds in runner.json, so a later `--local` or `--tailnet` run asks
  each of them, from this Mac, whether it still reaches the backend through
  your proxy, and stops if one does. Setup never deletes it, as from this
  Mac it can't prove your proxy is gone: delete it yourself once those
  addresses are gone for good, and setup stops asking.
- **Apps:** `~/Applications/Threadbear.app` (the Mac app, which
  `./threadbear setup` builds and installs with
  `desktop/scripts/switch-from-swift.sh`) and
  `~/Applications/Threadbear Runner.app`, both built and signed on your Mac.
  Until 11 Dec 2026 the Mac app was `Threadbear GPUI.app`: one installed
  under that name renames itself to `Threadbear.app` as it next restarts
  for an update or is opened (`take_plain_name` in
  `desktop/core/src/app_update.rs`), taking what's staged beside it along.
  A Mac set up before 18 Nov 2026 may still have the old Swift app, which
  had that name and stopped updating when its code left the repo on 2 Dec
  2026: the Mac app moves it to the Trash to take the name, unless it's
  running, when it waits for a later restart. Beside the Swift app,
  `./threadbear setup` installs the Mac app under its old name, and it
  renames itself the same way. The GPUI app saves the last time picked in
  the Hibernate calendar in `desktop-settings.json` in the data folder.
  It keeps its window and panel layout and the Tasks page's saved views in
  `desktop-settings.json` and `gpui-prefs.json` (with Convex sync on and a
  backend of API 158 or later, the saved views also go to your Convex
  deployment's `userPrefs`, the runner seeding them once from that file), what a click on a link in a reply
  does (its menu's Default) and the kinds of file you said always open in their app in `desktop-links.json` there, the side pane's
  folded headings in `desktop-highlights.json`, and how it shows files and
  folders (Preview or Markdown, list or icons, the sort, hidden files) in
  `desktop-files.json`, the section and file or folder each thread's pane
  was left on (its last 300 threads) in `desktop-pane.json`, and the deployment each Convex panel shows in
  `desktop-web-panels.json`. Every file it writes there (those, and its
  drafts, review drafts, crash and hang records) is readable by your account
  only from the moment it's made (`desktop/core/src/private_file.rs`). Where the old
  Swift app is still installed, both claim `threadbear://` links (BrowserBear's
  Open thread pill), so install-app.sh makes the GPUI app the one macOS opens
  them with (`--keep-links` leaves them where they are;
  `desktop/scripts/thread-links.sh` sets them either way).
- **Rust, for building the Mac app** (`./threadbear setup` runs
  `desktop/scripts/switch-from-swift.sh`): the app is built on your Mac
  from your checkout's `main` with the exact Rust `rust-toolchain.toml`
  pins, fetched by the build itself (`desktop/scripts/pinned-cargo.sh`): its three parts (rustc, cargo and
  the standard library) are downloaded once from `https://static.rust-lang.org`
  and unpacked only if each one's SHA-256 matches
  `desktop/scripts/rust-toolchain.pins`, into
  `~/Library/Caches/Threadbear/rust` (about 1 GB). It never installs or
  uses rustup, and doesn't touch `~/.cargo`, `~/.rustup` or your
  shell's startup files). The build runs at background priority, takes
  20 to 40 minutes the first time (31 on a test Mac with no Rust, 15 Nov
  2026), and keeps about 2.3 GB in
  `~/Library/Caches/Threadbear/update-desktop`, which its updates reuse. It
  checks there's room for all that before it starts. Its
  output is in setup's terminal. Deleting
  `~/Library/Caches/Threadbear/rust` takes that Rust off again.
- **The GPUI app's web runtime, only if you install it** (its Install web
  runtime button, or Settings > Advanced > Web runtime; nothing is fetched
  until you press one): Chromium, as CEF's official minimal build 158.0.7,
  downloaded once from Spotify's CEF builds (141 MB, checked against the
  size and hashes pinned in `desktop/core/src/web_runtime.rs` before
  anything is unpacked), into
  `~/Library/Application Support/Threadbear/web-runtime/` (about 330 MB):
  the framework and five small "Threadbear Helper" apps beside it, copies
  of the GPUI app's own `threadbear-web-helper`, in `Threadbear
  Web.bundle` in a folder named for the build; `profile/`, Chromium's own
  folder, where the web panels' sign-ins and site storage are kept between
  launches (its cookies aren't locked with a Keychain key, as Chromium
  would otherwise ask the Keychain for one: they're protected by your
  account's file permissions); and
  `web-runtime.log`, Chromium's warnings. The download goes through
  `download/` and is deleted once it's unpacked. When an update to the
  installed app moves the pinned build and an older one was installed
  here, the app downloads the new build by itself (same checks), then
  deletes the older one's folder. Chromium runs inside the
  GPUI app's own process, started the first time something needs it, and
  its helpers as child processes of the app (its renderers, GPU and network
  processes), all stopping when the app quits. Each time the app is built
  into its bundle (installed or updated) with the runtime installed,
  `desktop/scripts/make-bundle.sh` puts a copy of the framework and the
  helpers in the bundle's `Contents/Frameworks` too (APFS clones, so no
  extra disk on a Mac's own drive) and signs them with it: Chromium's own
  process sandbox reaches only a runtime inside the app's bundle, so the
  app runs that copy with the sandbox on, and the data folder's copy, with
  it off, only until then. An agent's live page runs only with it on
  (`desktop/web/src/mac/host.rs`, `desktop/core/src/web_runtime.rs`
  `InApp`). Removing the `web-runtime` folder uninstalls it; the bundle's
  copy goes at the next update. The pictures it draws of ```` ```mermaid ```` and
  ```` ```html ```` blocks go in `~/Library/Caches/Threadbear/rich` (below). Diagrams use the
  Pele bundled with the app.
- **A LaunchAgent:** `~/Library/LaunchAgents/com.mikerosoft.threadbear.runner.plist`,
  which keeps the runner going while you're logged in. A runner on a Linux
  server (INSTALL.md, section 6) has a systemd user service in its place,
  `~/.config/systemd/user/com.mikerosoft.threadbear.runner.service`, and no
  apps; it converts pictures with ImageMagick and rsvg-convert, and reads
  the account's full name from `getent passwd` rather than `id -F`.
  A runner on Windows (INSTALL.md, section 7) has a Scheduled Task in its
  place, in Task Scheduler's Threadbear folder (`\Threadbear\<label>
  (<user>)`, at logon, for that user only, no admin rights), which runs
  `conhost.exe --headless` with Node and `<data folder>\runner\launch.mjs`
  so no window shows; its data folder is `%LOCALAPPDATA%\Threadbear`, with
  the task's definition as `runner\task.xml` and `bin\tb.cmd`, whose folder
  goes on the user's PATH (`runner/scripts/install-windows.mjs`). In place
  of `lsof` and `ps` it keeps one hidden `powershell.exe` running for its
  life (`runner/src/win32-helper.ps1`), which lists processes
  (`Get-CimInstance Win32_Process`) and finds who holds a connection
  (`Get-NetTCPConnection`). It also puts each CLI the runner starts in a
  Job Object of its own (`Local\threadbear-job-<random>`), with what the CLI
  had already started, gives the CLI a query-only handle to it, sets it to
  end what's in it when its last handle closes, and ends the job when the
  CLI exits, so nothing a thread started outlives it, as a CLI's process
  group does on a Mac. To see who's calling it also reads a connecting
  process's environment block from its memory (as a debugger does) and lists
  the Job Objects named `threadbear-job-*` in that process's session's
  object directory. Each start, before it writes its key there, that
  helper sets `secrets\`'s access list to you and SYSTEM only, inheriting
  nothing from `%LOCALAPPDATA%`, with everything already in it following, in
  place of the Mac's `chmod 700` (`runner/src/win-acl.ts`). The same
  helper reads how long since the keyboard or mouse was last used
  (`GetLastInputInfo`) and the battery (`GetSystemPowerStatus`), and keeps
  the computer from sleeping by itself while threads work
  (`SetThreadExecutionState`), in place of `ioreg`, `pmset` and
  `caffeinate` below. Pictures (a big pasted photo shrunk for the model, a
  HEIC paste, a phone still, a project icon) are converted by a hidden
  `powershell.exe` started for each, running `runner/src/win-image.ps1`
  with Windows' own imaging, in place of `sips`; SVG isn't drawn there.
- **A one-shot update job:** when the runner's LaunchAgent or
  Threadbear Runner.app is behind main (or you press Update it in the
  Updates panel after one failed), the runner
  writes `<data folder>/runner/reinstall/<label>.reinstall.plist` and
  loads it with `launchctl bootstrap` (it isn't in `~/Library/LaunchAgents`,
  so it never starts at login). The trusted installed-release helper verifies
  committed main into the private `<data folder>/runner/reinstall/source`
  snapshot, then runs only that snapshot's `runner/scripts/install-runner.sh
  --stage`, never the original dirty checkout. It builds a new Threadbear Runner.app
  beside the old one (`~/Applications/.Threadbear Runner.app.staged`) and
  rewrites the runner's own plist and launch.mjs without stopping
  anything (they take over at your next login, when launch.mjs moves the
  new app in). The swap helper uses `.staged.swap` and `.staged.swap.incoming`
  beside the app to resume or clean up an interrupted swap. A `.staged.lock`
  file serializes exchanges, and a full install temporarily holds its
  rollback helper and previous bundle in `.staged.install` beside the app.
  The LaunchAgent's executable path stays available throughout the swap. The
  update job logs to `<data folder>/runner/reinstall.log` and stays loaded
  but stopped until the next one replaces it. On Linux it's a transient
  `systemd-run --user` unit instead (`runner/src/reinstall.ts`).
- **Commands:** `~/.local/bin/threadbear`, a link into your clone (only where the old Swift app was installed with its own install script; nothing makes it now), and
  `~/.local/bin/tb`, a short script that runs the `tb` of the runner
  release this Mac runs (`runner/scripts/link-tb.sh`; it leaves a `tb` that
  isn't its own alone, and `install-runner.sh --uninstall` removes it).
- **Shells, when you open the Terminal (⌘J):** the app starts your login
  shell (`$SHELL`, else zsh) in a pseudo-terminal, one per thread you open
  it on, in that thread's folder. They're its own child processes: a
  thread's shell stops when the thread is archived or deleted, and all of
  them stop when the app quits (`desktop/gpui/src/terminal.rs`). It starts each
  as `/usr/bin/env -u THREADBEAR_THREAD_ID ... $SHELL -l` so it never
  inherits a thread's id, with a reader thread per shell; program output cannot read or write the clipboard (OSC 52 is ignored). Copying a selection still works. Clicking a Terminal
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
  `upstream-signers`, the GPUI app's
  `desktop-drafts.json` (and the old Swift app's `app-drafts.json`, read once by the GPUI app), what's typed but not sent in each message box and card's Something else box, so
  a quit or relaunch doesn't lose it, and
  `sync-sent.json`, hashes of what's already in your
  Convex mirror so a restart sends only what changed,
  `far-reports.json`, the threads this Mac's agents started on your other
  Macs and which thread here each one's replies go back to (ids, the last
  turn passed on and when, the most access that thread may have when a
  reply reaches it, and when an email held it back there, from its
  runner's notes, read on from the last one seen), read from your Convex backend every 15 seconds
  while one is busy (every five minutes once it's quiet, checking for
  messages after the saved sequence and rereading the page at least hourly),
  `schedules.json`, the schedules and up to 100
  recent outcomes per schedule seen here (times, results, thread ids and
  short reasons for skips or failures). This history stays on this Mac.
  Also `schedule-ceilings.json`, for each schedule here that sends to a thread,
  the most access that thread may have when a run reaches it (never sent
  to your backend), `schedule-ceilings-since`, when this Mac first
  kept them, `schedule-modes-since.json`, the new-thread schedules here
  that take the default mode and that a thread made or changed before
  8 Dec 2026, with when this Mac first kept them and the default then (ids
  and times; their runs go no higher than that until you set one's
  mode), `schedule-activating.json`, a thread's new schedules saved
  to the backend whose thread hasn't been checked again yet (ids, that
  thread and the mode it had; gone within seconds), and
  `run/error-exits.json`, when the runner last restarted itself after an
  unexpected error (times only, so it can stop restarting after three in
  ten minutes),
  `run/deferred-resumes.json`, the messages a restart will send threads
  still finishing on an older runner, kept until those threads come across
  or are deleted,
  `sign-in-refusals.json`, the Claude and Codex logins a turn or small job was
  lately refused on and when (ids, times and, for Codex, `auth.json`'s
  modification time only, never its contents), so pools still skip them after a
  restart,
  `usage.json`, local usage readings and shared Claude spend-limit retry
  times by login, so an update can resume waits before the next sync,
  `shared-pools.json`, the last pools your Convex backend had, which every
  runner shares, so one starts with them while the backend can't be reached,
  `profiles/`, the last ten CPU profiles of the runner, made only when
  you run `tb profile` (code names and timings, no thread text),
  and `shortcuts.json`, the keyboard shortcuts you've changed in Settings >
  Keyboard, which the app reads and writes and never sends anywhere
  (watching its folder for changes, with a poll every 0.6 seconds only
  where the folder can't be watched),
  `inbox-guess.jsonl`, only with Settings > Notifications > Quiet inbox
  (`"quietInbox": true`, off by default) on: a line for each guess at whether
  you needed to see a finished thread, for each thread Quiet inbox archived for
  you, each you brought back with "Should have shown me", and each archived or
  hibernating thread you messaged, with the model's one-sentence reason, which
  stays on this Mac,
  `schedule-runs/`, schedule runs your Convex backend hasn't been told
  of yet, a file each, kept only until it has, `activity/`, the activity
  log, only while Keep an activity log is on in Settings > Advanced (what
  you click, open, choose and send in the app, never what you type; a file
  a day, each deleted after 30 days, left out of Time Machine and never
  sent anywhere; `desktop/gpui/src/activity.rs` writes them), and
  with the standing instructions experiment on, `instructions.md`, which every
  agent is given, and `instructions.sig`, which says Settings saved it). The
  answers you type into an agent's secret card are beside the data folder,
  not in it, in `.asked-Threadbear`, one owner-only file each with a small
  script beside it that prints it for `sudo -A`, removed after 24 hours. In
  `secrets/`, `secret-box.key` is the key your phone seals those answers to;
  `made-deploy-keys` lists, by name, the deploy keys this Mac made (setup's
  and the Convex panel's), so `tb runner rotate-owner` can tell them from
  others;
  `convex-key` is this Mac's key for your Convex backend (the deployment's
  `RUNNER_KEY` on your first Mac, a runner key of its own on any other);
  `~/Library/Caches/Threadbear/update`;
  the GPUI app's `threadbear-paste-*` folders under the user's temporary
  folder (0700, with picture files owner-only), holding copies of dropped or pasted
  pictures until the runner imports them, then removed. For an
  SVG you attach, the desktop app reads the file and draws a PNG in its separate
  SVG process. The temporary PNG uses the same folders and cleanup. A promise's partial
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
  `~/Library/Caches/Threadbear/prs`, and `~/.cache/threadbear/prs` on Linux
  (the last 200 GitHub pull requests the app read through gh, each as one JSON file with its description,
  comments, checks and diff, so one opened again shows at once while it's
  read again);
  `~/Library/Caches/Threadbear/rich` (pictures of the ```` ```mermaid ```` and
  ```` ```html ```` blocks in replies, and each one's page for the side pane,
  newest 900 files kept). They're drawn on this Mac in web views that load
  nothing from the network: the diagram library, [Pele](https://pele.run/),
  is bundled with the app (`shared/rich/pele.js` in the repo, MIT), and a block's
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
  their words (`desktop/client/src/log.rs`); on Windows that log is
  `%LOCALAPPDATA%\Threadbear\Logs\desktop.log`, with any panic's message
  in it too, as the app has no console window there (`desktop/gpui/src/app_log.rs`),
  and its last 10 panics in `~/Library/Logs/Threadbear/crashes/desktop`
  (the message with anything in quotes and any paths taken out, the file and
  line in Threadbear's code, and the names of the functions it was in), with
  `crash-reports-seen.json`, the names of macOS's own reports of its crashes
  (`~/Library/Logs/DiagnosticReports/threadbear-gpui-*.ips`) it has looked
  at: each launch reads the new ones of its own for the exception and the
  crashed thread's function names, and nothing else of them
  (`desktop/gpui/src/crash_reporting.rs`); and `~/ThreadbearThreads`, the default
  folder for new threads. A folder you open from a link in the side pane
  is listed, and watched for changes only while it's showing. A picture
  that can't be read is tried again after 2 seconds, then twice as long each
  time up to about a minute, at most six times,
  using the same local-file guard as its first attempt. macOS may
  ask for permission the first time that's somewhere like Documents. The runner also runs `vm_stat` and `sw_vers` on a Mac, or reads `/proc/meminfo` and `/etc/os-release` on Linux, for the memory and system figures in the website's Runners view and the Mac app's runner details (`runner/src/runner-stats.ts`), every 5 minutes, and every 10 seconds while either is open. It also runs `ps`, and `sample` (in a
  sandbox, through `sandbox-exec`) on a thread's own CLI, when a turn has been quiet for a minute,
  to tell a CLI frozen on a macOS prompt from a long job. The sample is a
  temp file, deleted straight after. 
  `mac-screen.json` in the data folder
  remembers what it's said about dialogs on the screen (below), and
  `app-seen.json` when a Threadbear app last connected to this runner, so
  a card only that app could allow isn't put up on a machine without one.

## What runs in the background

- **Plugins' panels (an experiment, off by default)**
  A plugin you've turned on can have a script that fills its panel
  (`runner/src/plugin-engine.ts`). Each plugin's run in a process of its own,
  `plugin-engine-child.mjs`, started when a panel is read and ended a minute
  after the last read, four at most. It's Node with its permission model on: no files
  but its own code, no other programs, no network, and none of your environment.
  Each read is a fresh JavaScript engine in WebAssembly with at most 64 MB. What
  a script asks for, the runner does, if it's on the list you allowed: one of
  its commands, word for word, with no shell, in the thread's folder and as you
  (at most 20 seconds each), or read-only git (`branch`, `log`, `status`,
  `worktree list` and the like). A panel is read when you open it. One marked
  live is also read by itself, at most every 20 seconds, for threads in your
  inbox.
- **Council (an experiment, off by default)**
  `/council <question>` in a thread starts up to three more threads, one per
  lab on your own logins, then a short chair thread to pick a measurement, a
  thread to run it, and a chair thread to decide. Each seat works
  in its own copy of the thread's folder, `folder-copies/<id>` in the runner
  data folder with a `<id>.json` beside it: a git clone that shares the
  folder's objects, has no remote, and holds the work in progress as it
  stood (files git ignores, like `.env` and `node_modules`, stay behind).
  Each seat's lab sees the question and whatever its agent reads there, as
  it would for any thread on that login, and from the second round the
  other seats' answers too. A folder that can't be copied (not a git repo, say) is read where
  it is. Seats get the access the thread has and no more, and `tb land`
  refuses to run from a copy or for a council's thread.
  A measurement gets one more copy. The runner writes the script a seat
  wrote into it as `council-evidence-1.sh`, a seat on another lab's login
  runs it there with the access the thread has, and the runner reads
  `council-evidence-1.out` back. The script and up to 6,000
  characters of its output are kept in the asking thread's record.
  The fresh-eyes check is one call with no tools on the login that does the
  runner's small jobs (titles and the like): that lab sees the question and
  the seats' answers. It isn't made in a private folder or one a pool is
  kept for.
  The runner sets a timer for each stage (20 minutes for the seats, 10 for
  the chair, an hour in all before the chair) and stops whatever is still
  working when it runs out, or when you press Finish now. The copies stay until the thread is archived, deleted or
  asks again, or go at once when a council is stopped or gives no answer.
  Each time the runner starts it deletes any copy older than six hours that
  no open thread's council lists.
  A thread's own agent can start the same run with its `ask_council` tool,
  when you ask for a council in words or, once between two of your
  messages, on its own (`councilOwnLimit` in `runner.json` sets that
  number, and 0 turns it off). The seats then get the agent's wording of
  the question and the facts it passed. The runner reads your messages of
  that turn to tell which kind it is, and nothing the agent passes can
  change that.

- **Optional ⌘K search review**
  Turn on the activity log and create a separate file in the data folder to opt in.
  Put an `until` time in `activity/search-review.json`
  (Unix seconds) and choose the `detail` to keep in `activity/search-review.jsonl`.
  With `counts` it records the result group and position, previous thread
  rank, match type, query length, arrow presses and scrolling. With `titles`
  it adds the chosen title. With `searches` it also saves the final search
  if it's at most 120 characters. Dismissals only keep counts. These files
  stay local, outside `tb activity`. Recording stops at the deadline or
  1 MB. Remove both files to stop and clear the review.
- **Landing work** (`runner/src/worktrees.ts`): `tb land` keeps an empty
  `threadbear-land.lock` in the repo's common git directory. It runs
  macOS's `lockf` (Linux's `flock`) with a small Node child to hold an OS
  lock from before rebasing until the check and fast-forward finish.
  Another landing waits; exiting, including a crash, releases the lock.
  Beside it, `threadbear-land-times.log` records how long each landing's
  check took (branch, commit, step times, no output), cut back at 1 MiB.
  Once it has landed, for each `package-lock.json` whose `node_modules` in
  the main checkout another worktree links to, and which is behind that
  lock (whether this landing moved it or an unvouched sync did) (`runner/src/main-installs.ts`), it runs `npm
  ci` of main's commit, when `runner/landed-main.json` vouches for it, in
  `runner/npm-builds/` in the data dir, from that commit's package.json,
  lock, `.npmrc` and tarballs alone (read with git and checked against
  their hashes),
  renames the result over the main checkout's `node_modules` and removes
  the old one. npm never runs in the checkout itself. One at a time per
  checkout, under a lock file beside its build folder. It writes
  `node_modules/.threadbear-installed.json` (the lock's hash). A folder
  whose package.json has install scripts of its own, a binding.gyp, a
  shrinkwrap or linked folders is left alone, with a line saying so; so are
  pnpm, yarn and bun installs, and Windows. `scripts/sync-main.sh` and this
  repo's `worktree-setup.sh` do the same.
  In a repo with a GitHub workflow marked `# tb land: hold while red`
  (in this one, every workflow but `mac-release.yml`), it runs your `gh` to ask GitHub how that
  workflow's last runs on main went, when the landing changes files it
  checks, to say in a line if it's red (`runner/src/land-gate.ts`), and
  for a cancelled run, its jobs and their annotations, to tell a timeout
  from a newer push. Nothing of the branch is sent. `tb red-watch` (run
  only by a schedule you set up) asks the same about every marked
  workflow and starts or messages a thread in that repo when one is red;
  what it knows is in `threadbear-land-gate/red-watch/` there, and the
  rest of `threadbear-land-gate/` keeps what GitHub last said.
  A landing waiting for the lock leaves a small JSON file in
  `threadbear-land-queue/` there (branch, worktree, commits, process id),
  removed when it's done, and the lock's holder keeps
  `threadbear-land-running.json` (what it's checking, since when, its
  process id and the queue entry ids) while its check runs. The waiting
  status checks whether that process is still alive.
  `threadbear-land-done/` there keeps, for a week, what
  landed for a landing whose `tb` was stopped before it heard.
  `threadbear-land-alone/` there is a light clone (`git clone --shared`)
  kept between landings, to check queued branches one at a time, and
  `threadbear-land-push.json` notes a GitHub main it couldn't merge, so
  it isn't tried again for 6 hours. Each worktree's own git folder gets
  `threadbear-land-worktree.lock` (one `tb land` at a time there) and,
  while a group check runs, `threadbear-land-checking.json`.
  `tb land` runs the landing in a process of its own, so a time limit
  stopping the `tb` can't stop a check partway: it writes its output to a
  `tb-land-*` folder under `$TMPDIR`, deleted once the `tb` you ran has
  shown it (left for macOS to clear if that `tb` was stopped first).
  With no check host, the check's Rust builds (only when `desktop/`
  changed) run here through `desktop/scripts/shared-cargo/cargo`: it copies
  the worktree's files (not `node_modules` or build folders) into
  `~/.cache/threadbear-check/local-builds/shared-1/src` and builds into
  `shared-1/target` beside it, one warm target for every worktree, a few
  GB, holding `shared-1.lock` while it builds. Delete the folder to get the
  space back; the next check builds it again from cold.
  Every check (`./check.sh`, only in a checkout of Threadbear itself) keeps
  pass records in `~/Library/Caches/Threadbear/check-passes` on a Mac, or
  `~/.cache/threadbear/check-passes` (`$XDG_CACHE_HOME`) elsewhere: one
  small file per step or runner test file that passed, named by a hash of
  the files it read and holding when it passed, so the next check skips it
  (`scripts/check-cache.mjs`), and a `test-times` file of how long each
  runner test file took, so the next run starts the longest first
  (`runner/test/helpers/run-test-files.mjs`). Each record is deleted after a week. Off with
  `"checkPasses": false` in runner.json or `THREADBEAR_CHECK_PASSES=off`
  (for runs on a check host too); a check host keeps its own in
  `~/.cache/threadbear-check/passes` there.
- **Borrowed worktrees** (`runner/src/borrows.ts`): `borrow-worktree.sh`
  writes a small `threadbear-borrow` file in the borrowed worktree's git
  folder (the borrowing thread's id, a process id for a script's borrow,
  the time). Two minutes after the runner starts and then hourly, it looks
  at every repo its threads have had worktrees in, and takes back borrows
  nobody gave back: only clean ones with everything on main, nothing
  running in them (it lists processes' current folders with `lsof`, or
  `/proc` on Linux), and their borrower gone or a day unused. It locks one
  as a spare or removes it, and deletes its borrow branch. Before it lends
  a spare, `borrow-worktree.sh` reads the thread records in the runner's
  data dir (`threads/*/thread.json`, through `runner/src/lived-in.ts`) to
  pass over any slot an open thread works in.
- **Archived worktree sweep** (`runner/src/runner/worktrees.ts`): ten minutes
  after start and then daily, re-runs archive cleanup on archived threads
  whose worktree stayed (counting branches whose commits are already on
  `main` by patch id or merged tree). If a worktree still stays two days after
  its thread was archived, it starts a cleanup thread that removes safe
  leftovers automatically and archives itself, asking only about genuine
  unlanded work, tracking checked branch tips in `runner/worktree-question.json`.
- **The runner** listens on `127.0.0.1:8797` only, and needs a token
  (`runner/src/config.ts`). It starts the official `claude` and `codex`
  CLIs for your threads. Each thread's CLI gets a key of its own in its
  environment (`THREADBEAR_THREAD_KEY`), never the token. When something
  connects, the runner runs `lsof` and `ps` on that one connection to see
  which process it is and whether it's under a thread's CLI (on Linux it
  reads `/proc` instead of running `lsof`), and closes it if it can't tell
  (`runner/src/peer.ts`, docs/protocol/connection.md "Who's really calling").
  The runner also reads the environments of that process and the ones
  above it, up to its thread's CLI or, under none, all the way (`/bin/ps
  eww` and `/bin/ps -ww`, to leave the arguments out, or
  `/proc/<pid>/environ` on Linux), for another runner's thread, and reads
  its own parents' the same way once as it starts. It looks only for
  `THREADBEAR_THREAD_KEY` and `THREADBEAR_THREAD_ID` (and their old
  `THREADBARE_` names), keeps nothing from a connection's, and keeps the
  ones its own parents had (a dev runner's starting thread) in memory while
  it runs, taking them out of its own environment. On Windows its helper
  reads each such process's environment block from its memory (as a
  debugger does) and lists the Job Objects named `threadbear-job-*` in that
  process's session, to see which thread's job it's in.
  `tb runner` runs `/bin/ps` (or reads `/proc/<pid>/environ` on Linux) on
  its own parents to see whether it's in a thread's shell
  (`runner/src/tb-connect.ts`).
- **Whether each Claude or Codex login is signed in** (`runner/src/sign-in-state.ts`):
  when the runner starts, every 10 minutes, and after a turn the login
  refused, it runs `claude auth status --json` once per Claude login, in
  that login's own config folder. It reads only whether the login is signed
  in and when its sign-in ends. The CLI answers from its own files without
  going online, and the runner never reads the Keychain or the tokens. For a
  Codex login refused with an auth or expired refresh-token error, it records
  the refusal and only `stat`s `auth.json`'s modification time (`mtimeMs`,
  never opening or reading the file) so signing back in with `codex login`
  clears the refusal automatically.
- **Extra Claude logins share `~/.claude`** (`runner/src/claude-home-share.ts`):
  before each Claude thread starts on a login other than `~/.claude` itself
  (`claude-1`...), the runner links that login's `CLAUDE.md`, `skills`,
  `rules` and matching `projects/<slug>/memory` folder to `~/.claude`'s, never replacing a
  real file or folder the login owns itself, and leaving sign-in files and
  transcripts alone.
- **Extra Codex logins share `~/.codex`** (`runner/src/codex-home-share.ts`):
  before each Codex thread starts on a login other than `~/.codex` itself
  (`codex-1`...), the runner links that login's `AGENTS.md`, `hooks.json`,
  `config.toml` and each of `skills/`'s folders to `~/.codex`'s, so the
  thread has your instructions, hooks, skills and MCP servers. It never
  replaces a file the login has of its own, except a `config.toml` holding
  only Codex's own project trust, which it renames to
  `config.toml.before-share-<date>` beside the link. `auth.json` and the
  login's sessions are left alone. The thread is also told, as config
  overrides, that the hooks you trusted in `~/.codex` are trusted there too.
  To know which, and where `~/.codex` keeps its sign-in (`config.toml` isn't
  linked if that's the Keychain), it starts `codex app-server` on `~/.codex`
  for a moment and asks (`config/read`, `hooks/list`; no thread, no model),
  again only when `~/.codex`'s `config.toml` or `hooks.json` changes.
  Before any Codex process starts on a login, `~/.codex` included, it also
  deletes `state/plugins/<plugin>/codex-home/auth.json` in that login's folder
  if there is one: a second copy of the login (an old Codex Security plugin
  made them), which spoils the real one on its next token refresh. It goes by
  the file's name only and never opens it.
- **Your global rules come from the memory vault** (`runner/src/vault-rules.ts`),
  on your main Mac's own runner only, on Threadbear's real data folder
  (never another runner, a box, a dev runner or a copy of the real data
  folder). Until a `global/RULES.md` is approved it only reads
  `~/.claude/CLAUDE.md` and offers it as a proposal for one (once per
  text), so on a first start nothing in `~/.claude` is written until you
  approve that proposal in Librarian's Memory section. From then on `~/.claude/CLAUDE.md` is
  written from it, with a first line saying so (and that agents add, change or
  remove a rule with the propose_rule tool), atomically to the file's
  real path so links to it stay links, and each vault
  `global/rules/<name>.md` to `~/.claude/rule-topics/<name>.md` (removed
  only when a topic is emptied by an approval). `~/.claude/rules`, which
  Claude Code loads whole at startup, and `~/.claude/rule-topics` are the
  vault's own: any `.md` file, folder or link in `rules/` (topics it wrote
  there before 1 Dec 2026 are cleared), or in `rule-topics/` one that isn't
  an approved topic, or either folder being a link, is moved into
  `vault-rules-kept/` in the data folder (a topic's text saved as a
  proposal). A linked `~/.claude` is left alone, and every brief carries
  the rules instead. `~/.claude/rules` is made (empty) once the rules are
  approved, and each other Claude login's `rules/` is made a link to it: one
  of the login's own has any `.md` file, folder or link in it moved aside
  the same way first. When the
  runner starts, before each new session, after a rule proposal is approved
  or dismissed and once a minute, it reads those files back: an edit there
  is saved as a proposal in `memory-vault-proposals/` (an agent's
  `propose_rule` saves its one change there, a line to add, or lines to replace or take out, as a signed `.append`; one over the size a
  proposal holds is moved whole into `vault-rules-kept/` in the data folder)
  and the file is written again. A file that has been made a link
  elsewhere is replaced by the file (where it led is left alone), and one it
  can't read is left as it is. A vault rules file deleted or changed on disk
  is put back from the vault's git history first; if it can't be, the file
  stays at the last rules written, and with no record of that it is left
  alone and offered again. What it last wrote is in
  `vault-rules.json` in the data folder, HMAC-checked with the runner's token.
- **A Claude login's year-long token, if you make one**
  (`runner/src/year-token.ts`, `desktop/core/src/claude_token.py`): Year-long
  token… on a Claude login's row in Usage opens Terminal on `claude
  setup-token` for that login, run by a small Python helper inside the app
  (`/usr/bin/python3`). It writes the token and its creation time to
  `secrets/claude-year-<hash>.json` (0600). The hash identifies the login
  folder by path, device and inode. The runner moves older
  `threadbear-token.json` files there, then removes the old copies.
  It watches both locations for changes, so the row
  changes as soon as it's made, and reads it and gives the token to that login's Claude Code as
  `CLAUDE_CODE_OAUTH_TOKEN`, and to nothing else. Delete the file to go back
  to the login's normal sign-in. For a login on another of your machines
  (`runner/src/year-token-maker.ts`), only when you ask from Settings >
  Runners on your main Mac: that machine's runner runs `claude setup-token`
  itself, under a small Python helper (`python3`) in a pseudo-terminal, and
  sends back through your Convex backend only the claude.ai page to approve
  it on and whether it worked. The code you paste goes the other way and is
  dropped from the backend once used. The helper writes the same file there;
  the token never leaves that machine. A year-long token goes somewhere
  else in two cases only: your own Convex backend, if you pick Use this
  Mac's token on a cloud token card (below), and another of your runners,
  if you switch on Use this Mac's Claude logins for it (next).
- **This Mac's Claude logins on another of your runners, if you switch it
  on** (`runner/src/login-share.ts`): Use this Mac's Claude logins on a
  runner's card in Settings > Runners, on your main Mac, or the tick box as
  you set up Cloud. Its runner then
  reads the year-long token and `.claude.json` profile of each Claude login
  here that has a token (not hidden ones, ones with a note like "Convex work
  only", or ones only in pools tied to folders), asks that runner through
  your Convex backend for its public key, seals each login to it (X25519,
  HKDF-SHA256, AES-256-GCM) and sends them through the backend, which only
  ever holds the sealed bytes, and only until that runner has taken them.
  That runner opens them with the private key in its `secrets/` folder and
  keeps the tokens there. It makes a login folder for each in `accounts/`
  (`claude-<n>`, with a `.claude.json` that is
  its own with this login's profile, links to its own `~/.claude`'s
  `CLAUDE.md`, `settings.json` and `skills`, and a `threadbear-shared.json`
  marker), and notes when the newest share it took was sent in
  `accounts/.shared-newest.json`, so an older one turning up late is
  refused. It sends again when a token here is made or renewed (looked at
  on every login change and every 10 minutes), and adds those emails to
  that runner's shared-logins list in your backend. Your main Mac keeps the
  switches in `login-share.json` in its data folder: which runners, when it
  last sent, how it went, and a digest of what was sent, never a token.
  Switched off, that runner removes the folders it made this way (the token
  deleted, the folder moved to `accounts/.removed/`), and never one you
  signed in there yourself. Only your main Mac's key can send these, and the
  runner checks so again.
- **A cloud token for virtual runners, if you make one** (the
  `virtualRunners` experiment, off unless you turn it on;
  `runner/src/virtual-runners.ts`, `runner/src/cloud-token-helper.py`): Make
  one on the card in a thread on a virtual runner has the runner run `claude
  setup-token` for that login with no window, through a small Python helper
  (`python3`, in a pseudo-terminal), which opens claude.ai in your browser to
  approve. The CLI gets its code back on a localhost callback, and the helper
  hands the token it printed to the runner, which sends it, over HTTPS, only
  to your Convex backend's `boxes:setCloudToken`, which keeps it sealed. It's
  never written to disk here or logged; the helper is stopped after 10
  minutes. Paste a token, or Use this Mac's token (that login's year-long
  token, above), send it the same way.
- **A pinned file being shown** (`desktop/gpui/src/highlights.rs`): if its
  Highlights request fails, the app retries after 1 second, then 2, then 4,
  up to 5 seconds between tries while you're looking at that thread. It
  stops retrying when you leave or the request goes away.
- **When OpenCode, Cursor or Grok's CLI is installed and logged in** it also starts the
  `opencode acp`, Cursor's `agent acp` and `grok agent --no-leader stdio` CLIs for threads on them, runs each
  with `--version` when the runner starts, and runs its own updater
  (`opencode upgrade`, `agent update`, `grok update`) only when you press Update in the app, and each
  live thread on one has a listener on `127.0.0.1` on a port the system picks,
  serving that thread's Threadbear tools, needing a random token made for it.
  Grok is started with `--plugin-dir <data dir>/grok-guard/threadbear-<random>`:
  a folder the runner makes for each start (and removes after a week),
  holding a PreToolUse hook that runs `guard-ask.mjs` (`guard-deny.mjs` for a
  small job) from `grok-guard` with the runner's own node before each of
  Grok's tool calls, so they come to you first, and a UserPromptSubmit hook
  (`seen.mjs`, which does nothing) whose running Grok reports, so a thread
  whose plugin didn't load is stopped. The guard reads
  `~/.grok/trusted_folders.toml` (`runner/src/adapters/acp/grok-guard.ts`).
- **When Google's Antigravity (shown as Gemini) is set up and signed in**
  (`antigravityPath` in `runner.json`, else `~/.local/bin/agy`, `agy` on
  your PATH (on a Mac only) or an `agy_acp_server.par` on your PATH, the
  first signed in; each signed by Google), it starts the file a link to it
  really leads to, as checked, for threads on Gemini (`agy acp` for `agy`), runs
  `/usr/bin/codesign --verify` on it (and on the `localharness_external`
  beside a `.par`), and runs it with `--version` when the runner starts.
  Each session opens in an empty folder under your temp folder
  (`threadbear-acp-session-*`), removed when it ends, as the `.par` writes a
  `skills/` folder into the folder its session opens in. When you click Update
  in Settings, Threadbear runs `agy update` for `agy`; the `.par` has no
  updater and is never updated or downloaded by Threadbear.
  To show how much of your Google plan is left, it also reads it a minute
  after the runner starts, every 10 minutes after that and shortly after each
  Gemini turn (at most every 2 minutes), in an empty folder under your temp
  folder (`threadbear-acp-job-*`, removed after, and swept if a crash left
  it): `agy usage --json` for `agy` (a process group of its own, ended
  after 50 seconds, along with anything it left running), or for a `.par`,
  starting it and asking it `/usage`. Either asks Google
  without a model turn
  (`runner/src/adapters/acp/agy-usage.ts`, `runner/src/limit-recheck.ts`).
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
- **Following your main** (`runner/src/update.ts`, `desktop/core/src/app_update.rs`):
  the runner and the app watch your local `main`, and look again every 5
  minutes. Within seconds of it changing, they rebuild themselves from it
  and redeploy your backend, so whatever reaches your `main` runs, with no
  signature check; only Mike's release tags are signed (below). Turn it
  off for both with `followMain: false` in `runner.json` (ask any thread
  to; it left Settings on 2 Nov). Around each step of the runner's build
  it reads macOS's sleep count (`pmset -g stats`, which changes nothing),
  so a step that failed while the Mac slept is tried again later (up to
  three times for the same commit) rather than taken as a broken main.
  An automatic build records the verified release in `<data folder>/runner/state.json`
  before switching `current`, so the runner can still schedule its restart
  if the build process stops just after the switch.
  When the runner can't build your main or deploy your backend, it starts
  a thread by itself, on your default mode with your own Claude or Codex
  login, in the release's checkout (`runner/src/fix-update.ts`). That
  agent reads the output, fixes the cause, lands the fix on your `main`,
  watches the next build and archives itself once it goes through, so you
  only hear about it when it needs you (including a step its mode asks
  you about). A later failure goes to the same thread. On a machine that
  follows GitHub's main (below), it starts none at first: its heartbeat says which
  commit failed and the error's last lines, and your main Mac starts that
  thread itself, in its own checkout, once it finds the commit on its main.
  If your main Mac hasn't fixed it in 12 hours, or your backend can't carry
  the report, that machine starts the thread itself.
  `followMain: false` turns this off with the rest.
  The GPUI app, once installed with `desktop/scripts/install-app.sh`,
  follows the `main` of the checkout it was installed from in the same way
  (`desktop/gpui/src/app_update.rs`): it reads main's `desktop/` tree with
  `git rev-parse` 20 seconds after it opens, every 5 minutes and within
  seconds of main changing. When that differs from what it runs, it waits
  until that tree has stayed the same for two minutes (`updateQuietMinutes`
  in `runner.json`), then runs `stage-update.sh` from its own bundle at the
  priority `jobPriority` says (`nice` unless it says otherwise;
  `desktop/scripts/stage-update.sh`). That clones the checkout into
  `~/Library/Caches/Threadbear/update-desktop`, and with `updateBuildHosts` in
  `runner.json` (never `checkHosts`), copies the clone's files (not its history) with rsync over
  ssh to the first of them that's a Mac, answers and is free, builds there under
  `~/.cache/threadbear-check/gpui` and copies the two binaries back with scp
  (`desktop/scripts/remote.sh`). If creating the build folder takes longer
  than a minute, an app update can use `~/.cache/threadbear-check/gpui-update`
  on the same trusted Mac. A new cache needs 20 GiB free. Both folders must be the ssh account's own
  and closed to others, or it stops; one may be a symlink (to a bigger disk)
  only to a folder of that account's under folders only root or it can
  change (`scripts/own-folders.sh`). Remote commands and performance tools keep
  `~/.cache/threadbear-perf.lock` and `~/.cache/threadbear-check/lock` on the
  host while they run, waiting for other builds, checks and measurements.
  Everything goes in through `~/.cache/threadbear-check/gate` there first,
  checks included, so runs take their turn in line. A host with a number
  in `~/.cache/threadbear-check/builds-at-once` (written by hand on that
  host; Mike's Tinker Desk has 2) runs that many plain builds side by side
  (`remote.sh --build`, which the app's builds and `dev-app.sh` use), each
  holding one of the `~/.cache/threadbear-perf.lock.build-<n>` locks and
  the two above shared, and keeps as many shared build folders; anything
  else still has the host alone.
  Real-input test tools read process names with `ps` and, on macOS,
  executable paths through system Python's `ctypes` and `libproc`. They use
  those names to refuse input while an ffmpeg encoder is running.
  Automatic update builds go ahead of everything else waiting on the host,
  as a landing's check does: while one waits, it holds a lock on a file of
  its own in `~/.cache/threadbear-check/first` there, and other checks,
  builds and measurements (and Mike's `heavy` jobs on Tinker Desk) wait
  while such a file is locked, before they go in and again once they have
  (`scripts/host-turn.sh`, `scripts/perf-lock.pl`). It tries each trusted
  host without waiting, and with every one busy waits on the first for what
  is running there to end, then builds; a build already running finishes
  with both locks held. `THREADBEAR_UPDATE_QUEUE_AFTER` (seconds) has it
  try again at a later look instead until every host has been busy that
  long (`~/Library/Caches/Threadbear/update-desktop/deferred-since` holds
  when that began, and goes once a build runs). While a build runs or waits for a host,
  `~/Library/Caches/Threadbear/update-desktop/phase` holds one line saying
  whether it's waiting, queued (and behind how many runs) or building, and
  since when, which the app reads once a second for its Updates panel; it
  goes when the build ends. For threads waiting on the app to restart onto
  what they landed, the app also runs `git merge-base --is-ancestor` in the
  checkout, once each time those threads or its builds change, to say which
  build has each one's commit. The first has a note beside it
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
  filesystem stats and has a two-second timeout, doubling on a timeout up to
  ten seconds (and ten once cleanup has run for 30 seconds). A failed probe still allows registered work to stop
  but prevents unlocking, until the limit below. Same-user processes that
  hide their descriptors cannot be attributed after losing their ancestry.
  Every descriptor scan must also find the reaper's own close-on-exec control
  descriptor before it can declare cleanup complete. If an anchor disappears
  while its group is still active, cleanup keeps the locks rather than guess
  who owns that group.
  A cleanup still blocked after 30 seconds
  records its process IDs in `~/.cache/threadbear-check/perf-cleanup.log`
  and backs off, scanning at 1, 2, 4 and so on up to every 30 seconds instead
  of every 50 ms (33 stuck cleanups polling flat out took one Mac to a load of
  159, 20 Nov). It keeps the locks while any process it knows of is still
  running or any group's ownership is in doubt. When the only thing left is
  that the descriptor probe can't confirm the work is gone, and it has failed
  at least three times over 10 minutes (`THREADBEAR_PERF_REAP_LIMIT` seconds,
  0 for never, counted while the Mac is awake), cleanup checks every process
  and group it has known by pid rather than trusting one ps listing, then
  gives up: it logs that, removes its registry, exits with a failure and
  releases the locks. The one thing it can then miss is a process only the
  probe could find (its own process group or session, its parent gone) that
  no probe listed because the probe kept failing. The ps and lsof it starts don't
  inherit the locks. With `remote.sh --perf`, the shared warm
  target is `~/.cache/threadbear-check/gpui/perf-target`, kept out of ordinary
  cache eviction; other builds take turns in the shared warm targets, and a
  checkout's own target holds only the programs its builds hand back. Source/target `.in-use`
  markers are renewed while a remote run waits and works. With update build hosts set but none
  answering it waits and tries again later, with only check hosts set it
  builds nothing and says so, and with neither it builds in that cache
  folder here. The new app is put together and signed here as
  `~/Applications/.Threadbear.app.next` and goes in when the app quits
  or restarts, the old one kept as `.Threadbear.app.old` until the next
  launch (both named after the app, so `.Threadbear GPUI.app.next` and
  `.old` for one still under its old name). The app restarts onto it by itself once nothing's typed and
  nothing's open that a restart would close (a menu, a dialog, a drag, a
  Terminal shell running something, a web panel used in the last minute):
  straight away while you're in another app, and with the app in front
  once you haven't touched the Mac for five seconds (it asks macOS how
  long since the last key, click or pointer move, nothing more). Holding
  Voice Type's dictation key isn't input macOS counts, so while Voice Type
  is recording or pasting, and for five seconds after, it also waits: it
  reads Voice Type's `native-status.json` (in `$VOICE_TYPE_DATA_DIR`, else
  `~/Library/Application Support/Voice Type`) each time it weighs the
  restart while a build is staged, and nothing when there's no such file.
  With its
  window on screen the restart is a handover: the new app is opened beside
  the old one (`open -n`), and the two pass three small files (ready, go,
  done) through a folder named for the old app's process,
  `$TMPDIR/threadbear-handover-<pid>`, deleted once it's over. It writes what it did and the build's output to
  `~/Library/Logs/threadbear-desktop-update.log` (the one before it in
  `.log.1` once that passes 2 MB). `followMain: false` stops it too,
  except that a build staged by hand (`desktop/scripts/stage-update.sh`) is
  still noticed and goes in the same way.
- **Idle benchmarks** (`features/tools/idle-perf.ts`), only when run explicitly:
  compile CPU counters and a window watcher into a temporary folder,
  removed at the end. It never launches the installed app. Every 250 ms during a sample, the watcher reads the foreground
  process, window bounds and stacking order, display sleep and console-session
  state. It rejects covered or inactive samples without sending Accessibility
  or automation requests to the app. Closing the benchmark's owner pipe stops
  the watcher. These helpers never run as part of the installed app.
- **Memory benchmark** (`features/tools/memory-perf.ts`), only when run
  explicitly: runs macOS's `footprint` on the dev app it started, against
  the mock runner. It never touches the installed app or the real runner.
- **The repo rules eval** (`runner/scripts/eval-repo-rules.ts`,
  runner/evals/repo-rules/README.md), only when run explicitly: starts the
  official `claude` CLI under one of your logins, once for each case and
  run, to see whether a rule in `AGENTS.md` changes what an agent does.
  Each run works in a throwaway repo under `$TMPDIR`, removed at the end,
  with its HOME and PATH inside that folder and, on a Mac, under
  `sandbox-exec`, so it can't reach the runner, your processes or your
  home. It reads `~/.claude/CLAUDE.md` and `~/.claude/rule-topics/` to give
  the agent your global rules, and keeps each run's commands, last message
  and changed files in `~/Library/Caches/Threadbear/repo-rules-eval`
  (`THREADBEAR_REPO_RULES_EVAL_DIR` names another folder), which nothing
  deletes.
- **Pushing main after landing** (`pushMain` in `runner/src/worktrees.ts`):
  only for repos listed in `pushAfterLanding` in `runner.json`, which
  nothing sets for you. After `tb land` moves main there, it runs `git fetch
  origin main` and `git push origin main`; when `origin` has commits main
  doesn't, it merges them in first, runs the repo's check on that, and
  pushes only if it passes. Otherwise `tb land` never pushes.
- **A git hook in Threadbear's own checkout** (`scripts/git-hooks/pre-push`,
  put in by `scripts/git-hooks/install.sh`, which `worktree-setup.sh` runs
  for each thread's worktree of this repo, and `tb land` and
  `scripts/sync-main.sh` run after main moves): main's committed copy of
  `scripts/git-hooks/pre-push`, never a checkout's own edit of it, at
  `.git/hooks/pre-push`, which git runs on every `git push` in that
  checkout and its worktrees. It reads the refs being pushed and the repo's
  git config, refuses a push of `main` to `origin` made by hand
  (docs/thread-worktrees.md, "A hand push of main is refused"), and does
  nothing else. A `pre-push` hook or
  `core.hooksPath` of your own, or a hook or hooks folder that is a link, is
  left as it is, with an empty
  `.git/threadbear-pre-push-not-installed` so that's said only once. Two
  more go in the same way (`reference-transaction`, `pre-rebase`): git runs
  them whenever a ref is about to change or a rebase to start, and in an
  agent's shell they refuse a move of this repo's local `main` made by hand
  (docs/thread-worktrees.md, "A hand move of main is refused"). After
  refusing a merge or reset they put that checkout's files and index back
  to `main`, keeping uncommitted edits. In your own terminal they do
  nothing. No other repo of yours gets a hook: after a landing, `tb land`
  writes main's committed hooks itself, running none of the repo's files,
  and only where main's `scripts/git-hooks/install.sh` is this one (its
  second line says so) (`runner/src/main-hooks.ts`).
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
  After the Mac wakes from sleep (the clock jumps more than 15 seconds
  between the runner's 2-second ticks, `runner/src/clock-jump.ts`), it
  opens a new connection to the deployment and heartbeats straight away,
  at most once in 30 seconds.
- **Schedule checks** (`runner/src/schedule-check.ts`): a schedule's
  check command, if it has one, runs before each run (a single plain
  program directly, anything else in `/bin/sh`), as you, for at most a minute (or up to five,
  if the schedule says). Each keeps a
  state file (and a note that a held check was told about, `<id>.held`) in `schedule-checks/` in Threadbear's data folder, and
  beside it what the check last printed (`<id>.<hash>.kept.json`, readable
  only by you) until a run carrying it has been sent, and, while a check
  runs, which runner process is running it (`<id>.running.json`). The check
  of a schedule in `runner.json`'s `ownerVoiceSchedules` may leave words
  you said aloud in `<id>.<random>.meta.json` there, which the runner
  reads and removes as the check ends.
- **Keeping the Mac awake** (`runner/src/keep-awake.ts`, on unless
  Settings > General > Sleep or `"keepAwake": false` in `runner.json`
  turns it off): while a thread is working and for 3
  minutes after, the runner runs macOS's `/usr/bin/caffeinate -i -w
  <runner pid>`, which stops idle sleep only (the display still sleeps
  and the screen still locks). While it does, it reads `pmset -g batt`
  every 2 minutes and lets go on battery below 15%.
- **What’s new tour** (optional). The bring-in thread records the date, landed
  commit, thread ID and selected picture names in `threadbear-tour.json` in
  the checkout’s shared Git directory, or that the pictures weren’t out yet.
  In that case the runner starts one short thread when they are, which uses
  your default model, and notes it in `tour-asked.json` in the data folder.
  With the tour on, the runner reads
  `https://threadbear.mikecann.app/changelog.json` to check the public cards
  after a desktop connects or a release check finishes. A publisher reads
  the copy on main. The desktop loads pictures and clips from the same
  site when you view them. Mac playback uses a temporary file removed when
  you leave the card. `desktop-settings.json` remembers the newest release
  you opened or dismissed as `lastReleaseTour`.
- **Mike's releases** (`runner/src/upstream.ts`): every 6 hours (15 minutes
  after a look that failed) it lists
  `upstream`'s `release/*` tags (at its https or ssh address, with git told
  to run nothing your checkout's own git config names and to read no system
  or global config), fetches the newest few into a folder of
  their own (`<home>/runner/upstream-fetch`, deleted after each check),
  checks each with `ssh-keygen -Y verify` against the pinned key (the
  signature goes in a temp file under `$TMPDIR` for a moment), fetches
  upstream's `main` with them to check the tag's commit is on it, and
  copies the newest that passes into your checkout, as
  `refs/threadbear/upstream/`. A release's `scripts/release-signers` and
  `scripts/release-keys-revoked` can change the pinned keys
  (`<home>/upstream-signers`, `<home>/upstream-revoked`,
  `<home>/upstream-revoked-weekly`, and what's waiting
  in `<home>/upstream-keys.json`, changed by one runner at a time under
  `<home>/upstream-keys.lock`): a new key after a week, a revoked one at
  once (`runner/src/release-keys.ts`). It never changes your code by
  itself. Every 5 days, when there's one your copy doesn't have, it starts
  one thread (on your own Claude or Codex login, on your default mode) that
  works out the merge without checking it out (`scripts/merge-preview.sh`,
  in a throwaway repo under `$TMPDIR` it deletes), writes the clashing
  files to a folder of its own under `$TMPDIR` and settles them there
  (`--prepare`), tells you what it brings and asks; it runs nothing from
  the release (no checks, installs or builds) until you say go, then
  merges (`scripts/merge-prepared.sh` puts the settled files in), checks
  and lands
  (`runner/src/bring-in.ts`). A release Mike marks important starts one
  straight away. Settings › General › Updates from Mike, or
  `"releases": { "bringIn": 14 }` (or `"important"`, or `"off"`) in
  `runner.json`, changes it. It keeps what it last did in
  `runner/bring-in.json` in the data folder.
  Once a release has landed, that thread offers a check-up for Mike
  (`runner/src/checkup.ts`, `tb checkup`): a short report built from the
  runner log's own error messages (only those in Mike's code are named,
  grouped into bursts with allowlisted causes such as OS errno codes, error
  classes, reinstall exit codes, and RPC methods or `runner/src/` stack
  files that exist in Mike's release; fork-only crashes and methods are
  counted as other), coarse health flags (whether a release rolled back in
  `runner/state.json`, whether `run/error-exits.json`'s restart guard
  tripped, and free disk space only when under 10 GiB), the release tags
  (and the releases kept under `refs/threadbear/upstream/`; with a release
  key pinned, each counts only if it verifies against it), which of Mike's
  patches won't load, and how long `tb land`'s checks took
  (`.git/threadbear-land-times.log`: counts and times, step names only when
  they're `check.sh`'s, never host names). You see the
  draft; only if you say Send does it go, through your `gh`, as a comment on
  a public Discussion on `mikecann/threadbear`. It keeps the draft and what
  it sent in `runner/checkup-draft.md` and `runner/checkup.json`.
  `"releases": { "checkup": false }` turns it off.
- **A login's week going unused** (`runner/src/spare-week.ts`): every half
  hour the runner works out, from the usage readings it already has, how
  much of each login's weekly limit will be left when it resets. When a
  week resets within a day and 30% or more of it would go unused (20% in
  the last 8 hours), it starts a thread on that login that suggests work to
  spend it on and asks you before starting any. At most twice per week per
  login, and only on the main Mac's runner when there are several.
  Settings › General › Usage, or `"spareWeek": false` in `runner.json`,
  turns it off. Reset readings within a minute of one another count as
  the same window, so a rounded countdown can't repeat a nudge. It keeps
  what it last said in `runner/spare-week.json` in
  the data folder. Find work for it in the Usage panel starts the same
  thread by hand.
- **Your email, if you set it up** (`runner/src/mail-watch.ts`, off unless
  you give it a command and not paused with `enabled: false`): every five
  minutes the main Mac's runner runs the command you put in `runner.json`'s
  `mailWatch.command`, which prints your new emails. If you also set
  `mailWatch.watchCommand`, it keeps that command running while the watcher
  is on (stopping it when you pause, starting it again if it ends) and looks
  each time it prints a line. If you set `mailWatch.markCommand`, it runs that
  command after each batch (and for dropped CI/build emails) with a JSON list
  of outcomes on stdin, so your script can stamp status labels back in your
  mailbox. Threads below Full access can't change the scripts those
  commands name, or anything in a script's folder (unless other work shares
  the folder: your home, the top of a git checkout, a `bin` folder, the folder threads
  start in; then only the file), so keep them in a folder of their own and
  name each by its full path. The runner holds no mail
  login and reads no mailbox itself. Automated CI/build run notifications
  (GitHub Actions and GitLab pipelines) are dropped before sorting; each other
  new email's sender, subject and first 1,500 characters go to the model, with
  the titles and briefs of your recent and hibernating threads (never a
  private folder's) and the files you list in `mailWatch.decisions`. It can
  wake a thread, pass an email to an open thread's agent (after a second,
  stronger model call agrees, at most three a day per thread), add an email
  to a thread's next turn, start a thread (to act on an email, or the
  twice-daily list unless `mailWatch.digestAt` is `[]`) and keeps `runner/mail-watch.json` in the data folder
  (the ids it has seen, the list's emails, any whose thread had moved on and
  which it's about to sort once more, and the day's counts). A thread an
  email woke or was passed to is held to Auto, with sending tools asking you,
  until you next write in it (guide, "What an agent may do after an email").
  Before running a command and as it reads the decisions, it fingerprints
  (sha256) the files the commands name (a script's whole folder) and the
  decisions files, and keeps those fingerprints, the decisions' text and
  when a held change was first made in `runner/mail-pins.json` in the data
  folder (`runner/src/mail-pins.ts`; docs/protocol/outside.md, "What the
  watcher runs, pinned"). It only reads those files, apart from deleting a
  Python compiled copy (`__pycache__`) there that it can't vouch for.
- **Agent Archive, if you run it** (`runner/src/agent-archive.ts`, the
  experiment archive, off unless you turn it on): every ten minutes it
  writes `archive-sessions.json` in the data folder, saying which Claude
  or Codex session is which thread (its title, project and folder), and
  each Claude login's `projects` and Codex login's `sessions` folder, for
  Agent Archive's own sync to read. With Agent Archive installed it also
  runs that sync's `status --json` for `tb status`, and asks the archive
  server that sync sends to for its `/api/health` (no credential), for
  `tb status` too. On the Mac running the archive server, a server that
  hasn't answered twice running and isn't running under launchd is started
  with `launchctl kickstart` (never `-k`), at most once an hour. With `archive.repo`
  in `runner.json` it checks that repo's main with `git ls-remote`, and
  when main moves, builds the sync in `~/Library/Caches/Threadbear/agent-archive`
  (`git clone`, `npm ci`, a build), holding `agent-archive.lock` beside it
  so two runners never build at once, and runs the archive's own
  `install-runtime`, which replaces its runtime and restarts its service;
  then copies the build to the machines in `archive.pushTo` over ssh and
  installs it there. It remembers the last build in
  `agent-archive-update.json`. When you search threads in the app, it
  also runs the archive's own `search --json` (and `read --json` when you
  open an archived session) with your words, which the archive's command
  sends to the archive it was set up with, using its own read-only key.
  Every Claude and Codex session it starts gets the archive's MCP server,
  the archive's own command, as a tool server. It never reads the
  archive's credentials.
- **Thread search** (`runner/src/archive-search.ts`, the experiment
  archiveSearch, off unless you turn it on): two worker threads in the
  runner keep a SQLite full-text index of this runner's own threads in
  `archive-search/index.db` in the data folder, one writing it and one
  answering searches. It reads each thread's `events.ndjson` and the cut
  tool results in its `blobs/`, scrubs each event's text whole with the
  same secret scrubbing as the Convex mirror (your `.env` values and the
  shape rules), and keeps the scrubbed text, compressed, beside its words:
  searches and reads are cut from that copy and masked again with the
  values known then. Tools whose output is never uploaded are left out, a
  tool goes in only once it has finished, and threads in a folder marked
  private (or a worktree of one) aren't read at all. New events go in a
  couple of seconds after they're written; threads from before are indexed
  in the background, newest first, resting as long as it works so it uses
  at most half a core. It looks every minute whether the experiment is on,
  and every ten minutes over the whole list of threads, dropping deleted,
  moved and private ones. One runner writes the index at a time, by
  `archive-search/writer.lock` (its process id); in an update the old
  runner hands it over and keeps searching. Search results go only to the
  agent that asked. On Mike's 4,600 threads the file is about 1.8 GB, nine
  tenths of the size of their events. When the runner is connected to
  Convex (API 151 or later), the writing runner also uploads that same
  scrubbed text to your Convex deployment as compressed files
  (`runner/src/archive-upload.ts`), a chunk of a thread at a time once its
  tools have finished, older threads slowly, newest first. Each file goes
  up through a one-hour upload ticket (`archive:textUploadUrl`, then
  `archive:addText`); what's been uploaded is asked of Convex
  (`archive:textMarks`, and `archive:textThread` for a thread it has no
  mark for) and kept only in memory. Each stretch is masked again with the
  secret values known as it's built; when the runner learns new ones, the
  index worker looks for them in what it has already sent and has those
  threads sent again masked, keeping a keyed hash of each value it has
  known (never the value) and, for each thread, how far it has been looked
  at, in the index file. A live thread's text waits up to five minutes so
  a few short turns go as one file. The deployment's archive text has a
  limit, 450 MiB unless you set another with `tb archive limits` (for
  example `tb archive limits 10G`; backend API 152), which leaves room for
  pictures on Convex's free plan: once text is at 45% of it older threads stop going
  up (the search index below takes about as much again) while live ones go on, and at the limit new text waits, which `tb
  status` says with the numbers. Text sent again (a secret found in it, a
  tool withheld, a rewind) goes on up to 64 MiB past the limit, and
  anything taken out never waits. A runner key uploads nothing until the owner allows
  it. With the experiment off, nothing is uploaded.
  For the next stage (search from other computers) the index also keeps,
  in the same file, what Convex says it holds of each thread, each
  thread's number in Convex, and which UTC days have changed since
  Convex last had them (a period, before 2024, then each month, this
  month's weeks, and today, is to build when any of its days has). `tb archive build [--period <date>] [--keep <folder>]` runs a
  trial build of those periods' search segments (backend API 154) into
  `archive-search/build/`, prints each one's sizes and timings, never its
  text, and deletes the files, or moves them to `--keep`; with `--upload`
  it puts them into Convex. A period with no
  words writes none and says it's empty, and one build runs at a time,
  a period at a time; it ends with a total line (periods built, empty,
  not built, built again, the time, and the worker's memory at most).
  Against an older backend `tb status` says there is none.
  `tb status` and `tb archive limits` say when that index last took today's
  text, which older parts wait and why (no room, a day too big, a failure),
  which threads are left out of it (by title, never a private one's), how
  much was sent since midnight UTC or the runner's start, and whether the
  text upload it's built from is paused, failing or behind. Times are your
  Mac's; the dates of older parts are UTC days.
  On the main Mac (owner key, backend API 169) the runner also builds and
  uploads these by itself (`runner/src/archive-schedule.ts`): once a
  minute it looks whether a period is due, and it puts only the ones that
  changed. Today's goes up every 15 minutes while there is new text, less
  often as the day grows (every 2 hours at the most), an older one an hour
  after its last change, and one something was taken out of within about
  15 minutes. Each upload is the whole period again, so a busy day comes
  to a few hundred MiB, at most about 480 for today's; the first time, every period goes up once.
  They count against the archive's limit above: periods before this week
  are added until it's 85% full, today and the week until 92%, the rest
  kept for new text. The
  newest periods go first, and one with no room goes once there is, by what
  Convex says is in use, asked hourly and after each upload. When each was
  last tried and put, and its size, are in the index file. With the experiment or sync to Convex off,
  or during an update, none is built or uploaded.
- **Recipes** (`runner/src/recipes.ts`): every 30 seconds the
  runner reads the recipes that come with Threadbear (`runner/src/recipes/`)
  and your own, in `~/ThreadbearThreads/recipes` (runner.json's
  `recipes.folder`). Nothing is fetched or sent anywhere. It keeps
  `recipes.json` in the data folder (which recipes you added, the thread that
  set each up and the schedules that are its, and for a recipe with a habit
  the habit's words as you switched them on, signed with the runner's token).
  While such a recipe is on, those words go to the agent in every thread,
  with your standing instructions. Adding a recipe makes its
  folder there and starts a thread in it; the schedules that thread makes are
  ordinary schedules. Switching one off pauses them, and for the email
  watcher's recipe turns that experiment off.
- **Your changes to the old Mac app** (`runner/src/swift-changes.ts`): a
  couple of minutes after the runner starts, then hourly, after each
  release check and when the desktop app connects, it reads your
  checkout's git history (`git log`, nothing fetched or changed) for your
  own commits to `app/` and `dock/` (the old Swift app, deleted on 2 Dec
  2026) that Mike's releases don't have, for the Updates panel's Not in the
  new app yet. The first time the desktop app connects and there are some, it starts one thread (on your
  default mode) that asks before rebuilding them; never again after that.
  What it did and what you dismissed are in `runner/swift-changes.json` in
  the data folder. In Mike's own copy it finds nothing.
- **CLI updates** (`runner/src/updates/`): it checks Claude Code hourly and its own
  Codex every five minutes. Both install automatically by default. Claude Code is the one
  at `~/.local/bin/claude`, else the first `claude` on the runner's PATH
  (an npm or Homebrew install), unless `claudePath` in `runner.json` names
  another; its own `claude update` updates it. If you don't point it
  at your own Codex, it installs one into the data folder. It also runs
  any update commands you list under `cliUpdates.extra` in `runner.json`
  (none unless you add them), once a day each, and keeps when each last
  ran in `extra-updates.json` in the data folder.
  `THREADBEAR_CLI_UPDATES=off` stops all of this.
- **Small model calls** (`runner/src/models/`): thread titles, filing
  threads into projects (the librarian, a few seconds after a turn ends,
  with a look every 5 minutes for turns it missed) and similar jobs
  send short excerpts of your threads through your logins in the selected
  Small jobs pool. By default they try Claude, then Codex, then the remaining
  supported providers in pool order. Set `models.providers` in `runner.json`
  to choose a different order. Claude uses `claude -p`. Codex uses isolated
  `codex exec` with an ephemeral thread, user config ignored, and agent tools,
  hooks and MCP servers disabled. The default pool is Claude.
  A task you type or dictate in New task sends its text once, right after
  saving, with your project names and tags, to fill in the fields you left
  on automatic and a short title for long text
  (`runner/src/task-autofill.ts`). One saved in the iPhone's New task box
  does the same once the runner hears it from Convex, if it was saved in
  the last week; `tasks.json` remembers which it has done (`autoFillHeard`)
  and which were still being filled when it stopped (`autoFillRunning`).
  Making a view on the Tasks page sends the sentence you said once, with
  your projects, tags, list names and a few task titles for each tag
  (`tasks.parseView`); the app then filters by itself, with no model,
  including conditions joined by "or". A sentence typed on the website's
  Tasks page comes to the runner through Convex (a `parseView` command)
  and is read the same way, private folders' projects and titles left out;
  the answer goes back through Convex. One over 2 minutes old isn't read.
  Ask librarian in a task's panel sends what you typed with that task and
  its latest comments, your other open tasks (up to 200), closed ones that
  look alike (up to 40), and your project names (`tasks.ask`,
  `runner/src/task-ask.ts`), on a stronger model as you're waiting. Private
  folders' projects and tasks are left out, and nothing is sent until you
  ask. Asked from the iPhone or the website, the question and its answer go
  through Convex (an `askTask` command); one over a minute old is never started.
  The memory vault's Dreamer and its daily merge pass go the same way, on
  the main Mac's runner only (the memory vault item below).
  It also asks for a few search words for each thread, and threads from
  before that get them in batches of 15 (title, first message and last
  reply), every 2 minutes until each has some, once.
  When a project's notes pass 12,000 characters, the librarian sends them
  the same way to be rewritten shorter, and keeps the old notes in the
  data folder's `project-notes/` (the last 5 for each project). An answer
  that isn't the notes in their three sections is dropped, and the notes
  stay as they were.
  With the `projectTasks` experiment on, once a day it also sends each
  project's open tasks and questions that nobody has changed in a week or
  that are 12 hours overdue, with its brief, notes and latest threads' last
  replies, the same way, and closes the ones the answer says are settled.
  With `taskWorkspace` on, subtasks agents added go instead, whenever all
  their linked threads have finished, to Opus with their parent, comments,
  project state and those threads' last replies; one the answer shows done
  is closed with the proof as a comment.
  Each librarian look also
  checks status-stratified recent sibling threads on Haiku (with an Opus
  second opinion on any proposed relay) to steer running threads, settle
  stale inbox duplicates, or queue quiet notes for the next turn without
  pushing into snoozed, archived, private or outside-tainted threads.
  The last update passed between two threads is kept in `librarian.json`
  for a day and shown to the second opinion, so a repeat is refused.
  A few seconds after you write in a thread, and when a turn ends with a
  card of questions, the same two models are also sent your latest message
  there (with its agent's words just before and since) and, for idle inbox
  threads that name that thread or read alike, their open questions and
  the start of their agent's last message, to tick off any you have
  already settled.
  Emails and messages kept for a thread are in its `thread.json` until its
  agent reads them (at most 10, the newest), as are the ones that came in
  beside the one that woke it (at most 10 more), which the watcher may sort
  once more if it goes back to waiting.
  Each thread's `thread.json` also keeps the GitHub PR and issue, Slack
  and Notion links in its messages (`links`, at most 40, travelling
  with the rest of the file), so a new thread opening with one can be told which thread
  already worked on it. That match is made on this Mac, with no model.
  A sentence typed into the Open Anything box (⌘K) goes to Haiku the
  same way, with one line for each of this runner's threads that isn't archived, the 50 archived ones active most
  recently and the 100 others sharing most words with it: the start of its
  id, its state, when it was last active, its title, the librarian's line
  on where it's up to and its search words. Never a thread in a private
  folder, or one that was in one. While the box is open the runner keeps
  one `claude` started and waiting in the same empty folder
  (`--input-format stream-json`, with the same lock-down as `claude -p`),
  so the answer skips its start-up. Nothing goes to the model until you
  ask; that process is stopped after 90 seconds unasked, when the runner
  stops, and as soon as it has answered, and an ask gives up after 20
  seconds.
  Mike's publishing runner also sends commit messages to Opus through its
  Claude pool when preparing a daily release, to write the plain-language release notes.
  The input includes subjects and bodies of merged commits, including pull requests.
  If that call fails, the signed release still goes out without notes.
- **Housekeeping** (`runner/src/housekeeping.ts`): trims logs, deletes
  week-old copies of pictures pasted into drafts (a sent message keeps its
  own copy) and deleted threads after 30 days in the trash. Archived
  threads keep their pictures unless you set `"archivedMediaDays": <days>`
  in `runner.json`.
- **Build cache cleanup** (`runner/src/build-cache-cleanup.ts`): sweeps stale
  build output hourly (5
  minutes after start, then every hour) and checks free disk space every 10
  minutes and before each runner update build. Removes git-ignored Cargo
  `CACHEDIR.TAG` build folders (such as `desktop/target`) in spare and
  kept-archived worktrees, and in open threads idle for 2 days (2 hours
  when free space is under 10 GiB); removes week-old `update-desktop/target`,
  `update/build`, `check-desktop-target` and non-App-Store `ios-builds/*`
  under `~/Library/Caches/Threadbear`, and week-old `shared-*` folders under
  `~/.cache/threadbear-check/local-builds`. When free space drops below 10
  GiB, clears all non-busy build caches until 20 GiB is free. Skips any
  folder with a held build lock, a live process cwd inside the worktree, or
  a write in the last 30 minutes.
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
  the Mac. A runner that signs releases with a Touch ID key also reads
  whether the screen is locked (`ioreg`'s console session), as it can't
  sign until you've unlocked it. Any runner reads it too when Antigravity
  refuses its sign-in on a model list read, which it does while the Mac
  is locked or asleep, so that isn't reported as a fault. With `releases.delegate`, it keeps a
  weekly signing key and its certificate in `runner/release-delegate*` in
  the data folder, and asks for Touch ID about once a week to renew them
  (`runner/src/release-delegate.ts`). A runner with `releases.publish`
  also notes each of its builds that ran an hour, marked good, in
  `runner/proven-runner-trees.json` (the newest 300), so a busy main's
  release can be an older commit whose runner already ran here
  (`runner/src/proven-runners.ts`).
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
  those files and the scripts they reach to hash them (and lists
  `~/.nvm/versions/node` for the folders a hook may run programs from),
  runs `git ls-files` in the folder to find skills in folders under it
  (when a new thread's page opens, it also lists the folders under it, up
  to 1,000, and stats them again as its first message goes, in memory
  only: `runner/src/look-ahead.ts`), and keeps what you
  trusted in the same `patch-trust.json`. Beside it,
  `patch-trust-unvouched.json` lists worktrees a thread moved from another
  Mac changed the patches or Claude settings of, which Threadbear's own
  checkout's standing trust doesn't reach. And `patch-trust-versions.json` keeps,
  for the last few versions of each patch you trusted, the SHA-256 of each
  file and the repo's HEAD, so a patch asked about again can say what
  changed: for that it runs `git rev-list`, `git cat-file` and
  `git rev-parse` in the folder (`runner/src/patch-changes.ts`).

## What it reads

- When you click a picture panel to open Simulator, the GPUI app looks up
  Apple's Simulator and runs `/usr/bin/codesign --verify` with its
  Apple signature and bundle-id requirement before opening it, and only
  opens one installed in a system app folder. This runs
  off the main thread and does not launch an app with a copied bundle id.
- Whether `~/.local/bin/claude` or a `claude` on the runner's PATH is an
  executable file, following symlinks, to find native, npm and Homebrew
  installs. Only absolute PATH entries are used. An explicit `claudePath`
  or `THREADBEAR_CLAUDE_PATH` takes precedence (`runner/src/config.ts`).
- From your Claude, Codex and Antigravity logins: which account each is (the
  email in `~/.claude.json`, and whether the plan the CLI last saw there has
  lapsed: the free plan, or no billing), a few settings, and the token counts
  in session transcripts, including Antigravity's legacy `brain` transcripts
  and the SQLite conversation files in its CLI and ACP profiles, so it can
  show how much room and model usage each login has (`runner/src/accounts.ts`, `runner/src/token-tally.ts`;
  `THREADBEAR_TOKEN_TALLY=off` stops the counting). It never reads or copies
  login tokens or the Keychain. Each Codex login is asked for its limits a
  minute after start, every 10 minutes, shortly after a Codex turn (at most
  every 2 minutes), and on demand when the Usage panel refreshes, by
  starting Codex's own `codex app-server` for a moment
  (`runner/src/limit-recheck.ts`); that costs no tokens. Each login's CLI is
  asked which models it offers at startup and again every hour
  (`runner/src/runner.ts`, `probeModels`; Codex's `model/list`, no thread or
  tokens). A login with no reading at all (a Codex login
  that hasn't run a turn here, or a Grok one) is asked once, a minute after
  the runner starts (hourly again if that fails). A Grok login is asked the
  same way (then every 10 minutes while it reads as out), by
  starting `grok agent --no-leader stdio` for a moment and sending Grok's
  `_x.ai/billing`, which asks Grok's billing service how much of the plan
  is used; a Grok thread asks its own process the same after a turn that
  ran out, and at most every 5 minutes after others. No session is opened
  and no tokens are spent (`runner/src/adapters/acp/grok-billing.ts`).
- Whether `~/.opencode/bin/opencode`, an
  `opencode` or `cursor-agent` on your PATH, `~/.local/bin/cursor-agent` and
  `~/.local/bin/agent` or an `agent` on your PATH exist and where they really
  lead, and whether `~/.cursor/cli-config.json` exists (never opened).
  Before a Cursor thread below Full access starts, whether Cursor trusts
  its folder: whether a `.workspace-trusted` file exists (never opened) in
  that folder's own folder in `~/.cursor/projects/` (or
  `$CURSOR_DATA_DIR/projects/`), or in one for a folder above it below your
  home folder. A Full access thread,
  and each short Cursor job in an empty temp folder of the runner's (reading
  its models), starts Cursor with `--trust` without that check, so Cursor
  writes that file for the folder itself. The temp folder's is deleted again
  when the job ends (`runner/src/adapters/acp/agents.ts`). When
  a Cursor, OpenCode, Grok or Gemini thread starts, it also reads that
  tool's MCP settings, in your home folder and in the thread's folder, for a
  server with the same name as one of Threadbear's, so a look-alike server
  still asks before running: `~/.cursor/mcp.json`,
  `~/.config/opencode/opencode.json` (or `.jsonc`), `~/.grok/config.toml`,
  and `$GEMINI_HOME`'s `settings.json`, `config/mcp_config.json`,
  `config/plugins/*/mcp_config.json`, `antigravity/mcp_config.json`,
  `antigravity-acp/settings.json` and `antigravity-cli/settings.json`, plus
  `.gemini/settings.json` in the
  thread's folder, and `mcp_config.json` in `.agents/`, `.agent/`,
  `_agents/` and `_agent/` in the thread's folder and each folder above it
  up to its git repository's top, a linked folder's too (each other tool's
  copy is in the folder), each read where it is; such a folder that's a
  link isn't gone into and counts as naming it. A repository's plugins
  there (a `plugins` folder or a `plugins.json`) aren't followed: any there
  counts as naming it, so in that repository Threadbear's own tools ask in
  Gemini threads. Your own `config/plugins.json` is followed to the plugin
  folders it names and the `*plugins*.json` manifests it inherits from,
  wherever they are, 64 of each at most. One it can't follow for certain
  (a network path, more than that, a file, or a link to one, not named
  like a manifest or in Antigravity's sign-in folders) isn't opened and
  counts as naming it, as does a config that isn't a plain file, has
  another hard link, links into those folders (or, in a repository, links
  at all) or is on a network path, and any look that opens more than 512
  files or 4 MB in all. Each file is read once, at its real place. Agent
  Archive's name is looked for the same way.
  OpenCode itself reads
  `~/.config/opencode` and, as it does anywhere, your `~/.claude/skills`; a
  folder's own OpenCode config and plugins are turned off. To show OpenCode's
  tokens and estimated API spend in Usage, `runner/src/token-tally.ts` also
  opens `$XDG_DATA_HOME/opencode/opencode.db`
  (`~/.local/share/opencode/opencode.db` by default) read-only once a minute
  when it has changed, reading only assistant steps' token counts, upstream
  provider/model IDs and estimated USD cost from `session_message` (or
  `message` on OpenCode 1), never credentials, tokens or prompt text
  (`THREADBEAR_TOKEN_TALLY=off` turns it off). The same tally reads Grok's
  `~/.grok/sessions/*/*/usage.json` (each ended turn's token counts and
  time) and Antigravity's conversation files, `~/.gemini/antigravity-acp/conversations/*.db`
  and `~/.gemini/antigravity-cli/conversations/*.db` (each model call's
  token counts and time from `gen_metadata`), never prompts, answers or
  sign-ins. It writes nothing there, except that reading an Antigravity
  conversation with rows still in its write-ahead log can make SQLite's
  `-shm` file beside it. While an OpenCode thread has a
  background sub-agent running, or when you open a sub-agent's transcript,
  `runner/src/adapters/acp/opencode-subagents.ts` also opens that same
  `opencode.db` read-only to check that child session's status (`session_v2`)
  and read its messages and tool parts (`session_message`, `session_part`).
- Whether `~/.local/bin/grok`, `~/.grok/bin/grok` or a `grok` on your PATH
  exists and where it really leads, and whether `~/.grok/auth.json` exists
  (never opened). Grok itself reads `~/.grok`, and as it does anywhere your
  `~/.claude` settings, hooks, skills and `CLAUDE.md`; its threads run your
  own Grok and Claude hooks.
- Whether `~/.local/bin/agy`, or `agy` or `agy_acp_server.par` on your PATH,
  exists and where it really leads, whether
  `$GEMINI_HOME/antigravity-cli/cache/onboarding.json` (for `agy`) or
  `$GEMINI_HOME/antigravity-acp/acp_token.json` (for a `.par`; `~/.gemini` by
  default) exists (never opened), and on an Antigravity thread whether its
  `$GEMINI_HOME/antigravity-cli/mcp` (for `agy`) or
  `$GEMINI_HOME/antigravity-acp/brain/<sessionId>/mcp` (for a `.par`) directory
  exists (never opened, so Antigravity can read its lazy MCP tool schemas
  without tripping an outside-folder approval). Antigravity itself reads and
  writes its own folder there (its sign-in, conversations and settings).
- **Shared memory**, once your Convex deployment is connected: on your
  main Mac, each Claude login's `CLAUDE.md` (the one the memory vault
  writes, once it does) with the memory vault's files (and, only until the
  vault has taken them in, the memory files under `projects/*/memory/` for
  folders in your home folder; after that their copies are deleted from your
  other runners, and marked gone in the deployment), once a minute,
  which go to your Convex deployment with known secret values masked, but
  only while at least one other runner is switched on to get them: nothing
  goes up before you switch one on, and once the last one is switched off
  nothing more goes up, while the deployment keeps the copy it already has
  until one is switched on again, when what changed meanwhile goes (each
  check is one call listing the switches; a backend from before API 144 has
  none, so nothing goes up). On your other
  runners it writes those into each Claude login (`CLAUDE.md`, and
  `projects/<folder>/memory/` while those still go) and Codex's `AGENTS.md`, leaving alone any file
  that was there first, and sends their own new or changed memory files back
  to your main Mac, which saves them under `memory-offers/` in its data folder.
  It keeps the main Mac's copy in `memory-cache/` and what it last synced in `memory-sync.json` there
  (`runner/src/memory-sync.ts`). Another runner gets any of it, these files
  or the Memory vault's, only once your main Mac has switched it on
  (Settings > Runners, Get this Mac's memory, or `tb runner memory`): it asks
  your Convex deployment once a minute, which answers with the files only
  then. Switched off, it deletes `memory-cache/`, each file
  `memory-sync.json` says sync wrote that is still exactly as written,
  in the logins, Codex's `AGENTS.md` and `memory-vault/`, every folder
  in `memory-vault-views/`, ones threads are using included, and the
  vault's git history where the vault there was sent files
  (`memory-vault/.git`, started again from the files left; a Mac that has
  ever been the main Mac keeps its vault history, `wasMain` in
  `memory-sync.json`); a file changed there since, or there before sync, stays. That is
  done once for each time it's switched off (`removal` in
  `memory-sync.json`), and tried again every pass until all of it has gone.
  Never switched on, it writes and deletes nothing, and a backend from
  before API 144, which has no switch, is never asked at all (it would answer
  with every file), nor is one whose API this runner doesn't know yet. Every
  other runner asks once a minute, switched on or not, as that is how it
  hears of an off.
  On your main Mac, the switches
  are read from and written to your Convex deployment
  (`runner/src/memory-access.ts`): from the app (never by a thread), or by
  `tb runner memory`, which a Full access thread on the main Mac can run
  like the other `tb runner` commands.
- **The memory vault** (`runner/src/memory-vault.ts`): keeps one git-backed Markdown memory store in `memory-vault/` in the
  data folder (`global/`, `projects/<id>/` and `repos/<folder>/`), authenticated
  with HMAC signatures in `memory-vault-sigs.json` so direct disk edits are
  never injected or synced, seeded on the main Mac from existing
  `~/.claude/projects/*/memory/` files (below) and mirroring `projects.json`
  into `GOALS.md`, `STATE.md` and `NOTES.md`,
  and injects an index brief pointing to a read-only verified snapshot under
  `memory-vault-views/` into every provider's fresh sessions. A snapshot is
  named by a hash of its files, so sessions with the same memory share one;
  it's removed once no thread active in the last 14 days names it and it's
  an hour old, and never while a runner handover is under way.
  On another runner, all of them go at once when your main Mac switches that
  runner's memory off (the Shared memory item above). A dev runner on a
  data folder of its own, or one made with `--clone-real`, has a vault of its
  own in that folder.
  Agent writes to Tier-1 rule files (`RULES.md`, `global/rules/*.md`,
  `CREW.md`, and a `COORDINATOR.md` left from the removed project
  coordinators) save as proposals under
  `memory-vault-proposals/`, and untrusted or remote
  writes quarantine under `memory-offers/`. On the main Mac the Librarian's
  background Dreamer, every half hour while the Librarian isn't paused or off,
  sends your small model the first and latest few
  messages of threads that have gone quiet (never a private folder's), with
  their scopes' memory indexes, topic file names and a few related topics,
  and writes what it distils into the vault; once a day it sends a long
  index (the index lines, not the notes) to that model to find notes on one
  subject, which it folds into one, and sends the stronger model the full
  text of notes of its own that look like finished work before removing any
  (`runner/src/librarian.ts`, `dream-prompt.ts`, `dream-merge.ts`). On backend API 117 and newer,
  `memory-sync.ts` syncs `vault/...` files across runners through Convex
  (`runner/src/memory-vault.ts`, `runner/src/memory-sync.ts`), to the
  runners your main Mac has switched on only (the Shared memory item above). On the main
  Mac it reads `~/.claude/CLAUDE.md`, `~/.claude/rules/` and
  `~/.claude/rule-topics/` (see "Your global rules come from the memory
  vault" above), and before each session it reads the
  file the thread's CLI loads rules from (the login's `CLAUDE.md`, or its
  `AGENTS.md` unless an `AGENTS.override.md` is there; for OpenCode
  `~/.claude/CLAUDE.md`, unless `~/.config/opencode/AGENTS.md` or one in its
  config folder is there) to tell whether the brief needs the rules too.
  The `CLAUDE.md` it puts up for other runners is the one the vault writes,
  not the file as it is.
  Once per data dir, on the main Mac's runner on its real data dir only (not a
  dev or test runner on a data dir of its own, a copy of the real one, a
  second runner or a virtual runner's box), it reconciles every
  Claude login's `projects/*/memory/` into the vault (reading them, and the vault's git
  history; it never writes there), merges renamed repos' memory as
  runner.json's `memoryVaultAliases` says, keeps what clashes under
  `memory-offers/`, and writes `memory-vault-reconciled.json` (signed with
  the runner's token); that is the only way text from those folders gets
  into the vault. After that, Claude sessions it starts get
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, so Claude Code stops writing its own
  memory folders and agents save memory with the vault's `remember` tool
  instead; a new file that turns up in those folders after that is only
  saved under `memory-offers/`. The threads that change a schedule are kept
  in `schedule-authors.json` in the data folder, so the threads it starts
  answer for them. That file also keeps `outside`
  for a schedule a thread made or changed while an email held it back, so
  every run is held back too (docs/protocol/outside.md, "Outside content").
- Token Stats' files, if you have that app, and any logins you've added
  under `accounts` in its data folder (`claude-1`, `codex-1`...). Also each
  folder listed in runner.json's `claudeLogins`, as for those: its `.claude.json` (for the email),
  `settings.json` (the model) and any old `threadbear-token.json` to move,
  and Claude runs with `CLAUDE_CONFIG_DIR` set to it
  (`runner/src/claude-logins.ts`, `runner/src/accounts.ts`).
- The GPUI app's setup cards, the first time it opens (or from Help > Set
  Up Threadbear): which account GitHub's CLI is signed in as, by running
  `gh auth status` once, and nothing else of `gh`'s. Add on its Your agents
  card makes an empty `accounts/claude-N` folder in the data folder and
  opens Terminal on `claude auth login` there, as the guide's way of adding
  a login does; a folder that was never signed in to is taken away again
  when the cards close (`desktop/gpui/src/hello.rs`).
- Your first name, from your Mac account's full name (`id -F`), so its
  agents know what to call you (`runner/src/user-name.ts`). It stays in
  the instructions your own threads get.
- Whether it has Full Disk Access, by opening macOS's permissions database
  (`~/Library/Application Support/com.apple.TCC/TCC.db`) and closing it
  again. It never reads it. Without the access macOS refuses, with no prompt.
- Whether `Threadbear.app` (or `Threadbear GPUI.app`, the Mac app's old name) is in
  `/Applications` or `~/Applications`, as a Mac with neither is probably one
  nobody sits at.
- The GPUI app, the first time it opens on the data folder: the old Swift
  app's own settings (`defaults export com.mikerosoft.threadbear`) and its unsent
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

If you add a service in Settings > Connectors, the runner starts its own
MCP server on 127.0.0.1 port 8796. It connects to the services you select
and opens sign-in in your browser. Its choices, keys, sign-ins and SQLite
call history live under `secrets/shared-connectors` in the runner data
folder. If you write a `config/search.json` there (optional), it is read
when that server starts: it names Notion data sources for the agents' one
search across your services. That search only makes calls the session could
make itself, each written to the same call history. Setting Slack up with an agent writes the Client ID and Client
Secret you give it to `secrets/clients/slack.json` there (owner-only), read
from the secret cards' answer files, which it then deletes; it sends them
only to Slack, when you sign in and when the sign-in renews. The log includes arguments, which can include message text, for
up to 90 days before pruning. For a connected Gmail account available to Codex, Threadbear
checks the Codex Gmail profile and compares label names and IDs when a
Codex session starts. [Sharing across runners](shared-connectors.md)
requires a separate opt-in on the host and each client. With `sendProvider`
enabled the client includes the provider name in its signed requests so the
host can apply its private `config/provider-access.json` rules. The runner
asks the configured HTTPS host for service status. An explicit `existingHost` in `choices.json`
uses that data folder in place, including its private files, SQLite history
and port. With `replaceGateway` the runner avoids a second set of tools for
the same gateway in new sessions. It leaves CLI settings alone.


| Service | Whose | What goes there |
|---|---|---|
| GitHub's picture hosts | GitHub | When a pull request's panel shows its description or comments, the GPUI app downloads the pictures they name on github.com (a repo's file, or one dropped into a comment) or GitHub's own picture hosts (`*.githubusercontent.com`, including camo, GitHub's proxy for other sites' pictures), and the pictures of who wrote the comments (`avatars.githubusercontent.com`), without cookies, credentials or a proxy (30-second timeout, at most 20 MB each, four at a time). A redirect is followed only to another of those GitHub addresses, and on a Mac only to public internet addresses, as for the dragged picture below. They're kept in memory while the app runs, never written to disk. A picture from any other site is not fetched, so opening a PR can't tell that site you looked. |
| A browser picture's URL | the site you drag from | When a picture dropped on the GPUI composer offers only an HTTP or HTTPS URL, the app downloads it directly without browser cookies, credentials or a proxy (30-second timeout, at most 25 MB). Only public internet addresses outside this Mac and its directly connected networks are used, including after DNS lookups and redirects. It is staged privately until the runner imports it. |
| Your Convex deployment | yours | Thread titles and status, all message text (each message cut at 8,000 characters), one line per tool call, the line a thread writes when its login runs out and it moves to another or waits (your other machines, your phone and your signed-in website are given those, never a shared page), projects, schedules, your logins' emails and usage, whether you're at the Mac, whether this machine is low on memory or disk, and the pictures you paste into a message, up to 10 MB each, so your own website and your other Macs can show them. Those go up as they are, in your deployment's file storage: unlike text, nothing can scrub a secret out of a picture, so a screenshot of something sensitive goes too. `"sync": { "pastedPictures": false }` in `runner.json` keeps them on this Mac. While someone has the website's Runners view open, this machine's CPU, memory and disk use, its processor model, operating system and time since it started, every 10 seconds; with nobody looking, none of that is sent. Photos and videos you send from the phone (compressed to MP4 on the phone; clips over 10 MB split into up to twelve 9 MB chunks, capped at 108 MB per video), and pictures you send from the Mac app to a thread on another of your Macs, deleted once that Mac has fetched them. When the app shows a thread from another of your Macs, this runner downloads the pictures pasted into its messages from the deployment's file storage (25 MB at most each) and hands them to the app; it keeps them in memory and writes none of them to disk. Pictures and videos agents put in their replies or pin, at most 10 MB each, for the phone to show. When you open a design review on the phone, its options' stills (shrunk to fit 10 MB if need be, the copy kept beside the review's own pictures), their videos, sounds and single HTML files up to 10 MB each (HTML is stored as plain bytes and runs only in the native sealed view), the agent's marks, and its words, choices and notes; a review you never open there stays on the Mac. Marks you draw on the phone come down with a small cut-out of the picture each, kept beside the review. Your global `CLAUDE.md`, Claude's memory folders under your home folder and the memory vault's files, from your main Mac once a minute, with known secrets masked, only while you have another runner switched on in Settings > Runners to get them, and only those runners are given them back; after the last one is switched off nothing more goes up, and the deployment keeps the copy it already has (the Shared memory item above). Other images only for threads you share by link. Other tool output and files stay on the Mac, unless you move a thread to another of your machines: then the whole thread, sealed so only that machine can open it, goes through for as long as the move takes. Text has known secrets taken out first: see below. |
| Convex (the Convex panel) | yours | Only for a thread in a Convex project, when its Convex panel opens: the runner's Convex CLI asks api.convex.dev for the project's deployments and a deploy key, the runner asks the deployment whether a kept key still works (`/api/check_admin_key`), and the panel loads Convex's embedded dashboard (dashboard-embedded.convex.dev) with that key. Sign in to Convex goes to auth.convex.dev. For a project on a local deployment (`CONVEX_DEPLOYMENT=local:...`, the one `convex dev` runs on this Mac) nothing is made on Convex: the runner reads the admin key the Convex CLI keeps in the project's `.convex/local/default/config.json`, asks `http://127.0.0.1:<port>` (the port in the project's env file) for `/instance_name` and `/api/check_admin_key`, and the app lets that one dashboard page talk to this Mac's own address (Chromium's loopback permission, given to no other page). (`runner/src/convex-keys.ts`, `desktop/web/src/panel_rules.rs`) |
| Your other Macs, over ssh | yours | Only when you run `tb runner add <name> --ssh <host>` or `tb runner check --ssh <host>` on your first Mac: it reads that Mac's Threadbear `runner.json`, writes its id and the deployment's address there if it hasn't them, writes its new key into that Mac's `secrets/convex-key`, and looks whether that Mac has a deploy key, Convex panel keys or a Convex login (names only, never a key), through your own ssh setup with agent and port forwarding off (`runner/src/runner-keys.ts`). `tb runner audit` asks this Mac's runner for its threads' last seqs and your deployment for what the main key made. `tb runner rotate-owner` sets env vars on your deployment with your deploy key, and, if you give it a Convex team access token for that run (`CONVEX_TEAM_TOKEN`, never kept), asks api.convex.dev for the deployment's deploy keys (their names and dates) before it rotates. |
| Your update build hosts, over ssh | yours | Only from the installed GPUI app, when `runner.json` has `updateBuildHosts` and main's `desktop/` has changed: a copy of your main's files to build it from, rsynced to `~/.cache/threadbear-check/gpui` (or `gpui-update` beside it after a timeout) on the first one that's a Mac and answers, and the two built binaries copied back (`desktop/scripts/stage-update.sh`) |
| threadbear.mikecann.app | Mike (the What's new page) | Only in a fork, while one of Mike's releases is waiting: at each release check (every 6 hours) the runner reads `/changelog.json` (about 20 KB, 15-second timeout, nothing sent with it), and the GPUI app then downloads the pictures of the cards its Updates panel shows (at most 4 MB each, public addresses only), once each while it runs. Nothing from it is run or merged. |
| GitHub | Mike's repo | Release tags fetched every 6 hours (15 minutes after a failed look); the fork at setup; from `tb land`, through your `gh`, a marked workflow's recent runs on main; after a thread pushes, runs `gh workflow run` or `gh run rerun`, or passes `waitForRuns` to `end_turn`, through your `gh`, the workflow runs it set off while any are queued or running (`runner/src/ci-runs.ts`); when you open a PR link or view Highlights' Pull requests in the desktop app, through your `gh`, that PR, its diff, its checks, its repo's merge settings, who wrote its comments and reviews (their pictures' addresses, and whether each is a bot or you), their links and reactions, the comments on its lines of code, and the status/state of PRs a thread links to; when you open a thread on the iPhone app or the website, through your `gh`, the title and state of the PRs its messages link to, which go back through your Convex deployment (a `prStates` command); when a thread's agent ends a turn Done, through your `gh`, whether the PRs it opened or pushed to are still open (`runner/src/loose-ends.ts`, `openPrsOf`); while any PR's auto-fix wand is on, which it is from the start for a PR a thread opens in a repo of the login `gh` is signed in as (or one `prAutoFixAlso` names and `prAutoFixNever` doesn't) unless Settings > Code review > Pull requests is off (`"prAutoFix": false`) (`runner/src/pr-watch.ts`, state in `pr-watch.json`, optional rules in `~/.threadbear/pr-auto-fix.md`), a GraphQL look at the watched PRs that are due one, 40 to a call: each a minute apart in its first quiet hour, then every 5 minutes for a day, 15 for a week and hourly after, and a PR watched by itself is dropped after 30 quiet days; a check-up comment on Mike's check-ups Discussion, through your `gh`, only after you say Send on its card (`runner/src/checkup.ts`); and only when you press its button, a merge, close, reopen, review, the comment or reply you typed, or marking a comment on code resolved (`runner/src/github-pr.ts`). A runner that publishes releases (`releases.publish`) also pushes a settled main and each release tag to your origin, reads that commit's Actions runs from api.github.com (no token), and starts each new release's Mac build through your `gh` (`runner/src/upstream.ts`) |
| index.crates.io | crates.io (Rust's package registry) | With the daily CEF check above, the installed Mac runner reads `/3/c/cef`, the list of published releases of cef-rs (CEF's Rust bindings), so the warning can say whether a newer CEF can be moved to yet. It sends nothing else and keeps only the newest version in `<home>/runner/web-runtime-check.json`. |
| cef-builds.spotifycdn.com | Spotify (CEF's official builds) | The installed Mac runner, only while a web runtime is installed, reads `/index.json` once a day, a minute after starting if due, to warn when this release's CEF pin is over 14 days behind stable (or checks fail for 3 days). Dev runners/tests do not poll; `THREADBEAR_CLI_UPDATES=off` disables it too. It sends no user content and stores the check in `<home>/runner/web-runtime-check.json`. From the GPUI app, only when you press Install web runtime: one download of the pinned build (141 MB), which nothing is sent with. Threadbear will publish its own signed copy later. Chromium itself then goes online only for the pages the GPUI app's web panels show; its own background requests are off (`--disable-background-networking`), and an agent's html and diagrams reach nothing (`desktop/web/src/mac/sealed.rs`). |
| downloads.claude.ai, registry.npmjs.org, github.com/openai/codex | Anthropic, npm, OpenAI | CLI version checks and installs (Codex's archives come from its GitHub releases, verified against signed npm provenance or built-in pins); `npm ci` |
| Anthropic, OpenAI | yours | When you press Draft reply on a pull request, its title, description, latest comments and what's in the comment box go to Opus as a small job, with `~/.threadbear/pr-reply.md` (and the files it names) if you've written one. While its switch reads "PR + this thread", so do the last 40 messages of the thread beside it, without what its tools did, and never from a private folder (`runner/src/pr-draft.ts`). Your threads, through the official CLIs on your own logins, and small jobs' text (titles, summaries, the librarian and fuzzy Wake when…) on whichever pool and provider order you pick in Settings > Models (Claude first, then Codex by default, using isolated `codex exec` with tools disabled). An approval card in a thread on Auto, with the thread's first and latest messages, goes to Opus through the same CLI so it can decide in your place. With Settings > Notifications > Quiet inbox (`"quietInbox": true`, off by default) on, when one of your own threads finishes with nothing for you, your last message to it and the agent's reply go to Opus (or Codex when the pool's Claude logins are out of room) through the same CLI to guess whether you needed to see it (not for a thread in a private folder). Unless you turn off Settings > Code review (`"labReview": false`), a thread's code change, with your message and the agent's reply, goes to your other provider's CLI as a review thread, as if you'd started one (or a fresh session of the same provider, with no other login). After a turn fails because the API couldn't be reached (or an ACP turn stalls while offline or after laptop sleep), the runner itself opens (and straight away closes) a verified TLS connection to that provider's API on port 443 (api.anthropic.com, chatgpt.com, api2.cursor.sh, cli-chat-proxy.grok.com, cloudcode-pa.googleapis.com, or for OpenCode the selected model vendor's API host — generativelanguage.googleapis.com, api.anthropic.com, api.openai.com, api.x.ai, openrouter.ai — falling back to opencode.ai): 5 seconds after, then twice as long each time up to once a minute (resetting to 5 seconds when the Mac wakes from sleep), for at most 24 hours, until one succeeds and the thread carries on. No application data is sent over it; through a proxy (`HTTPS_PROXY`), the proxy is asked to connect to that host (`runner/src/net-probe.ts`). |
| Anthropic | yours | To update Usage, the runner asks Claude Code for plan limits without a model turn. It checks for stale readings a minute after startup and every ten minutes, and when you open or refresh Usage. The CLI uses its regular sign-in and skips the local transcript scan. A year-long token still runs your turns. |
| OpenCode's Zen (opencode.ai), models.dev, and whichever providers you've logged it into | theirs | Only with a thread on OpenCode: that thread's prompts and tool output, through the official CLI, and small jobs' text when a pool with OpenCode logins is picked for them in Settings (according to your provider order, or when earlier providers in the pool are out of room) |
| Cursor (api2.cursor.sh) | theirs | Only with a thread on Cursor: the same, on your own login. Only if you've saved a Cursor user API key as `<data dir>/secrets/cursor-api-key` (or set `CURSOR_API_KEY` for the runner), every 10 minutes and soon after each Cursor turn: the key traded for an access token (`/auth/exchange_user_api_key`), then that token asks Cursor's dashboard for the share of your plan used, your plan's name and your account's email (`GetCurrentPeriodUsage`, `GetPlanInfo`, `GetMe`). Nothing else is sent, the token isn't kept, and with no key nothing goes (`runner/src/adapters/acp/cursor-usage.ts`). |
| xAI (cli-chat-proxy.grok.com and Grok's other services) | theirs | Only with a thread on Grok: the same, on your own login, and small jobs' text when a pool with Grok logins is picked for them in Settings (according to your provider order, or when earlier providers in the pool are out of room). After a Grok turn fails because the API couldn't be reached, the runner opens (and closes) a connection to cli-chat-proxy.grok.com as it does for the others |
| Google (cloudcode-pa.googleapis.com and Antigravity's other services) | theirs | With a thread on Gemini: the same, on your own Google login. When Gemini is set up, also its every-10-minute `/usage` read, which asks Google for your plan's quota. After a Gemini turn fails because the API couldn't be reached, the runner opens (and closes) a connection to cloudcode-pa.googleapis.com as it does for the others |
| Fly.io (api.machines.dev, api.fly.io) | yours, if you set it up | With the `cloudRunner` experiment on, setting up a [cloud runner](cloud-runner.md) calls Fly from your Mac (`api.fly.io`, `runner/src/fly-connect.ts`): it starts a browser sign-in, lists your organizations, makes one app and a key for that app, and ends the sign-in, which is never written to disk. It also asks GitHub (`codeload.github.com`) that this release is there. Your Convex deployment keeps the app's key sealed, and with it makes, starts and deletes the one machine and disk in that app. A thread sent to Cloud gives it, through your deployment, its first message, its repo's address without any credentials, its branch, and your login's email (`runner/src/cloud-starts.ts`). It starts the machine only when work is queued, and reads recent machine events on boot, after shutdown and every 15 minutes while it's awake, for private usage estimates. For per-thread virtual runners, only from your Convex deployment, and only once you've made a virtual runner there (`boxes:setRunnerService`, docs/virtual-runners.md) and set `FLY_API_TOKEN` and `FLY_APP` on the deployment. It makes, pauses, resumes, lists and deletes a Fly Machine for each thread on a virtual runner (`convex/boxService.ts`, `convex/boxProviders/fly.ts`), and every 5 minutes lists them to delete any nobody wants. A machine's environment holds only your deployment's address and a single-use boot token that lapses in 10 minutes, and its tags name the box's rows. |
| Mike's push relay | Mike's | Only when a paired iPhone or Android phone gets a notification (an Android phone's goes on to Google's Firebase Cloud Messaging, from the relay). It's sent from your Convex deployment, not the Mac. The text is encrypted for the phone; the relay sees the device token and thread id (`convex/push.ts`, `docs/push-relay.md`). The first time, your deployment registers with it, giving its own address; the relay keeps that address and checks it by posting a one-time code back to your deployment's `/relay/verify` (`convex/http.ts`). A deployment with an Apple push key of its own (`APNS_*` env vars) sends iPhone notifications straight to Apple's push service instead. |
| A UnifiedPush server (ntfy.sh or whichever distributor the phone uses) | the distributor's | Only with the Android app's F-Droid build paired: each notification is posted from your Convex deployment, not the Mac, to the https address the phone's distributor gave it, encrypted so the server sees neither the text nor the thread (`convex/push.ts` `sendWebPush`, `docs/push-relay.md`, "UnifiedPush"). Private and local addresses are refused. |
| A Connectors gateway | whoever runs it | Only if one is set in `runner.json` or `~/.claude.json`. Its `/health` every few minutes, and once more at the end of a turn where a call to one of its services failed, to see if it needs signing in |
| Agent Archive's repo, its server, and the machines you list for it, over ssh | yours | Only with the archive experiment on: every ten minutes a GET of `/api/health` on the archive server the sync is set up with, with nothing sent but the request. With `archive.repo` set: `git ls-remote` and `git fetch` of that repo every ten minutes, `npm ci` from the npm registry when its main moves, and the built sync copied over ssh to each machine in `archive.pushTo`. The runner sends nothing to the archive itself: Agent Archive's own sync does, to the archive it was set up with, and the archive's own command sends your thread search's words when you search. |
| Sentry | Mike's | Nothing from your copy. Only a copy whose `origin` is Mike's own repo reports errors (`runner/src/sentry.ts`). The installed GPUI app of Mike's repo, on the real data folder, sends its panics, crashes and freezes of 15 seconds or more, each as one POST to Sentry's endpoint with the function names and nothing typed or opened (`desktop/core/src/crash_report.rs`, `desktop/gpui/src/crash_reporting.rs`); it uploads no symbols. The App Store iPhone app sends anonymous crash reports. |

When you choose Decide later in a tabbed review, the runner copies the
remaining options and their media into a new review in the same thread.

On macOS 14+, the review pane renders the selected option's stacked shots inside
a sealed `WKWebView` (`desktop/gpui/native/canvas_webkit.m`,
`desktop/gpui/src/review_window/html_canvas.rs`,
`web/src/review-pane-host.tsx`) using a non-persistent store, a dead proxy
(`127.0.0.1:9`), WebRTC disabled, and a WebKit content rule list blocking all
network loads. The trusted pane loads from `tb-canvas:` (serving only the
embedded pane bundle and allowlisted review stills/media with HTTP Range
support) and accepts bridge messages only from the main frame. Each HTML option
shot renders live and directly interactive inside an opaque
`<iframe sandbox="allow-scripts">` served from its own `tb-card://<token>`
origin backed by `LocalPreviewSite` (single-file digest-checked, zero network,
clipboard/drag/print/file-picker blocked). Each card runs at most four workers
at once (none in a frame inside it or in a worker), ended with its page
(`desktop/gpui/native/card_workers.js`). The app watches the pane from
outside (`desktop/gpui/src/review_window/card_watch.rs`): once a second it asks
the pane which cards are running and how long its main thread was held up (a
50 ms beat in a script world no page reaches, counting each time it's over
25 ms late while the page is in sight, up to 5 seconds at a time), and reads
with `proc_pid_rusage` the processor time and memory of WebKit's web content,
GPU and networking processes (only review panes use WebKit in the app; a
page's Blobs are held in the networking one), and from the IORegistry the GPU
process's graphics chip time (the GPU driver's `accumulatedGPUTime` for that
process's queues, each matched to what it was at the last read, at most 2
seconds a read, a read the registry changed under retried, and one that
still can't be read counting as not read). The chip's time only tells a page
waiting on it is working: it's no budget, as the driver's queues can't be
told apart reliably enough to stop a page on. "Busy" below means, in sight, those processes used a
quarter of a core or the GPU process a quarter of the graphics chip while
the pane waited, and out of sight the web content process alone (the other
two may be working for another pane). The pane is stopped if it doesn't answer for 5 seconds
while they're busy, or for 20 seconds in sight whatever they're doing; if,
while they're busy, it's held up more than 15 seconds in all of any 30 (in
sight all the while by the beat, busy from the ask before, else by how long
its answers took; the
first time in a review it's only loaded again, with nothing held: heavy
pages loading over and over can add up to it too); if they use more than 25
seconds of processor time in any 30, or more than 2 GB together (each at
its most since the last read, if that rose, after the first); or if its process
crashes or WebKit ends it over a limit while in sight, or out of sight while
cards were running, over WebKit's own limit, or for a crash or an ending
WebKit doesn't explain over 1 GB (macOS ends a process out of sight to free
memory, and WebKit calls that a crash). An ending the app asked for never
counts. The app then kills the
web content process (SIGKILL, only after checking it's WebKit's WebContent
process) and the networking one if it holds more than 256 MB, and once it has
ended loads the pane again, showing the cards to blame as their stills with a
line saying why, for as long as the app runs. After three stops a review's
pages show as stills, and after five the pane draws the review itself; stops
are counted per review for as long as the app runs, and after ten stops of
pages in all its reviews (a stop with none running isn't theirs) no review's
pages run until the app is opened again. MediaRecorder, WebCodecs, media
sources and WebGPU are off in the pane (WebKit's settings, checked before the
pane is used, and the card and worker guards), speech is taken away from
cards, and a card's policy has `media-src 'none'`, so no card keeps the
Mac's media encoders or decoders, or speech, busy outside the budget. A card
that keeps the graphics chip busy without holding the pane up, or makes
macOS's compositor work hard, isn't stopped while the pane is in sight (out
of sight its pages are taken down after 10 seconds). If the
processes can't be read for 10 seconds, no page runs until they can. "Out of
sight" includes the window minimised or covered and the app hidden. Any other
ending while the pane is out of sight isn't counted, and the pane loads again
when it's back. Out of sight for 10
seconds, the pane's pages are taken down (their workers end with them) and
load again when it's back. A
card's own pictures are charged to its page's request and byte budget, and
one refused for good isn't decoded again. Videos and sounds play inline with
native controls. On Windows, Linux, and older macOS, the review pane renders
pictures, hand-drawn agent marks, and notes directly in GPUI
(`desktop/gpui/src/review_window/pane/native_body.rs`) and opens clips, sounds, and
pages through the open gate. When opening a design review from a thread on
another runner, this runner downloads its stills, clips, sounds, and single HTML
files from your Convex deployment into a private local cache folder
(`cache/remote-reviews/`, `0700`/`0600`) and displays them through the same
sealed review pane.

An HTML file opened in the side pane (a mockup or report an agent made,
a page in a project) talks to nothing. The app shows the page in its web runtime, from an
address of its own (`https://<token>.preview.threadbear.invalid/`) that
never resolves, serving the same files; every other request is cancelled
before it starts, its proxy goes nowhere, clipboard/drag/print/file-picker
are blocked, and inline scripts run automatically once Chromium is running
sandboxed inside the app bundle (`desktop/web/src/preview_rules.rs`,
`desktop/web/src/mac/preview.rs`).

On the Mac itself, a web link you click in the app first goes to
BrowserBear's socket (`~/Library/Application Support/BrowserBear/browserbear.sock`),
if you have BrowserBear, to ask whether an agent's Chrome tab is already
on that page (`desktop/gpui/src/agent_browser.rs`). Only the link goes there, and only a
web address.

When Google Chrome is your default browser and is running, a web link's
right-click menu asks BrowserBear, over that same socket, for Chrome's
open windows in the profiles it's in: each window's profile name and
email, and its tabs' titles, addresses and icons (from Chrome's own icon
cache, through BrowserBear's extension). It waits a quarter of a second at
most, and keeps nothing once the menu closes
(`desktop/gpui/src/agent_browser.rs`, `chrome_windows`). With more than
one window, the menu lists them. Choosing one asks BrowserBear to open the
link as a new tab in that window and bring it forward, only ever for a web
address; if it can't, the link goes to your default browser. Threadbear
doesn't read Chrome's own files for this: macOS keeps other apps out of
them. Without BrowserBear, the menu reads Chrome's `Local State`
(`~/Library/Application Support/Google/Chrome/Local State`) where the
system allows it, for the profiles with a window open, their names and
account pictures, and offers "Open in Chrome: <profile>" instead. Choosing one runs
`/usr/bin/open -na "Google Chrome" --args --profile-directory=<profile> <link>`,
only ever for a web address. Nothing else of Chrome's is read.

The Browser panel also uses that private socket to list the pages agents
associate with threads, ask for a small still of each and bring a page's real
window to the front (`desktop/gpui/src/agent_browser.rs`), looking at `agent/tabs.json` and the
socket every 0.75 seconds while BrowserBear is running (every 5 seconds
while it isn't, to notice it start), and asking for a still every 3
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
other than this Mac to read them on. Threadbear never turns it on or asks about it
by itself: `tb settings full on|off` or Settings > Phone & browser > Full sync sets it. An
update never changes it; a Linux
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

The publishing runner also keeps `<home>/release-builds-requested.json`, the last 32
release tags and whether their Mac builds are pending or requested on GitHub's `main`. A failed dispatch
retries at the next hourly release check. This file contains tag names only.

**Agent plugins** (`runner/src/agent-plugins.ts`).
Threadbear stores your added local plugin folders and trust
digests in `<home>/agent-plugins.json`, keeps per-plugin writable `PLUGIN_DATA`
folders under `<home>/agent-plugins-data/<id>/`, keeps a read-only copy of each
trusted plugin folder (what its MCP servers start from and its skills are
linked to) under `<home>/agent-plugins-snapshots/<digest>/`, removed when it's
trusted again or removed, and records the exact skill
symlinks it creates in `<home>/agent-plugins-links.json`. Enabled, trusted plugins link
the snapshot's `skills/<name>` folders into existing `~/.claude/skills`, `~/.codex/skills`
and `~/.config/opencode/skills` folders (never overwriting user-owned skills),
re-checked as each session starts
and pass trusted `mcp.json` servers into new threads. Turning a plugin off or
removing it removes its Threadbear-managed skill symlinks and stops injecting
its MCP servers.

With the **Plugins** experiment on, a plugin can add buttons and panels too
(docs/protocol/plugins.md). `agent-plugins.json` then also holds what you allowed
each to reach, the projects it's on for and its last ten versions, with a
read-only copy of each version in `agent-plugins-snapshots/`. The runner reads
`.threadbear/plugins.json` at the top of the repos your threads are in and your
projects have, and in your home folder, and the folders of the plugins it suggests, to list them. It
runs none of them.

For a new stable Codex release, Threadbear checks the launcher and platform
package against signed provenance from the npm registry. It verifies the
Sigstore signatures against bundled roots, checks OpenAI's GitHub release workflow
and tag, and matches both downloads against their signed SHA-512 digests before
extraction. Older releases with built-in SHA-256 pins keep those checks. No npm
lifecycle scripts run. The desktop model picker asks for a fresh list from local
Claude, Codex and OpenCode logins when opened, at most once a minute per login.
A Claude or Codex version change triggers a fresh read for that provider.
The 10-second login scan also checks if the Claude executable changed on disk.
OpenCode checks effort levels in the same temporary session after listing models.
Codex compatibility checks run with an isolated home and minimal environment. The runner
sends Claude no sandbox settings (since 17 Dec 2026), so Ask, Auto and Plan
Claude shells run as your user unless you turn on Claude Code's own sandbox in
your Claude settings. Every Claude session is given auto mode rules as flag
settings, naming the runner's secrets directory, the rest of the data folder,
where a link straight in the data folder leads, the email watcher's scripts
and `.threadbear` folders as off limits; below Full access the runner also
refuses a command or file tool naming the secrets. `ask_secret` answers are
in a folder beside the data folder, so a thread's commands can use one in
every mode, while no file tool below Full access reads, lists or changes
them. A `runner.json` that's a link is replaced
by a plain copy of the file it points at the first time the runner reads it,
so settings are only ever read from the data folder.

`secrets/process-registry-key` is a random key generated locally, separate from the
runner bearer. It signs fresh-nonce process-registry replies during local handovers.
Ask/Auto file tools also cannot write the managed CLI cache under `tools/`.

Cached Codex installs keep the pinned archives they were extracted from, in
`tools/codex/<version>/archives/`. The runner verifies the saved signed bundles
(`provenance.json`) offline at startup. Reuse checks each archive against its
verified digest and every file under `node_modules` against that archive's contents,
rehashing files whose kernel identity changed. The archives are read a megabyte at a
time on a worker thread, with the installed files, once per runner start; the start
waits for that before its first CLI statuses without blocking the event loop, and the
archives are never held whole (holding Codex's took the runner past 1 GB). In box
mode, where no worker runs, that read-ahead streams in the runner's own thread, and an
archive it hasn't read (a copy just installed) is read whole there. No local key vouches for the cache,
so nothing a same-user process can read lets it approve altered bytes. Verified
archive bytes go to tar through stdin from runner-owned memory,
so a pathname replacement cannot swap an archive after verification.


When you choose **Share preview** in a file pane, the app sends the bytes
already displayed to its runner, which uploads a private snapshot to the
connected Convex deployment. It uses the thread and original path to find
the copy on another runner. Sharing again replaces it. Removing the shared
copy or deleting the thread removes its stored snapshot.
