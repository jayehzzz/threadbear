# A worktree per thread

Several threads work on a repo at once. Each gets a git worktree of its own,
commits there, and lands its branch on main with `tb land`, which checks it
first. This doc is the contract: what happens, and what to do when it
refuses. Why each rule is there, with the dates and numbers, is in
[the history](archive/thread-worktrees-history.md), the doc as it stood on
21 Dec 2026. A "History:" line below names the section there.

## Opting in

Only repos that ask, in `.threadbear/worktree.json`:

```json
{
  "setup": "./scripts/setup.sh",
  "check": "./check.sh --quick",
  "teardown": "./scripts/teardown.sh",
  "keep": ["desktop/target"]
}
```

All are optional, and `{}` is enough for a worktree per thread.

- `setup` runs in the new worktree before the first turn. One script in the
  repo and plain words, as it runs by itself (docs/protocol/trust.md,
  "Trusting a repo's patches").
- `check` is run by `tb land` before main moves; a failure stops it.
- `teardown` runs in the worktree's root when the thread is archived or
  deleted, before the cleanup. Held to the same trust rules as `setup`.
- `keep` lists build caches a reused worktree keeps (below, "Reusing
  worktrees").

It's data, at most 64 KB, and a name it doesn't know is ignored. Nothing in it
counts until you trust it, once for the repo: the button above the message box
says "Setup script to trust". A yes to the repo's patches doesn't cover it.
Threadbear's own checkout never asks.

A patch (docs/protocol/patches.md, "Patches") can say the same in its
`worktree`, for a runner from before the file (23 Dec 2026), and does until
patches go. The nearest folder up from the thread's wins, and in one folder
the file comes before a patch. Home's `~/.threadbear/` never counts: worktrees
are the repo's choice. The repo is the git toplevel of that folder, and its
main checkout is the one with `main` checked out. Below, "the patch" is
whichever of the two it was.

`setup`, `check`, turn hooks and the runner's own update builds run at
runner.json's `jobPriority`: `low` by default (`nice -n 10`), `background`
(macOS's `taskpolicy -b`, which Mike's runners use) or `normal`
(`runner/src/background.ts`). Action buttons you press run as normal.

## A new thread

A new thread in an opted-in repo gets a worktree on a branch of its own,
`thread/<id8>` (the thread id's first 8 characters), made from main. With
`keep` it's a reused slot, `<repo>-threads/slot-<n>`; without, a new folder
`<repo>-threads/<id8>`. The thread's folder is the same subfolder of it as
the one asked for. `setup` runs in its root before the first turn, from the
worktree's own copy of the patch and only when that copy is trusted; a
failure is shown and the turn starts anyway. If the worktree can't be made,
the thread starts in the main checkout and says why. `threads.create` takes
`worktree: false` to skip all this. The agent is told its worktree's path and
branch in its system prompt.

The worktree is the thread's alone. Commit there, never in the main checkout
or in another thread's worktree, and stage your own paths by name.

A thread started outside the repo borrows one:

- `./borrow-worktree.sh` in the main checkout prints the path of a spare,
  on a branch of its own (`thread/borrow-<slot>-<time>`). Work, commit and
  run `tb land` there.
- Once it has landed, `./borrow-worktree.sh --give-back <dir>` hands it back
  for the next thread. It refuses while the branch has a commit main hasn't
  got (by id or by patch).
- Never `git worktree add`: a fresh folder builds everything from scratch.

Run in a thread, `tb land` lands the thread's own worktree from that
worktree, from the main checkout, or from a folder outside git. From any
other checkout the folder wins, so a sub-agent's `tb land` lands the
sub-agent's own worktree. It refuses another thread's `thread/<id8>` branch
(`THREADBEAR_THREAD_ID= tb land` lands it anyway). It also lands Claude
Code's own worktrees, `.claude/worktrees/<name>` on `worktree-<name>`.
History: "A folder a thread works in is never lent", 11 Nov.

### node_modules

In this repo each worktree's `node_modules` is a link to the main checkout's
(`worktree-setup.sh`). Changing a `package.json`? Replace the link first:
`rm runner/node_modules` (no trailing slash, so only the link goes), then
`npm ci` there.

The main checkout's installs follow main. After `tb land` or
`scripts/sync-main.sh` moves it, and when a worktree is set up or borrowed,
each install behind its `package-lock.json` is rebuilt
(`runner/src/main-installs.ts`; `node runner/src/main-installs.ts <main>` by
hand). It's an `npm ci` of main's commit in the runner's data dir, renamed
in, and only for a commit a landing, a fetch from GitHub or `tb updates
approve` vouched for. npm never runs in the checkout, so nothing uncommitted
there reaches it or stops it.
History: "A new thread", 8 Dec.

## Landing

Run `tb land` in your worktree (`runner/bin/tb` if `tb` isn't found). From an
agent, run it in the background with a 7200000 ms (two hour) timeout and
collect its result: waiting landings are checked together, so expect up to
two checks' wait. The Land chip has an hour. Don't snooze or archive the
thread while it waits.
History: "Landing from below Full access", 28 Nov.

What it does:

1. Refuses with uncommitted changes in the worktree, naming the files.
2. Rebases the branch on main. A conflict undoes the rebase and names the
   files: sort them out, commit, and run `tb land` again. A merge or a
   format commit changes this step (below, "Merges and format commits").
   It refuses a commit whose `Important:` line git doesn't read as a
   trailer (it must sit in the last paragraph, with `Co-Authored-By`). It
   says in one line when a watched GitHub workflow is red on main, and
   lands anyway (below, "Red on GitHub").
3. Takes the landing lock, `threadbear-land.lock` in the repo's common git
   dir, and does steps 1 and 2 again on the main it finds. Only the lock's
   holder moves main, and only to a commit its check passed. The lock goes
   when the command exits, even on a crash. Separate repos never block one
   another. While it waits it's in the queue (below, "Landing together").
4. Runs the patch's `check` on the rebased branch (below, "Where checks
   run"). A landing that changes no file skips it. Changing the branch, or
   leaving changed or untracked files, while the check runs stops it.
5. Fast-forwards main in the main checkout. The main checkout has to be on
   `refs/heads/main` with nothing half done (no rebase, merge, cherry-pick,
   revert or bisect). If it has uncommitted changes in files the landing
   touches, git refuses, `tb land` names the files, and nothing moves.
6. Prints what landed, and pushes only where runner.json's
   `pushAfterLanding` lists the repo (below, "Syncing main with GitHub").

The branch stays after landing, and the next `tb land` lands only what's new.
`tb land --dry-run` stops before main moves. `tb land --full` asks for a
check that reads no pass records.

When it refuses it says why and what to fix: commit your changes, sort out
the conflicting files, fix the check, or wait for whoever has uncommitted
changes in the main checkout. A failed check ends with the `./check.sh
--only "..."` that runs just what failed, from the checkout's top: use it to
see your fix work, then commit and run `tb land` again. The same commit on the
same main isn't checked twice: `tb land` refuses at once, saying what failed
and when (`failedBefore`, `runner/src/land-queue.ts`). That's only when its
own check finished with a step failed: not a timeout, a host in trouble or
files changed under it, nor when `THREADBEAR_CHECK_HOST` says where to check. `tb land --again`
checks it anyway, for a failure that wasn't the branch's. Don't edit the
worktree while its own `tb land` is still running: it uses it for retries.

On a runner with `followOrigin` on, `tb land` refuses in the repo the runner
follows, as that main has to stay GitHub's. On Mike's Hetzner Cloud runner
git may push only `cloud/**` branches: push the work as `cloud/<topic>` and
let the main Mac land it.

Landing by hand, without `tb land`, holds the same lock for the whole
rebase, check and fast-forward, or it moves main under a check that's
already running. From the worktree, on a Mac (Linux: `flock -x`):

```sh
/usr/bin/lockf -k "$(git rev-parse --git-common-dir)/threadbear-land.lock" /bin/sh /path/to/landing-script
```

The script rebases on current main, runs the checks on that, and
fast-forwards main, stopping on any failure. It never calls `tb land`, which
would wait on its own lock.

### Merges and format commits

- A branch with a merge commit on it (a release of Mike's brought in,
  docs/bringing-in-updates.md) is never rebased, as that would flatten the
  merge. If main has moved, main is merged into it instead. It's never put
  in another landing's group check: it's checked by itself.
- A format commit on main (listed in `.git-blame-ignore-revs`, like
  `cargo fmt --all` over desktop/, or a tool that moves text between files,
  marked `# format-tool:`) would conflict with everything the branch changed
  there. So each of the branch's commits is made again in formatted terms
  (`runner/src/format-replay.ts`), and only real conflicts are left.
  `scripts/replay-over-format.sh` does the same in the worktree and stops
  at the conflict for `git rebase --continue`.
- Only a tool main's own `.git-blame-ignore-revs` already lists (command,
  paths and config exactly) is ever run, with config the branch hasn't
  changed, and never on a tree that brings its own toolchain file, cargo,
  mise or rtx config, `.config` folder, or a link where it formats.
- A branch that adds or changes a command in that list, or a config file one
  runs with, stops with what changed shown. It lands only with `tb land
  --allow-format <id>`, using the id it gives (the Land chip never passes
  it), and it's always checked by itself, never in a group.

History: "Landing", step 2.

### Landing from below Full access

A thread below Full access doesn't move main or run a repo's check without
the user's say-so, and a sandboxed shell can't run the check anyway. There
`tb land` runs a read-only preflight (clean tree, trailers, a conflict
preview, no `.threadbear/` patch changes) and asks the runner to land that
exact commit. Run it in the foreground so the turn stays open while the
approval card waits. The card names the branch, commit, changed files and
the main checkout's check command, and says if the branch changes that
check or its setup. A branch that changes `.threadbear/` patch files is
refused: review it and click Land, or switch to Full access. Once allowed,
the runner checks the commit and main haven't moved, then lands it alone,
running the check in a fresh clone the agent can't write to.

### A landing outlives its tb

The `tb land` you run starts the landing in a process of its own and
follows it (`runner/src/land-detach.ts`), so a tool time limit or Ctrl-C
stopping your `tb land` doesn't reach it.

- Stopped before it holds the lock, the landing leaves the line and says
  how to rejoin.
- Once it holds the lock, its check, fast-forward and push finish anyway,
  and the `tb land` says where its output goes on (`$TMPDIR/tb-land-*`). A
  `tb land` run again in that worktree waits for it, then says what landed.
- A thread waiting on its own `tb land` ends its turn without snooze, and
  gets a turn when it ends.

History: "A landing outlives its tb", 18 Nov.

### Red on GitHub

GitHub's workflows run what the check hosts can't (Windows, GitHub's Macs,
Android). A workflow is watched when its file has this line:

```yaml
# tb land: hold while red
```

Red on main holds no landing. `tb land` says in one line when a watched
workflow whose `on: push: paths:` match the branch is red on main, and
which fix thread is on it, then lands as usual. `--despite-red` is still
taken and does nothing. `tb red-watch --quiet`, run every 10 minutes by a
schedule's check on Mike's Mac (`runner/src/red-watch.ts`), starts one fix
thread per red stretch and sends it each newer failure and the news when it
passes. A run cancelled because a job hit its `timeout-minutes` counts as
red; one cancelled for a newer push doesn't. To watch a copy of your own,
make a schedule that runs `tb red-watch --quiet` as its check every 10
minutes in the repo's folder.

GitHub Actions is an extra a fork turns on if it wants, never what lands
main: every workflow's jobs run only in `mikecann/threadbear` (or when
started by hand). The check that lands main is `tb land`'s.
History: "Red on GitHub", 10 to 25 Nov.

## Where checks run

- With a check host (`checkHost` or `checkHosts` in runner.json, or
  `THREADBEAR_CHECK_HOST`), `./check.sh` copies the checkout to a host,
  runs there and brings back failed steps' logs (`scripts/check-remote.sh`;
  docs/dev-tools.md, section 4). A landing's check goes ahead of anything
  else waiting on its host, the hosts are tried in `checkHosts` order, and a
  check that needs a Mac is split across a Linux host and a Mac when both
  answer. Landings waiting together are checked together (below,
  "Landing together").
- With a check host set but none reachable (travelling, just woken),
  `check.sh` exits `CHECK_HOSTS_OFFLINE` (68) and `tb land` waits for a
  host, backing off up to 15 minutes of awake time. It never runs the check
  on this machine instead. The runner's self-update does the
  same: it tries again later rather than running its checks here.
- With no check host (a fork that set none), `tb land` checks each
  landing by itself on this machine at the runner's `jobPriority`, never
  in a group with others.
- A check no host could run (exit 69: each host ran out of disk or had
  no room) is nobody's failure. Nothing is run alone or halved, the holder's
  `tb land` stops with the hosts' lines, and the rest go on in the line.
- A runner unit-test file that fails is run again by itself before the
  step fails; if it passes then, the times log says `secondRun`. A runner
  unit-test run that fails without saying which file failed gets one more
  run of that step before the check fails.
- Every wait has a limit: an active check 45 minutes (`checkMaxMs`), the
  wait for the lock 3 hours of awake time (`waitMaxMs`), and 12 rounds of
  checks (`maxRounds`).

The runner's self-update builds a commit without running its own checks
again only when a landing's check of that exact commit passed on a check
host (docs/dev-tools.md, "The runner updating itself"). A check that ran in
a worktree on this machine doesn't count: that worktree shares the main
checkout's `node_modules` and has files git ignores that a clean build
wouldn't.

A release brought in from Mike's repo still gets the full `./check.sh --all`
(docs/bringing-in-updates.md).
History: "Landing together", 13 and 23 Nov.

### Landing together

With a check host, landings that have to wait don't each get a check of
their own (`runner/src/land-queue.ts`):

- Before waiting for the lock, a landing writes an entry in
  `threadbear-land-queue/`, beside the lock, and holds it while it waits.
- Whoever takes the lock next stacks everyone waiting on main, first come
  first, with its own branch on top, without touching their worktrees.
  It checks that stack once and fast-forwards main to the top. Each of the
  others finds its result in its entry within seconds, moves its branch to
  what landed, and exits.
- An entry is left out, to be checked later, if it asks for a different
  check, its worktree has moved on, it doesn't stack cleanly, its `tb` has
  gone before any check of it started, or it's set aside to be checked
  alone. A dry run, a branch with a merge and an `--allow-format` landing
  are never in anyone's group.
- One whose `tb` dies during the check still lands, as long as its branch
  still has what it asked to land. Once a check has included it, it's
  carried in the line until it lands, is refused, fails two group checks
  (`CARRIED_MAX_FAILS`) or 2 hours go by (`CARRY_MS`).
- A `tb land` stopped while it waits for the lock leaves the line, and says
  so with how to rejoin.
- While it waits a landing says whose check is running, how many are ahead
  and roughly how long it has to go, every three minutes.
- When main moves while a landing waits, it looks (in git's objects, not the
  worktree) at whether the branch still goes on. If its rebase would stop at a
  conflict, it leaves the line then and names the files, as its turn would
  have. When it can't be sure (a check of it has begun, a merge or a format
  commit is involved, either side changed `.gitattributes`, git's
  `diff.algorithm` is set, git fails), it waits for its turn as before
  (`clashesWith`, `runner/src/worktrees.ts`).
- In this repo `tb land` first scans the rebased branch for unused exports
  when code changed, then runs the few quick tests that break landings most
  (`runner/test/quick-guards.txt`, about 6 seconds) in the worktree. A branch
  that fails either never joins the line. Fix it in the branch and land again.
  The quick tests are left to the full check on Windows, and when the
  worktree's packages aren't the ones its `package-lock.json` asks for.

If a group's check fails, nothing lands. The holder looks for the landing
that broke it (next section). When that can't say, the group is halved:
the holder goes again with the first half, and the rest wait. An
individual landing is only refused when its own check fails, so the rest
land. So a landing waits for at most the check that's running and the next,
unless one fails.

With no check host there's no group: each landing is checked by itself.
History: "Landing together", 12, 13, 18 and 23 Nov.

### Finding who broke a group

- A failed `./check.sh` ends with `To run only what failed again:
  ./check.sh --only "..."`.
- The holder runs just that on main first (every step it names, as
  `--all`), then on each landing replayed onto main by itself, in a clone
  of its own (`threadbear-land-alone/` beside the lock), on the host the
  group failed on and no other.
- What main fails by itself is blamed on nobody. A landing that fails
  alone is refused at once with that run's output: its `tb land` exits 1.
  The holder's next check has itself and those that passed.
- If every landing passes alone (two only fail together, or a test is
  flaky), or a run says nothing either way, the group is halved.
- It takes about one check's time at most. Each run leaves a line in the
  times log with `alone: true`.
- After a halving lands without some of the group, those left out are set
  aside (`alone`) and checked by themselves.

History: "Finding who broke a group", 16 to 18 Nov.

### What passed before is skipped

`check.sh` records each step and each runner unit-test file that passes,
under a key made from what it read (`scripts/check-cache.mjs`), and skips it
while that key has a pass from the last week. The line still says ok, and
when it passed.

- The key is the content of the files read, the command, the tool's
  version, Node's version and the system: never a commit, so a pass counts
  across worktrees and rebases, and a Linux pass never counts on a Mac.
- A test that reads a file by a name it builds some other way is missed:
  put the whole path in a string in the test.
- `--all` reads no records, and nor does `--fresh` (`tb land --full`) or a
  run looking for who broke a group. GitHub's runs keep none.
- Records are each machine's own (`~/Library/Caches/Threadbear/check-passes`
  on a Mac, `~/.cache/threadbear/check-passes` elsewhere). Turn them off
  with `"checkPasses": false` in runner.json or
  `THREADBEAR_CHECK_PASSES=off`.
- In a fork, a test file whose every input matches Mike's newest release
  already in HEAD is skipped as passed there
  (`THREADBEAR_CHECK_TRUST_RELEASE=off` turns that off).
- Files that failed last time run first, then the slowest.

History: "What passed before is skipped", 21 and 22 Nov.

### Where a landing's time goes

Every check, passing or failing, leaves a line in
`threadbear-land-times.log`, beside the lock in the repo's common git dir:
when, branch, commit, `ok`, `seconds`, how long it waited, the host, the
steps and their times, `together` (the other branches in the check), and
`intact` (the worktree was unchanged when it ended). A failure has `exit`,
and `failedClean` when it was the commit's own (same worktree, no trouble on
the host), with the main it was on as `base`, a dry run `dryRun: true`, a step that passed on a second run of its failing
files `secondRun`, and a run looking for who broke a group `alone: true`.
A branch the quick tests turned away has only `quickGuards` (the files) and
`tookSeconds`: it was never checked. Rows with the same `landingId`, in
`attempt` order, show what held a group up. Past 1 MiB it's cut to the newest 1000 lines. It stays on this machine,
and a log that can't be written never stops a landing.

The runner's self-update reads it for proof that a commit's check passed on
a check host (above, "Where checks run").
History: "Where a landing's time goes".

## Cleaning up

When a thread with a worktree is archived or deleted, the patch's
`teardown` runs first, once per archive, from the worktree's own trusted
copy of the patch. A failure is shown and never stops the cleanup, and a
teardown should be safe to run twice. Then:

- If the branch is on main (by id, by patch, or merging it would change no
  file), the worktree is removed, or kept as a spare (below), and the branch
  deleted.
- Otherwise both stay, with a note saying how to land or drop them. A daily
  sweep tries again, and two days after archiving a cleanup thread looks at
  what's left and asks only about real unlanded work.
- The cleanup waits for the thread's turn-end hooks, and only touches the
  folder while it's still a checkout of the thread's own branch, never
  through a link.

A thread brought back after its worktree went gets a fresh one from main.
History: "Cleaning up", 7 and 9 Nov.

## Reusing worktrees

A patch's `keep` lists build caches a worktree keeps, so a reused one builds
warm.

- With `keep`, worktrees are `<repo>-threads/slot-<n>`. A landed one is
  detached, its branch deleted, and locked as a spare (`git worktree lock
  --reason "threadbear spare"`), up to six (`MAX_SPARES`); past that it's
  removed.
- A new thread, or `borrow-worktree.sh`, claims a spare by renaming git's
  `locked` file away, so two never get the same one. Then `git reset
  --hard`, `git clean -ffdx` sparing the kept folders, and a new branch from
  main. A spare with changes to tracked files is passed over: someone is
  working there.
- A worktree that has to stay can't be a spare, so its kept folders are
  deleted. An hourly sweep (`runner/src/build-cache-cleanup.ts`) clears
  idle Cargo build folders, harder when free disk drops below 10 GiB.
- A thread never goes back into a folder that has been another's since: it
  gets a fresh worktree from main instead.

History: "Reusing worktrees", 29 Oct, 8, 13 and 16 Nov.

### Borrows nobody gives back

- `borrow-worktree.sh` has no cap, and writes who borrowed in
  `<worktree's git dir>/threadbear-borrow` (`thread=`, `home=`, `branch=`,
  `pid=`, `scratch=`, `at=`).
- The runner (`runner/src/borrows.ts`), two minutes after it starts and then
  hourly, takes back a borrow whose borrower has gone: its process ended,
  its thread archived, or a quiet day with neither recorded.
- It never takes a live process's or an open thread's borrow, or one with
  work in it (changes, untracked files, commits not on main, a rebase or
  merge half done, a process inside it). A scratch borrow whose process has
  gone is reset to main first.
- Taken back is what `--give-back` does.

History: "Borrows nobody gives back", 17 Nov.

### A folder a thread works in is never lent

- Nothing hands out a slot an open thread's folder is in.
  `borrow-worktree.sh` asks `runner/src/lived-in.ts`, which reads every
  runner's thread records, and makes a new slot when a record can't be
  read.
- A thread whose folder is a slot that went to someone else after it moved
  there never carries on in it: it moves to a fresh worktree from main and
  is told.

History: "A folder a thread works in is never lent", 22 Nov.

## Moving main

### Syncing main with GitHub

Main on this machine moves by `tb land`; GitHub's moves by pushes and merged
PRs.

- With the main checkout in runner.json's `pushAfterLanding`, each landing
  fetches GitHub's main while still holding the lock. It pushes when
  GitHub's is behind. When GitHub's has commits of its own it merges them
  in (never a rebase), checks that merge, then fast-forwards and pushes. A
  conflict or failed check leaves main as it landed and isn't tried again
  for that GitHub main for six hours.
- `scripts/sync-main.sh`, from any checkout, does it by hand. When only this
  machine's main has moved it pushes at once. When only GitHub's has, it
  fast-forwards. When both have, it rebases this machine's commits onto
  GitHub's in a borrowed worktree under the lock, runs `./check.sh
  --quick`, and moves main and pushes only if that passes.
- Don't rebase main in its own checkout: `tb land` refuses while one is in
  progress there, and the landings queue behind you.

History: "Syncing main with GitHub", 13 and 17 Nov.

### The git hooks

Three hooks in the shared `.git/hooks` stop main moving by hand:
`pre-push`, `reference-transaction` and `pre-rebase`
(`scripts/git-hooks/`).

- They're installed only from main's committed copy, never a worktree's or
  an edited file, and ours are replaced whenever the bytes differ: no
  version number decides. That happens at setup (`worktree-setup.sh`, through
  `scripts/git-hooks/install.sh`) and after every landing and every sync
  of main. Editing a hook in your worktree changes nothing until it lands,
  a hook main doesn't have yet isn't installed, and there's no number to
  raise when you change one. To try a change first, run the hook directly
  or in a test.
- Someone else's hook (even one that calls ours), a `core.hooksPath`, or a
  hooks folder or hook that is a link is left alone, and setup says so once.
- `git config threadbear.pushMainByHand true` in a checkout turns all three
  off for good, for a fork whose main moves by hand (docs/forking.md).
- `tb land` and the runner's own git run no hooks
  (`runner/src/safe-git.ts`), and `scripts/sync-main.sh` tells the hooks
  its moves are the landing's own.
- They're a guard against the habit and can be got past: `git -c
  core.hooksPath=`, an edit to `.git/hooks`, or a ref written straight into
  `.git`.

History: "A hand push of main is refused" and "A hand move of main is
refused", 10 and 11 Dec.

### A hand push of main is refused

A push from any checkout that would change `main` on `origin` (by name, or
origin's address in its usual spellings, a delete included) is refused by
the `pre-push` hook, which says to run `tb land`. Other branches, tags and
other remotes pass. For a person, or a script that is itself the landing,
never an agent: `THREADBEAR_PUSH_MAIN=1 git push origin main` gets one push
through. To get main that has landed here onto GitHub, use
`scripts/sync-main.sh`.
History: "A hand push of main is refused", 10 Dec.

### A hand move of main is refused

In an agent's shell (one with `THREADBEAR_THREAD_ID` or `CLAUDECODE` set),
anything that moves this repo's local `main` is refused and told to run `tb
land`: a commit, merge, pull, cherry-pick, revert or reset on main, `git
update-ref`, `git branch -f`, `-m` or `-D` of main, `git checkout -B main`,
a fetch or push into it, and any rebase in a checkout on main. A ref called
`main` that isn't the branch is refused too. Your own terminal moves main
as ever.

After a refusal: a refused fast-forward merge, pull or reset in the main
checkout is put back to main, keeping your other edits. A refused commit
keeps what it staged: `git stash` it out of the main checkout. A refused
merge commit or cherry-pick is left for its own `--abort`, and nothing can
land until then. `THREADBEAR_MOVE_MAIN=1` is for a script that is itself
the landing, never an agent.
History: "A hand move of main is refused", 10 and 11 Dec.

## Not in v1

- Repos that aren't on `main`.
- Moving a thread with a worktree to another folder (allowed, the worktree
  just stays where it is until the thread is archived).
- Showing the branch in the app beyond the summary field.
- Projects (docs/archive/projects-design.md): when patches load from project
  folders, `worktree` still only counts from the thread's own folder chain.
