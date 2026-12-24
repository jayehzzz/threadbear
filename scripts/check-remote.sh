#!/bin/bash
# Runs ./check.sh on another Mac, so test suites and the app's test windows
# don't load the Mac you're working on. check.sh calls this itself when a
# check host is set (THREADBEAR_CHECK_HOST, or "checkHost" in runner.json);
# you don't run it by hand.
#
#   scripts/check-remote.sh <ssh host>[,<ssh host>...] [check.sh options]
#
# With several hosts (Mike's are Tinker Desk and the cloud box), each run
# goes to the first one that's free and can run it, or waits for the first
# that can, and leaves that line for another that frees up before its turn
# comes (leave_line, below). A Linux host only takes what needs no Mac: a --quick run that
# doesn't touch ios/ (it brings in Swift).
# Mike asked on 6 Nov, when nine threads' checks queued at once.
#
# A landing's check (THREADBEAR_CHECK_FIRST) that needs a Mac, with a Linux
# host and a Mac host both answering, is split in two run at the same time
# (split_run, below): the steps a Linux host can run (LINUX_STEPS) there, the
# rest on the Mac, each half a run of this script of its own (--part), and
# it passes only if both do. On 24 Nov 34 of 39 landing checks went wholly to
# Tinker Desk, as nearly every group had a desktop/ or iPhone change, and
# took 13 to 36 minutes there while the cloud box, twice as quick at the
# runner's unit tests, sat idle. A split check says "Checking on
# <linux>+<mac>", and that pair as the host list routes each step the same
# way again, and only there: tb land runs what failed on the host it failed
# on (worktrees.ts, findBroken).
#
# Mike asked on 6 Nov 2026, after three threads' unit suites, a swift test
# and three debug apps took his M5 to a load of 75 and a test's window came
# up over his browser. The host he picked (Tinker Desk) is also where he
# tries clean installs of Threadbear, so a run leaves nothing behind that
# looks like an install: no runner, no data dir, no checkout. Each run
# copies this checkout's files (tracked and untracked, as check.sh sees
# them) into ~/.cache/threadbear-check/runs/<id> there, runs check.sh on
# it, and deletes it. What's kept there between runs is only what makes
# the next run quick: node_modules per lockfile, the Swift build folders,
# check.sh's pass records (passes/), and a mirror of each checkout that
# sends to it (mirror/<key>), so a run
# sends only what changed since that checkout's last, compressed: a whole
# copy is 17 MB, and on a congested link (6 Nov) that took minutes. Each
# run's copy is made from the mirror there. Delete ~/.cache/threadbear-check
# to take it all away.
#
# One run at a time on the host (lockf); a second waits and says so. The
# copy always runs from the same path, src/, as SwiftPM's build cache only
# works where it was made. Logs of failed steps, and --shots, come back
# here. --e2e never comes here: it needs the claude login, and on Tinker
# Desk a CLI signed in over SSH broke the desktop's login (2 Nov), so
# check.sh runs those on this Mac.
#
# A host with too little disk left is passed over (MIN_FREE_GIB, below).
#
# A host that stops answering partway is dropped for the next (`watched`).
#
# The check there stops when this does: it runs under hangup-guard.sh, which
# ends it when this Mac's ssh goes.
#
# Exit 255: no host that can run it could be reached (check.sh then runs here).
# Hosts that were reached but have no room are exit 1, with their free space:
# the M5 isn't the place for it either, and clearing the host is the fix.
set -uo pipefail

BASE_REL=".cache/threadbear-check"
# Available KiB where the run's files go, as one number. -P keeps each disk
# on one line and the columns the same on macOS and Linux.
free_cmd='df -Pk . 2>/dev/null | awk "END { print \$4 }"'

# The copy as a repo of its own, its one commit the files as sent. With no
# global or system git config: the host's own filters and hooks (git-lfs's,
# a hook.<name>.command) aren't the copy's to run, though its .gitattributes
# could pick them (Gemini's review of 187/188, 27 Nov 2026).
commit_copy() {
  (cd "$1" && export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1 \
    && git init -q -b main --template= \
    && git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null add -A \
    && git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -c commit.gpgSign=false -c user.name=check -c user.email=check@localhost commit -qm "check copy")
}

# ---- On the check host: scripts/check-remote.sh --on-host <id> [options]
if [ "${1:-}" = "--on-host" ]; then
  id="$2"
  shift 2
  # --pidfile: the run is under Desk Runner (--shots), away from the
  # hangup-guard.sh that would stop it if this Mac's ssh went, so it says
  # where it is, and doesn't start if that ssh has already gone.
  if [ "${1:-}" = "--pidfile" ]; then
    case "$2" in /*) pidfile="$2" ;; *) pidfile="$HOME/$2" ;; esac
    shift 2
    echo $$ >"$pidfile"
    [ ! -e "$pidfile.gone" ] || exit 129
  fi
  base="$HOME/$BASE_REL"
  src="$base/src"
  # An ssh session's PATH has no nvm, so find-node.sh looks there too.
  . "${BASH_SOURCE[0]%/*}/../runner/scripts/find-node.sh"
  NODE="$(threadbear_find_node)" || exit 1
  # Then the host's own bin, for a tool its owner installed without sudo
  # (ImageMagick on a Linux box): after the system's, so it adds and never
  # replaces.
  export PATH="${NODE%/*}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:$base/bin"
  # Everything the tests make in a temp folder goes here and is deleted
  # with the run, so nothing piles up in /var/folders.
  export TMPDIR="$base/tmp-$id"
  # A plugin's kept copy is a read-only folder (agent-plugins.ts), which rm
  # can't empty: one a killed test left kept its whole temp folder for good.
  unlock_dirs() { find "$@" -type d ! -perm -u+w -exec chmod u+w {} + 2>/dev/null || true; }
  rm -rf "$src" "$TMPDIR"
  # Anything a run cut short left (a copy that never got the lock, logs
  # nobody fetched) goes after half a day.
  find "$base" -mindepth 1 -maxdepth 1 -name 'tmp-*' -mmin +720 -print0 2>/dev/null |
    while IFS= read -r -d '' old; do unlock_dirs "$old"; done
  find "$base/runs" "$base" -mindepth 1 -maxdepth 1 \( -name '[0-9]*' -o -name 'tmp-*' -o -name 'kept-*' -o -name 'shots-*' -o -name 'check-*.pid*' \) \
    -mmin +720 -exec rm -rf {} + 2>/dev/null
  # A checkout's mirror that hasn't sent a run for a week (a removed worktree).
  find "$base/mirror" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null
  # This run has the host now, so it's no longer waiting to go first
  # (scripts/host-turn.sh); and markers runs that were killed left.
  rm -f "$base/first/$id"
  find "$base/first" -mindepth 1 -maxdepth 1 -mmin +720 -exec rm -f {} + 2>/dev/null
  # Says to what this run starts that it already has the host: a `heavy` job
  # in it doesn't wait for a landing's check waiting for this one to end.
  export THREADBEAR_HOST_TURN=1
  # Folders this run makes are private whatever the host's umask (see probe).
  umask 022
  mkdir -p "$TMPDIR"
  mv "$base/runs/$id" "$src" || { echo "The copy for run $id isn't on $(hostname -s)." >&2; exit 1; }
  # Processes still working in this run's temp folder or its copy of the
  # checkout when it ends (runs here take turns, under the lock): a test
  # that timed out or failed partway can leave a child behind, and with its
  # parent gone it goes to launchd and stays. Six `tb land`s from landing
  # tests sat on Tinker Desk for days, waiting on a check nobody released
  # (7 to 14 Nov), and kept it from ever looking idle. Found by working
  # directory: /proc on Linux, lsof on macOS.
  left_in_run() {
    local dirs="" d
    for d in "$TMPDIR" "$src"; do
      d="$(cd "$d" 2>/dev/null && pwd -P)" && dirs+="$d"$'\n'
    done
    [ -n "$dirs" ] || return 0
    if [ -d /proc/self ]; then
      local p c
      for p in /proc/[0-9]*; do
        c="$(readlink "$p/cwd" 2>/dev/null)" || continue
        while IFS= read -r d; do
          [ -n "$d" ] || continue
          case "$c" in "$d" | "$d"/*) echo "${p#/proc/}"; break ;; esac
        done <<<"$dirs"
      done
    else
      # Through the environment: awk -v won't take a newline on macOS.
      lsof -nP -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null | LEFT_DIRS="$dirs" awk '
        BEGIN { n_d = split(ENVIRON["LEFT_DIRS"], d, "\n") }
        /^p/ { pid = substr($0, 2) }
        /^n/ { n = substr($0, 2); for (i = 1; i <= n_d; i++) if (d[i] != "" && (n == d[i] || index(n, d[i] "/") == 1)) { print pid; break } }'
    fi | grep -vx "$$"
  }
  stop_left_in_run() {
    local pids
    pids="$(left_in_run | tr '\n' ' ')"
    [ -n "${pids// /}" ] || return 0
    kill $pids 2>/dev/null
    sleep 1
    pids="$(left_in_run | tr '\n' ' ')"
    [ -z "${pids// /}" ] || kill -9 $pids 2>/dev/null
  }

  # A failed check keeps its logs in $TMPDIR; they move aside for this
  # Mac to fetch, and everything else goes.
  keep_logs() {
    local rc=$?
    # The disk sampler (below) writes the lowest it saw and stops.
    if [ -n "${sampler:-}" ]; then kill "$sampler" 2>/dev/null; wait "$sampler" 2>/dev/null; fi
    cd "$base" || return
    stop_left_in_run
    # A failed run's free space, before its temp files go: if they're what
    # filled the disk, it'd look fine by the time this Mac asks (Codex's
    # review). The Mac falls back to asking if a full disk stops this write.
    if [ "$rc" != 0 ] && mkdir -p "$base/kept-$id" 2>/dev/null; then
      eval "$free_cmd" >"$base/kept-$id/free-kb" 2>/dev/null
    fi
    for d in "$TMPDIR"/threadbear-check.*; do
      [ -d "$d" ] && mkdir -p "$base/kept-$id" && mv "$d" "$base/kept-$id/"
    done
    unlock_dirs "$TMPDIR"
    rm -rf "$src" "$TMPDIR"
  }
  trap keep_logs EXIT

  # A git repo of its own, on main, as some tests run git in the repo
  # (deploy-backend.mjs reads HEAD). Its one commit is the copy as sent.
  commit_copy "$src" || { echo "Couldn't make the copy a git repo." >&2; exit 1; }

  # node_modules per package-lock, kept between runs (the newest three of
  # each). npm ci only when the lockfile is new.
  # --runner (the runner's self-update) needs only the runner's and the
  # root's: a broken lockfile elsewhere mustn't hold the runner back (Codex,
  # 9 Nov), but the runner's tests load convex/server and the state machines
  # library from the root's (test/helpers/convex-memory.ts). Without it the
  # self-update failed on backend-stones.test.ts (26 Nov).
  dep_dirs=". runner mock-runner features"
  case " $* " in *" --runner "*) dep_dirs=". runner" ;; esac
  for dir in $dep_dirs; do
    [ -f "$src/$dir/package-lock.json" ] || continue
    name="$(printf '%s' "$dir" | tr -c 'a-zA-Z0-9' '-')"
    hash="$(shasum -a 256 "$src/$dir/package-lock.json" | cut -c1-16)"
    # The folder itself has to be called node_modules: Node finds a
    # package's own dependencies from its real path, by looking for
    # node_modules folders above it.
    cache="$base/deps/$name-$hash/node_modules"
    if [ ! -d "$cache" ]; then
      echo "npm ci in $dir (its lockfile is new here)"
      (cd "$src/$dir" && "$NODE" "$src/scripts/limit-step.mjs" --silence 1800 --total 1800 -- npm ci --no-audit --no-fund --loglevel=error >/dev/null) || { echo "npm ci failed in $dir" >&2; exit 1; }
      mkdir -p "$(dirname "$cache")"
      mv "$src/$dir/node_modules" "$cache"
    fi
    touch "$(dirname "$cache")"
    rm -rf "$src/$dir/node_modules"
    ln -s "$cache" "$src/$dir/node_modules"
    ls -td "$base/deps/$name-"* 2>/dev/null | tail -n +4 | xargs rm -rf
  done
  # The Swift build folders, kept between runs.
  for dir in ios/ThreadbearKit; do
    [ -d "$src/$dir" ] || continue
    name="$(printf '%s' "$dir" | tr -c 'a-zA-Z0-9' '-')"
    mkdir -p "$base/build/$name"
    rm -rf "$src/$dir/.build"
    ln -s "$base/build/$name" "$src/$dir/.build"
  done
  # On Tinker Desk gpui/ is a removable volume. Even cargo --version
  # there can block on macOS asking for access while the screen is locked.
  # Prefer the Mac's own rustup when it already has this checkout's pin.
  mac_rustup="${RUSTUP_HOME:-$HOME/.rustup}"
  case "$mac_rustup" in "$base/gpui"/*) mac_rustup="$HOME/.rustup" ;; esac
  has_pinned_mac_cargo() {
    local pin version
    [ "$(uname -s)" = Darwin ] && [ -x "$HOME/.cargo/bin/cargo" ] || return 1
    [ -d "$src/desktop" ] && [ -f "$src/rust-toolchain.toml" ] || return 1
    pin="$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"\([0-9][0-9.]*\)".*/\1/p' "$src/rust-toolchain.toml")"
    [ -n "$pin" ] || return 1
    version="$(cd "$src/desktop" && CARGO_HOME="$HOME/.cargo" RUSTUP_HOME="$mac_rustup" RUSTUP_AUTO_INSTALL=0 \
      THREADBEAR_LIMIT_STEP_SAMPLE=off "$NODE" "$src/scripts/limit-step.mjs" --silence 15 --total 15 -- \
      "$HOME/.cargo/bin/cargo" --version 2>/dev/null)" || return 1
    [[ "$version" = "cargo $pin" || "$version" = "cargo $pin "* ]]
  }
  # Else use the Cargo desktop/scripts/remote.sh installed under gpui/
  # if there is one, then rustup's. The target folder is
  # kept between runs too, one for every checkout: this host's lock means only
  # one run uses it at a time, and the copy is always at src/ with the Mac's
  # file times (rsync -a), so cargo rebuilds only the crates whose files
  # changed. It's dropped when the disk runs short, as a GPUI build fills
  # several GiB and the cloud box runs a runner of its own (THREADBEAR-1R).
  if has_pinned_mac_cargo; then
    export CARGO_HOME="$HOME/.cargo" RUSTUP_HOME="$mac_rustup"
    PATH="$CARGO_HOME/bin:$PATH"
  elif [ -x "$base/gpui/cargo/bin/cargo" ]; then
    export CARGO_HOME="$base/gpui/cargo" RUSTUP_HOME="$base/gpui/rustup"
    PATH="$CARGO_HOME/bin:$PATH"
  elif [ -x "$HOME/.cargo/bin/cargo" ]; then
    PATH="$HOME/.cargo/bin:$PATH"
  fi
  # THREADBEAR_CHECK_SHARED_TARGET has check.sh make sure cargo sees every
  # change (cargo_step there says why).
  export CARGO_TARGET_DIR="$base/build/desktop-target" THREADBEAR_CHECK_SHARED_TARGET=1 \
    CARGO_HTTP_MULTIPLEXING=false CARGO_NET_RETRY=10
  # Smaller builds, as remote.sh has them: line numbers but not the rest of
  # the debug info, and no incremental files. On the cloud box on 21 Nov the
  # incremental folder was 2.8 of the target's 6.1 GiB, and nothing reuses
  # it: every run is a fresh copy at src/, its crates touched by check.sh.
  export CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0
  free_kb="$(cd "$base" && eval "$free_cmd")"
  case "$free_kb" in
    ""|*[!0123456789]*) ;;
    *) if [ "$free_kb" -lt $((12 * 1048576)) ]; then
         # Idle build folders first, longest unused first, until there's room
         # (desktop/scripts/trim-remote-cache.sh): the GPUI ones remote.sh
         # keeps, and cargo targets agents left here by hand, ~13 GiB of
         # them on the cloud box when a group check ran it out of disk on
         # 20 Nov. "held": this check has the host's lock it would take.
         trim="$src/desktop/scripts/trim-remote-cache.sh"
         if [ -f "$trim" ] && [ -d "$base/gpui" ]; then
           (cd "$base/gpui" && bash "$trim" - held) 2>&1
           free_kb="$(cd "$base" && eval "$free_cmd")"
         fi
         case "$free_kb" in ""|*[!0123456789]*) free_kb=0 ;; esac
         if [ "$free_kb" -lt $((12 * 1048576)) ] && [ -d "$CARGO_TARGET_DIR" ]; then
           echo "Short of disk here, so the desktop app's cargo target goes; it builds from cold this time."
           rm -rf "$CARGO_TARGET_DIR"
         fi
       fi ;;
  esac
  # The lowest the disk goes during the run, every few seconds, for this Mac
  # to read if it fails: a full disk breaks a build in ways that say nothing
  # about space, and the disk can have room again by the time anyone asks
  # (20 Nov: 0.1 GiB free mid-check, 8.3 after). Written over in place, in a
  # file made now while there's room, as a full disk can't take a new one.
  # A run that went under 1 GiB is tried again on another host.
  min_file="$base/kept-$id/min-free-kb"
  sampler=""
  start_kb="$free_kb"
  case "$start_kb" in ""|*[!0123456789]*) start_kb=999999999999999 ;; esac
  [ "${#start_kb}" -le 15 ] || start_kb=999999999999999
  if mkdir -p "$base/kept-$id" && printf '%015d' "$((10#$start_kb))" >"$min_file" 2>/dev/null; then
    # It stops with this script however that ends: it may have this host's
    # lock open (inherited from the flock that runs this), and one left
    # behind would keep every later check out.
    parent=$$
    (
      # Nothing it inherited stays open in it or its sleeps: Linux's flock
      # hands its lock to the command it runs as an open file, and a sleep
      # still holding that after the run would keep the next check, or this
      # check's own retry, out (Gemini's review).
      for fd in $(ls /dev/fd 2>/dev/null); do
        case "$fd" in 0|1|2|*[!0123456789]*) ;; *) eval "exec $fd>&-" 2>/dev/null ;; esac
      done
      low="" kb="" nap=""
      sample() {
        kb="$(cd "$base" && eval "$free_cmd")"
        # Past a disk's reserved blocks df can say less than nothing.
        case "$kb" in -[0123456789]*) kb=0 ;; esac
        case "$kb" in ""|*[!0123456789]*) return ;; esac
        if [ "${#kb}" -le 15 ] && { [ -z "$low" ] || [ "$((10#$kb))" -lt "$low" ]; }; then
          low="$((10#$kb))"
          printf '%015d' "$low" 1<>"$min_file" 2>/dev/null
        fi
      }
      # On TERM, one last look (a link can fill the disk between two), and
      # the lowest written once more in case a write failed then.
      trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null; sample; [ -z "$low" ] || printf "%015d" "$low" 1<>"$min_file"; exit 0' TERM
      while kill -0 "$parent" 2>/dev/null; do
        sample
        sleep "${THREADBEAR_CHECK_SAMPLE_SECS:-5}" & nap=$!
        wait "$nap"
        nap=""
      done
    ) </dev/null >/dev/null 2>&1 &
    sampler=$!
  fi

  cd "$src" || exit 1
  # check.sh's pass records (scripts/check-cache.mjs) are this host's own,
  # kept here between runs with the rest of what makes the next run quick:
  # not in ~/Library/Caches/Threadbear, which would look like an install on
  # the Mac Mike tries clean installs on, and the same on Linux.
  # Under a limit of its own as well: this Mac giving up on it (a dropped
  # connection, its MAX_SECS) doesn't stop it here, and it holds this host's
  # lock while it runs (Codex's review). Its Swift steps have shorter ones.
  # The iPhone app's derived data goes in build/ too (check.sh, "iphone app
  # build").
  THREADBEAR_CHECK_PASSES="$base/passes" THREADBEAR_CHECK_CHANGED_FILE="$src/.check-changed" THREADBEAR_NODE="$NODE" \
    THREADBEAR_CHECK_BUILD_DIR="$base/build" \
    "$NODE" "$src/scripts/limit-step.mjs" --silence 3600 --total "${THREADBEAR_CHECK_HOST_MAX_SECS:-7200}" -- ./check.sh --local "$@"
  code=$?
  # limit-step's 124 is what this Mac takes for a host that dropped out, which
  # would run the whole check again elsewhere: it's a failed check (1).
  [ "$code" != 124 ] || code=1
  exit "$code"
fi

# ---- On this Mac
HOST_LIST="${1:?usage: check-remote.sh <ssh host>[,<ssh host>...] [check.sh options]}"
shift
# <linux>+<mac>: a split check's pair (above), from its "Checking on" line.
HOST_RE='^[A-Za-z0-9][A-Za-z0-9._@-]*$'
PAIR_L="" PAIR_M=""
case "$HOST_LIST" in
  *+*)
    PAIR_L="${HOST_LIST%%+*}" PAIR_M="${HOST_LIST#*+}"
    if ! [[ "$PAIR_L" =~ $HOST_RE ]] || ! [[ "$PAIR_M" =~ $HOST_RE ]]; then
      echo "A host pair is <linux host>+<mac host>, not: $HOST_LIST" >&2
      exit 2
    fi
    HOST_LIST="$PAIR_L,$PAIR_M"
    # Nothing else is tried: each step goes back where it ran.
    unset THREADBEAR_CHECK_PREFER ;;
esac
read -ra HOSTS <<<"$(printf '%s' "$HOST_LIST" | tr ',' ' ')"
# THREADBEAR_CHECK_PREFER: hosts to try first, the rest of the list still
# behind them. tb land sets it for a group's check from what each landing in
# it asked for (THREADBEAR_CHECK_HOST), as the check runs with the holder's
# environment (runner/src/worktrees.ts, checkPreference). A host that can't
# run this check is passed over as ever, so a group that needs a Mac still
# goes to one.
if [ -n "${THREADBEAR_CHECK_PREFER:-}" ]; then
  ordered=()
  for h in $(printf '%s' "$THREADBEAR_CHECK_PREFER" | tr ',' ' ') ${HOSTS[@]+"${HOSTS[@]}"}; do
    [[ "$h" =~ ^[A-Za-z0-9][A-Za-z0-9._@-]*$ ]] || continue
    case " ${ordered[*]+"${ordered[*]}"} " in *" $h "*) continue ;; esac
    ordered+=("$h")
  done
  if [ "${#ordered[@]}" -gt 0 ]; then
    HOSTS=("${ordered[@]}")
    HOST_LIST="$(IFS=,; printf '%s' "${HOSTS[*]}")"
  fi
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -n "${THREADBEAR_NODE:-}" ]; then
  NODE="$THREADBEAR_NODE"
elif [ -f "$ROOT/runner/scripts/find-node.sh" ]; then
  . "$ROOT/runner/scripts/find-node.sh"
  NODE="$(threadbear_find_node)" || exit 1
else
  NODE="$(command -v node || true)"
fi
[ -n "$NODE" ] && [ -x "$NODE" ] || { echo "Couldn't find Node for hardened git access." >&2; exit 1; }
. "$ROOT/scripts/remote-guard-lib.sh"
alive_stdin 7 || { echo "Couldn't make the pipe that tells a check host this check has gone (alive_stdin)." >&2; exit 1; }
# A folder only this account can use: it exists (made here if not, mode
# 0700), isn't a symlink, is owned by this user and has mode 0700 exactly.
# One that's anything else is never repaired or used (Daybreak, 7 Nov: a
# name in a shared folder like /tmp can be taken by another account first).
MY_UID="$(id -u)"
owner_mode() {
  if [ "$(uname -s)" = Darwin ]; then stat -f '%u %Lp' "$1" 2>/dev/null; else stat -c '%u %a' "$1" 2>/dev/null; fi
}
private_dir() {
  [ -e "$1" ] || [ -L "$1" ] || mkdir -m 700 "$1" 2>/dev/null
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(owner_mode "$1")" = "$MY_UID 700" ]
}
# Only these characters in a path this script builds commands from: ssh
# and rsync's -e split on spaces, and the host's commands quote with '.
plain_path() {
  case "$1" in /*) ;; *) return 1 ;; esac
  # Byte by byte, in the C locale: a bracket range in a UTF-8 locale
  # took é for a letter on Linux. Counted, not captured, as $() drops a
  # newline at the end (Codex's review).
  local odd
  odd="$(printf '%s' "$1" | LC_ALL=C tr -d 'A-Za-z0-9._/-' | wc -c)"
  [ $((odd)) -eq 0 ] || return 1
  case "/$1/" in */../*|*/./*) return 1 ;; esac
}

# One connection per host, shared by every ssh and rsync this run makes:
# a run makes half a dozen, and on a congested link (6 Nov, 2 s pings) each
# new one took 20 s to set up. Its socket is in ~/.ssh/tbc, a folder of this
# user's own (above): it was /tmp/tbc-<uid>-%C, a name another account on
# the Mac could make first and so answer for the host (Daybreak, 7 Nov).
# A socket's path can't be long: ssh binds <path>.<16 random> first, %C is
# 40 characters, and macOS allows 103 (Linux 107). Too long, or no private
# folder, and each ssh makes its own connection instead.
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)
# The same with a connection of each ssh's own, for hosts tried again after
# their connection dropped (below), when a shared one may be what broke.
SSH_OWN=("${SSH[@]}" -o ControlMaster=no -o ControlPath=none)
sock_dir="${HOME:-}/.ssh/tbc"
if plain_path "$sock_dir" && [ $(( ${#sock_dir} + 1 + 40 + 17 )) -le 103 ] \
  && { [ -d "$HOME/.ssh" ] || mkdir -m 700 "$HOME/.ssh" 2>/dev/null; } && private_dir "$sock_dir"; then
  SSH+=(-o ControlMaster=auto -o "ControlPath=$sock_dir/%C" -o ControlPersist=60)
else
  echo "Not sharing one ssh connection per host: $sock_dir isn't a short folder of this user's own (mode 700)." >&2
  SSH+=(-o ControlMaster=no -o ControlPath=none)
fi

# A host that stops answering mustn't hold the check, and with it the landing
# lock, forever. On 8 Nov Tinker Desk stopped taking ssh connections, and a
# check sat in its ssh for 79 minutes with no output: neither ServerAlive nor
# the shared connection gave up. So while anything here talks to a host,
# `watched` pings it every PING_SECS on a connection of its own (no shared
# socket, which may be the thing that's stuck), and after PING_MISSES pings in
# a row that can't even log in, it kills what was talking to the host and
# says the host dropped out (exit 124). The run then goes to the next host,
# or to this Mac like any host that can't be reached. MAX_SECS caps the
# whole run, waiting in line included, as a last resort: each Swift step
# already has a limit of its own (check.sh, limit-step.mjs). The THREADBEAR_
# names are for the tests.
PING_SECS="${THREADBEAR_CHECK_PING_SECS:-30}"
PING_MISSES="${THREADBEAR_CHECK_PING_MISSES:-4}"
MAX_SECS="${THREADBEAR_CHECK_MAX_SECS:-10800}"
DEADLINE=$(( $(date +%s) + MAX_SECS ))
# Shared across watched() subshells, take_copylock and split_run (including
# split halves) so laptop sleep shifts survive from one remote command to the
# next without double-crediting concurrent halves (Codex review, 6 Dec 2026).
# Stored as "<base_deadline> <credited_end> <total_shift>" inside a private
# 0700 temp directory and updated under a lock file.
deadline_dir=""
deadline_file=""
if [ -n "${THREADBEAR_CHECK_DEADLINE_FILE:-}" ] && [ -f "$THREADBEAR_CHECK_DEADLINE_FILE" ]; then
  deadline_file="$THREADBEAR_CHECK_DEADLINE_FILE"
else
  deadline_dir="$(mktemp -d 2>/dev/null || true)"
  if [ -n "$deadline_dir" ]; then
    deadline_file="$deadline_dir/deadline"
    printf '%s %s 0\n' "$DEADLINE" "$(date +%s)" >"$deadline_file"
  fi
fi
read_deadline() {
  local base="" credited="" shift=""
  [ -n "$deadline_file" ] && [ -f "$deadline_file" ] && read -r base credited shift <"$deadline_file" 2>/dev/null
  case "$base:$shift" in
    *[!0123456789:]*|:*|*:) printf '%s' "$DEADLINE" ;;
    *) printf '%s' $((base + shift)) ;;
  esac
}
credit_sleep() {
  local prev="$1" now="$2"
  [ -n "$deadline_file" ] && [ -f "$deadline_file" ] || return 0
  [ "$now" -gt "$prev" ] 2>/dev/null || return 0
  local lockf_path="${deadline_file%/*}/lock"
  local updater='
    df="$1"; prev="$2"; now="$3"
    read -r base credited shift <"$df" 2>/dev/null || exit 0
    case "$base:$credited:$shift" in *[!0123456789:]*) exit 0 ;; esac
    start="$prev"
    [ "$credited" -gt "$start" ] && start="$credited"
    add=$((now - start))
    [ "$add" -gt 0 ] || exit 0
    printf "%s %s %s\n" "$base" "$now" "$((shift + add))" >"$df.$$.tmp" 2>/dev/null \
      && mv -f "$df.$$.tmp" "$df" 2>/dev/null || rm -f "$df.$$.tmp"
  '
  if command -v flock >/dev/null 2>&1; then
    flock "$lockf_path" /bin/sh -c "$updater" sh "$deadline_file" "$prev" "$now" 2>/dev/null || true
  elif [ -x /usr/bin/lockf ]; then
    /usr/bin/lockf -k "$lockf_path" /bin/sh -c "$updater" sh "$deadline_file" "$prev" "$now" 2>/dev/null || true
  else
    /bin/sh -c "$updater" sh "$deadline_file" "$prev" "$now" 2>/dev/null || true
  fi
}
PING=(ssh -o BatchMode=yes -o ConnectTimeout=20 -o ControlMaster=no -o ControlPath=none)

# kill_tree <pid>: it and everything under it, all found before any is
# signalled, so none is handed to launchd and missed (one of those could keep
# the run's output open). Asked first, then made to, after 5 s, if any ignored
# that (Codex's review).
tree_of() {
  local kid
  echo "$1"
  # Children by ps, not pgrep -P: Homebrew's proctools pgrep and pkill are
  # reported to take -P with no pattern as every process on the machine, so a
  # stop would signal them all (teodorboev's fork, 14 Nov 2026).
  for kid in $(ps -A -o pid= -o ppid= 2>/dev/null | awk -v p="$1" '$2 == p { print $1 }'); do tree_of "$kid"; done
}
kill_tree() {
  local pids p left n=0
  pids="$(tree_of "$1")"
  kill $pids 2>/dev/null
  while [ "$n" -lt 25 ]; do
    left=""
    for p in $pids; do kill -0 "$p" 2>/dev/null && left+=" $p"; done
    [ -n "$left" ] || return 0
    sleep 0.2
    n=$((n + 1))
  done
  kill -9 $left 2>/dev/null
}

# timed <secs> <command...>: the command, killed after secs (exit 124).
timed() {
  local secs="$1" pid ticks=0
  shift
  "$@" &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$ticks" -ge $((secs * 5)) ]; then kill_tree "$pid"; wait "$pid" 2>/dev/null; return 124; fi
    sleep 0.2
    ticks=$((ticks + 1))
  done
  wait "$pid"
}

# watched <host> <command...>: the command's own exit, or 124 when the host
# stopped answering and it was killed, or 125 past MAX_SECS. A command that
# finishes before the first ping never sees one.
watched() {
  local host="$1" pid watcher why
  shift
  "$@" &
  pid=$!
  (
    misses=0
    prev="$(date +%s)"
    while :; do
      for _ in $(seq 1 $((PING_SECS * 5))); do
        now="$(date +%s)"
        if [ $((now - prev)) -gt 15 ]; then
          # Machine slept (e.g. lid closed while traveling): credit only the
          # non-overlapping sleep gap and reset ping misses for Wi-Fi wake.
          # Before looking whether the command has ended: one that ends as
          # the Mac wakes (a connection that died meanwhile) still leaves
          # the sleep credited, or the run would find itself past its time.
          credit_sleep "$prev" "$now"
          misses=0
        fi
        prev="$now"
        kill -0 "$pid" 2>/dev/null || exit 0
        [ "$now" -lt "$(read_deadline)" ] || { kill_tree "$pid"; exit 2; }
        sleep 0.2
      done
      ping_start="$(date +%s)"
      if [ $((ping_start - prev)) -gt 15 ]; then
        credit_sleep "$prev" "$ping_start"
        misses=0
      fi
      prev="$ping_start"
      kill -0 "$pid" 2>/dev/null || exit 0
      [ "$ping_start" -lt "$(read_deadline)" ] || { kill_tree "$pid"; exit 2; }
      if timed $((PING_SECS + 20)) "${PING[@]}" "$host" true </dev/null >/dev/null 2>&1; then
        ping_ok=1
      else
        ping_ok=0
      fi
      ping_end="$(date +%s)"
      if [ $((ping_end - ping_start)) -gt $((PING_SECS + 35)) ]; then
        credit_sleep "$ping_start" "$ping_end"
        misses=0
      elif [ "$ping_ok" = 1 ]; then
        misses=0
      else
        misses=$((misses + 1))
      fi
      prev="$ping_end"
      [ "$misses" -lt "$PING_MISSES" ] || { kill_tree "$pid"; exit 1; }
    done
  ) &
  watcher=$!
  wait "$pid"
  local code=$?
  wait "$watcher"
  why=$?
  case "$why" in 1) return 124 ;; 2) return 125 ;; esac
  return "$code"
}

# What to do about a host that dropped out: say so, never try it again this
# run, and close its shared connection (in case that's what's stuck).
dropped() {
  echo "$1 stopped answering over ssh (${PING_MISSES} tries in a row, ${PING_SECS} s apart, couldn't log in); trying the others." >&2
  SKIP+=" $1"
  LOST+=" $1"
  timed 10 "${SSH[@]}" -O exit "$1" >/dev/null 2>&1
}
# Past MAX_SECS: not 255, as running it all again here wouldn't be quicker.
# Before the check started there (waiting for a host or copying: over_time
# busy), BUSY_EXIT, as with no host having room: the runner's self-update
# sets THREADBEAR_CHECK_BUSY_EXIT so it can tell the hosts' trouble from a
# failed check and try again later (deploy-steps.mjs, remoteChecks).
BUSY_EXIT="${THREADBEAR_CHECK_BUSY_EXIT:-1}"
case "$BUSY_EXIT" in [1-9]|[1-9][0-9]|1[01][0-9]|12[0-3]) ;; *) BUSY_EXIT=1 ;; esac
over_time() {
  echo "This check has been going for $((MAX_SECS / 60)) minutes, waiting in line included, so it was stopped." >&2
  if [ "${1:-}" = busy ]; then exit "$BUSY_EXIT"; fi
  exit 1
}

ARGS=()
ONLY=""
PART=""
QUICK=0
RUNNER_ONLY=0
ALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --shots|--app)
      echo "$1 was the Swift Mac app's, which was deleted on 2 Dec 2026." >&2
      exit 2 ;;
    --quick) QUICK=1; ARGS+=("$1") ;;
    --runner) QUICK=1; RUNNER_ONLY=1; ARGS+=("$1") ;;
    --all) ALL=1; ARGS+=("$1") ;;
    # Its value goes with it, whatever it looks like (check.sh has checked it).
    --only) ONLY="${2:-}"; ARGS+=("$1" "${2:-}"); shift ;;
    # One half of a split check (split_run): check.sh runs only its steps.
    --part) PART="${2:-}"; ARGS+=("$1" "${2:-}"); shift ;;
    *) ARGS+=("$1") ;;
  esac
  shift
done

# What this checkout changes from main, worked out here where the history
# is (the copy's git has just one commit), as check.sh skips steps by it
# (see `needed` there).
# Send the lists together, once per copy. A broken group can need one
# fresh copy per branch, each on a host several network trips away.
lists="$(mktemp -d)" || exit 1
trap 'rm -rf "$lists"' EXIT
changed="$lists/.check-changed"
# And every file git doesn't ignore, for the copy below: both from one
# Node start (runner/scripts/deploy-git.mjs --check-lists).
files_raw="$lists/raw"
files_ok=1
"$NODE" "$ROOT/runner/scripts/deploy-git.mjs" --check-lists "$ROOT" "$changed" "$files_raw" 2>/dev/null || files_ok=0
# And eslint-suppressions.json as main has it, when this checkout changes
# it: check.sh's "lint suppressions" step holds the counts that rose against
# that (scripts/check-suppressions.mjs), and the copy has no history to read
# it from. Empty, and not sent, only when the file hasn't changed. If it
# changed and main's copy can't be read here, the check stops now and says
# why: it used to go on with nothing sent, and the host then took whatever
# file of that name the copy had, which a branch could commit to supply its
# own base (Codex's review, 10 Dec 2026; copy_it below takes that file out
# of the copy too).
suppressions_base="$lists/.check-suppressions-base"
if grep -qx 'eslint-suppressions\.json' "$changed" 2>/dev/null && [ -f "$ROOT/scripts/check-suppressions.mjs" ]; then
  if ! base_said="$("$NODE" "$ROOT/scripts/check-suppressions.mjs" --root "$ROOT" --write-base "$suppressions_base" 2>&1)" || [ ! -s "$suppressions_base" ]; then
    {
      echo "Not checked: eslint-suppressions.json changed, and main's copy of it, which its counts are held against, couldn't be read here to go with the check."
      [ -z "$base_said" ] || printf '%s\n' "$base_said" | sed 's/^/  /'
    } >&2
    # (finish, which clears this at any later exit, isn't set yet.)
    [ -z "$deadline_dir" ] || rm -rf "$deadline_dir"
    # Not 255: running the check here instead would fail the same way.
    exit 1
  fi
fi

# Whether a Linux host can run this: only the runner's, Convex's and the
# website's checks, so --quick, nothing changed under ios/ (ThreadbearKit's
# tests), and something changed (with nothing, check.sh itself or --all, it
# runs everything). (The Swift Mac app's release build and its mock runner
# tests went with app/ and dock/, 2 Dec 2026.)
linux_ok=0
if [ "$QUICK" = 1 ] && [ "$ALL" = 0 ] && [ -s "$changed" ] \
  && ! grep -qE '^ios/|^check\.sh$|^runner/(scripts/[^/]*\.(mjs|sh)$|launch\.mjs$|launcher/|test/deploy/|src/(convex-admin|platform|rpc-auth|safe-git|secure-url|startup-env|system-tools|trusted-fs)\.ts$)' "$changed"; then linux_ok=1; fi
# --runner is only Node, whatever changed: the runner's self-update sends
# it from a clone on main, where nothing has, and with Tinker Desk away a
# Linux host should still take it rather than this Mac (Codex, 9 Nov).
if [ "$RUNNER_ONLY" = 1 ]; then linux_ok=1; fi
# --only names the steps that run, so what changed doesn't decide it: a
# Linux host can take it when every step named is one it runs in --quick
# (the Node, site and cargo ones; none of the Swift ones). tb land runs what
# failed in a group's check on main by itself before it blames a landing,
# on the host the group failed on, and on main nothing has changed: without
# this a failure on the Linux box could never be looked into there (Codex's
# review, 17 Nov). With --all too: tb land asks for it on main's run there,
# and with --only it only forces the steps named (Codex's review, 17 Nov).
# check.sh --part reads this line too (keep it one line, in single quotes):
# its Linux half runs exactly these, its Mac half the rest.
LINUX_STEPS='^(runner typecheck|mock runner parse|convex typecheck|web typecheck|web tests|lint|lint suppressions|unused exports|site build|feature pairing|features typecheck|runner unit tests|desktop format|desktop lint|desktop core tests|desktop app check|desktop app check \(as installed\)|[a-z ]+ packages)$'
if [ -n "$ONLY" ] && [ "$QUICK" = 1 ]; then
  linux_ok=1
  only_rest="$ONLY;"
  while [ -n "$only_rest" ]; do
    only_name="${only_rest%%;*}"
    only_rest="${only_rest#*;}"
    [[ "${only_name%%=*}" =~ $LINUX_STEPS ]] || linux_ok=0
  done
fi
# The Linux half of a split check runs only what a Linux host can.
if [ "$PART" = linux ] && [ "$QUICK" = 1 ]; then linux_ok=1; fi
# Why it needs a Mac, for the message when only Linux hosts answered.
MAC_WHY="it isn't --quick"
if [ "$QUICK" = 1 ]; then
  if [ -n "$ONLY" ]; then MAC_WHY="--only names a step that needs one"
  elif [ "$ALL" = 1 ]; then MAC_WHY="--all"
  elif [ ! -s "$changed" ]; then MAC_WHY="nothing changed from main, so it runs everything"
  elif grep -qE '^ios/|^check\.sh$' "$changed"; then MAC_WHY="it changes ios/ or check.sh"
  else MAC_WHY="it changes runner deploy files"; fi
fi

# The disk a run wants free on its host. On 7 Nov Tinker Desk fell under 1 GiB
# and an --app check died with a CodeSign error that said nothing about space,
# which cost a landing. Sized for a host starting cold, from Tinker Desk that
# day: anything building Swift can write 2.4 GiB of build folders, 2.3 of
# SwiftPM's cache and 0.6 of node_modules, about 5.5 GiB, and 8 leaves macOS
# room to work. A run with no Swift (what a Linux host can take, so linux_ok
# says which) writes only the node_modules and its temp files.
MIN_FREE_GIB=8
[ "$linux_ok" = 0 ] || MIN_FREE_GIB=2
# A run that builds desktop/'s Rust wants as much as one with Swift, Linux
# or not: cargo test, clippy and the app's two checks each build a set of
# their own into its target, several GiB from cold, where 2 GiB is all a
# Linux run asked for until the cloud box ran out during one (20 Nov).
# Whether it does
# is check.sh's own DESKTOP_NEEDS, read from it so the two can't differ:
# what changed matches it, or nothing has (main runs everything), or --only
# names a desktop step. Not --runner, which builds none.
DESKTOP_NEEDS="$(sed -n "s/^DESKTOP_NEEDS='\(.*\)'\$/\1/p" "$ROOT/check.sh" 2>/dev/null | head -1)"
builds_rust=0
if [ -n "$DESKTOP_NEEDS" ] && [ "$RUNNER_ONLY" = 0 ]; then
  if [ -n "$ONLY" ]; then
    rust_steps=';desktop (core tests|lint|app check|macos check|build)'
    [[ ";$ONLY" =~ $rust_steps ]] && builds_rust=1
  elif [ "$ALL" = 1 ] || [ ! -s "$changed" ] || grep -E "$DESKTOP_NEEDS|^check\.sh\$" "$changed" >/dev/null; then
    builds_rust=1
  fi
fi
RUST_FREE_GIB=8
[ "$builds_rust" = 0 ] || [ "$MIN_FREE_GIB" -ge "$RUST_FREE_GIB" ] || MIN_FREE_GIB=$RUST_FREE_GIB

# Whether a df answer is under the limit: 0 yes, and FREE_GIB is it to one
# place, rounded down; 1 no; 2 it isn't a number we can use. It's the host's
# word, so it's only compared, and the digits are spelled out because a
# bracket range in a UTF-8 locale can take in other characters. Rounded down,
# as "8.0 free, needs 8" would make no sense.
FREE_GIB=""
low_on_room() {
  case "$1" in ""|*[!0123456789]*) return 2 ;; esac
  # More digits than any disk has would wrap around in bash's arithmetic.
  [ "${#1}" -le 15 ] || return 2
  local kb=$((10#$1))
  [ "$kb" -lt $((MIN_FREE_GIB * 1048576)) ] || return 1
  FREE_GIB="$((kb / 1048576)).$(((kb % 1048576) * 10 / 1048576))"
}
# Whether the disk ran out during a run: under 1 GiB at its lowest, which
# remote.sh treats as a run that may have failed for want of space too.
# OUT_GIB is it to one place. Only a number we can read counts.
OUT_GIB=""
ran_out() {
  local kb="$1"
  case "$kb" in -[0123456789]*) kb=0 ;; esac
  case "$kb" in ""|*[!0123456789]*) return 1 ;; esac
  [ "${#kb}" -le 15 ] || return 1
  kb=$((10#$kb))
  [ "$kb" -lt 1048576 ] || return 1
  OUT_GIB="$((kb / 1048576)).$(((kb % 1048576) * 10 / 1048576))"
}
# The host just used, asked again after something failed there: true, with
# FREE_GIB set, if it's low. Not if it's fine or can't be asked.
host_is_low() {
  local kb
  kb="$(watched "$HOST" "${SSH[@]}" "$HOST" "cd '$remote_base' && $free_cmd" 2>/dev/null)" && low_on_room "$kb"
}

# Each host: reachable, its system, whether its lock is free now, and how much
# disk it has left. The first free one that can run it wins; otherwise the
# first that can, which then waits for its lock. Two checks can both see a host
# free, so a run there takes the lock without waiting (exit 75 if it can't),
# and the one that lost chooses again; after three goes it waits in line.
# The copy's folders are made private: a host whose umask is 002 (the cloud
# box) left them group-writable, and the private-dir tests (ios/scripts/
# private-dir.mjs) refuse a folder under one of those (9 Nov).
probe='mkdir -p ~/'"$BASE_REL"'/runs && chmod go-w ~/'"$BASE_REL"' ~/'"$BASE_REL"'/runs && cd ~/'"$BASE_REL"' && pwd && uname -s && if [ "$(uname -s)" = Darwin ]; then /usr/bin/lockf -t 0 -k lock true 2>/dev/null && echo free || echo busy; else flock -n lock true 2>/dev/null && echo free || echo busy; fi && '"$free_cmd"
# Hosts with no room, as "<host> has <n> GiB free": those this choosing passed
# over, and those whose copy failed for lack of it, which aren't asked again.
LOW="" LOW_COPY=""
# A host short of room may only be short because of the GPUI build folders
# desktop/scripts/remote.sh keeps there (63 GB of them on Tinker Desk, 12 Nov,
# with 1.8 GiB free). Those idle get given back by the same script remote.sh
# uses, and the disk read again: true if it now has room. $2 is the host's
# folder: as its probe gave it, already checked as a plain path, or \$HOME's
# when the probe couldn't run, for the host to expand. Sent in the command,
# not on stdin, as watched runs ssh in the background, where stdin is empty.
# Under a time limit of its own, so a host stuck deleting doesn't keep the
# other hosts from being tried.
TRIM="$ROOT/desktop/scripts/trim-remote-cache.sh"
make_room() {
  [ -f "$TRIM" ] || return 1
  local kb
  timed 600 "${SSH[@]}" "$1" "cd \"$2/gpui\" 2>/dev/null || exit 0; bash -c \"\$(printf %s '$(base64 <"$TRIM" | tr -d '\n')' | base64 -d)\" trim -" </dev/null || true
  kb="$(watched "$1" "${SSH[@]}" "$1" "cd \"$2\" && $free_cmd" 2>/dev/null)" || return 1
  low_on_room "$kb"
  [ $? = 1 ]
}
pass_over() {
  echo "Passing over $1: it has $FREE_GIB GiB free, and this check wants $MIN_FREE_GIB GiB." >&2
  LOW+="${LOW:+, }$1 has $FREE_GIB GiB free"
}
# Hosts that answered but can't run this kind of check, with why. They're
# reachable, so a run none can take isn't this Mac's either (exit 1, each
# host's reason said): only hosts nobody can reach send it here (255). On
# 13 Nov a landing that asked only for the cloud box, with Swift in its
# group, ran the runner's suites and the app's release build on Mike's M5.
CANT="" CANT_COPY=""
cant_run() { CANT+="${CANT:+; }$1: $2"; }
# forget_cant <host>: its reasons out of CANT_COPY, as it's being tried again.
forget_cant() {
  local rest="" e IFS=';'
  for e in $CANT_COPY; do
    e="${e# }"
    case "$e" in ""|"$1: "*) ;; *) rest+="${rest:+; }$e" ;; esac
  done
  CANT_COPY="$rest"
}
# without <list> <hosts>: the list less those hosts.
without() {
  local rest="" h
  for h in $1; do case " $2 " in *" $h "*) ;; *) rest+=" $h" ;; esac; done
  printf '%s' "$rest"
}
choose() {
  HOST="" HOST_OS="" remote_base="" FREE=0 LOW="$LOW_COPY" CANT="$CANT_COPY"
  local first="" first_os="" first_base="" h out rc b os state kb
  for h in "${HOSTS[@]}"; do
    # An ssh host, never something ssh would take for an option.
    case "$h" in -*|"") continue ;; esac
    # One that dropped out during a copy this run isn't tried again.
    case " $SKIP " in *" $h "*) continue ;; esac
    # Probed again once if the first failed for want of room and giving back
    # build folders made some.
    tried_room=0
    while :; do
      out="$(watched "$h" "${SSH[@]}" "$h" "$probe" 2>/dev/null)"
      rc=$?
      [ "$rc" != 125 ] || over_time busy
      [ "$rc" != 0 ] && [ "$rc" != 124 ] && [ "$rc" != 255 ] && [ "$tried_room" = 0 ] || break
      tried_room=1
      kb="$(watched "$h" "${SSH[@]}" "$h" "cd ~ && $free_cmd" 2>/dev/null)" && low_on_room "$kb" || break
      make_room "$h" '$HOME/'"$BASE_REL" || break
    done
    if [ "$rc" = 124 ]; then
      dropped "$h"
      continue
    fi
    # Anything but ssh's own 255 is a login: no dropped connection's.
    [ "$rc" = 255 ] || LOST="$(without "$LOST" "$h")"
    if [ "$rc" != 0 ]; then
      # It answered, but a disk too full for the probe's mkdir fails it too,
      # and calling that unreachable would run the check on this Mac (Codex's
      # review). 255 is ssh itself: nobody there to ask.
      # One that answers the disk question has answered: whatever stopped
      # the probe (a folder it can't make or lock), it's no reason to run the
      # check here (Codex's review, 14 Nov).
      if [ "$rc" != 255 ] && kb="$(watched "$h" "${SSH[@]}" "$h" "cd ~ && $free_cmd" 2>/dev/null)"; then
        if low_on_room "$kb"; then pass_over "$h"
        else cant_run "$h" "it answered, but couldn't make or lock ~/$BASE_REL there (exit $rc)"; fi
      elif [ "$rc" != 255 ]; then
        # Not ssh's own 255: it logged in and its commands failed (a home it
        # can't open, say). Answered all the same (Codex, 14 Nov).
        cant_run "$h" "it answered, but its commands there failed (exit $rc)"
      else
        echo "Couldn't reach $h over ssh." >&2
        LOST+=" $h"
      fi
      continue
    fi
    { read -r b; read -r os; read -r state; read -r kb; } <<<"$out"
    # Every rm -rf over there is under this, so never let it be empty. It's
    # the host's word, so it's only ever data: an absolute path of plain
    # characters ending in the folder asked for, else the host is passed
    # over (Daybreak, 7 Nov: it went into a sed program here).
    if ! plain_path "$b"; then echo "Unexpected folder on $h (not a plain absolute path); passing it over." >&2; cant_run "$h" "its check folder isn't a plain absolute path"; continue; fi
    case "$b" in */$BASE_REL) ;; *) echo "Unexpected folder on $h: '$b'" >&2; cant_run "$h" "its check folder isn't ~/$BASE_REL"; continue ;; esac
    case "$os" in
      Darwin) ;;
      Linux) [ "$linux_ok" = 1 ] || { cant_run "$h" "it's Linux, and this check needs a Mac ($MAC_WHY)"; continue; } ;;
      *) cant_run "$h" "it runs $os, not macOS or Linux"; continue ;;
    esac
    # After the system, so a host that couldn't run this anyway isn't named.
    # Busy or free alike: waiting for a full disk gets nobody anywhere.
    low_on_room "$kb"
    case $? in
      0)
        make_room "$h" "$b" && echo "$h was short of disk; idle GPUI build folders there were given back, and it has room now." >&2 || {
          pass_over "$h"
          continue
        } ;;
      # Not knowing is no reason to stop checks; a failure there still says.
      2) echo "Couldn't read how much disk $h has free; trying it anyway." >&2 ;;
    esac
    if [ "$state" = free ]; then HOST="$h" HOST_OS="$os" remote_base="$b" FREE=1; return 0; fi
    [ -n "$first" ] || { first="$h" first_os="$os" first_base="$b"; }
  done
  [ -n "$first" ] || return 1
  HOST="$first" HOST_OS="$first_os" remote_base="$first_base"
}

# Waiting in line on a busy host, the others are looked at every POLL_SECS,
# and one that's free and can run this check is taken instead, so long as the
# check hasn't started where it waits. On 13 Nov a landing's quick check found
# both hosts busy, took the first (Tinker Desk) and waited there over half an
# hour behind GPUI release builds, which hold the same lock (perf-lock.pl),
# while the cloud box was free soon after; every landing behind it waited
# too. free_elsewhere: true if a host other than the one waited on is free
# and could run it, by the same rules as choose(), less giving back build
# folders (that can take minutes, and the line is still there).
POLL_SECS="${THREADBEAR_CHECK_POLL_SECS:-30}"
free_elsewhere() {
  local h out b os state kb
  for h in "${HOSTS[@]}"; do
    case "$h" in -*|""|"$HOST") continue ;; esac
    case " $SKIP " in *" $h "*) continue ;; esac
    out="$(timed 30 "${SSH[@]}" "$h" "$probe" 2>/dev/null </dev/null)" || continue
    { read -r b; read -r os; read -r state; read -r kb; } <<<"$out"
    plain_path "$b" || continue
    case "$b" in */$BASE_REL) ;; *) continue ;; esac
    case "$os" in Darwin) ;; Linux) [ "$linux_ok" = 1 ] || continue ;; *) continue ;; esac
    low_on_room "$kb"
    [ $? != 0 ] || continue
    [ "$state" = free ] && { FREE_HOST="$h"; return 0; }
  done
  return 1
}
# leave_line <waiter>: while the check waits in line on $HOST (the waiter
# being its ssh), look elsewhere; true once it has left that line for a free
# host. Leaving is a rename of the run's copy there (runs/<id> to
# runs/<id>.withdrawn), which is atomic, as is --on-host's first step once it
# has the lock (runs/<id> to src): whichever renames first wins, so a check
# that has started is never pulled, and one that's withdrawn finds no copy
# when its turn comes and starts nothing. The lock it would have held is
# never taken from anything running. The rename is the claim, and the host
# is asked where the copy is to learn who won, so a reply lost on the way
# back (a dropped ssh) is never taken for a lost race (Codex's review): the
# next look finds runs/<id>.withdrawn and leaves then. The copy's own name is
# asked about first: a rename landing between the two tests then reads as
# waiting (looked at again) rather than started (Codex's second review).
# ASK_SECS is for the tests.
ASK_SECS="${THREADBEAR_CHECK_ASK_SECS:-15}"
where_is_copy() {
  timed "$ASK_SECS" "${SSH[@]}" "$HOST" "if [ -d '$remote_run' ]; then echo waiting; elif [ -d '$remote_run.withdrawn' ]; then echo withdrawn; else echo started; fi" 2>/dev/null </dev/null
}
leave_line() {
  local waiter="$1" next=$((SECONDS + POLL_SECS)) where="" claimed=0
  while kill -0 "$waiter" 2>/dev/null; do
    if [ "$SECONDS" -lt "$next" ]; then sleep 1; continue; fi
    next=$((SECONDS + POLL_SECS))
    where="$(where_is_copy)"
    # Started there: it stays, however long it takes.
    [ "$where" != started ] || return 1
    if [ "$where" = withdrawn ]; then break; fi
    # Not answering: the waiter's own watch deals with that.
    [ "$where" = waiting ] || continue
    # Still there after a claim: it never reached the host, so claim again.
    free_elsewhere || continue
    claimed=1
    # Its mark as a landing's check waiting there goes too, so nothing on
    # that host waits for a check that isn't coming (scripts/host-turn.sh).
    timed "$ASK_SECS" "${SSH[@]}" "$HOST" "mv '$remote_run' '$remote_run.withdrawn'; rm -f '$remote_base/first/$id'" >/dev/null 2>&1 </dev/null
    where="$(where_is_copy)"
    [ "$where" != started ] || return 1
    [ "$where" != withdrawn ] || break
  done
  # The waiter may have ended by itself after an unanswered claim (its turn
  # came and found no copy): one more look says whether that was this.
  [ "$where" = withdrawn ] || { [ "$claimed" = 1 ] && where="$(where_is_copy)" && [ "$where" = withdrawn ]; } || return 1
  kill_tree "$waiter"
  wait "$waiter" 2>/dev/null
  # Best effort: what's left goes with the host's own clean-up (half a day).
  timed "$ASK_SECS" "${SSH[@]}" "$HOST" "rm -rf '$remote_run.withdrawn'" >/dev/null 2>&1 </dev/null
  echo "${FREE_HOST:-Another host} is free now; leaving the line on $HOST, where this check hadn't started."
  return 0
}

# The files check.sh would see, less what no check reads: the pictures in
# docs/ and site/ (about 50 MB of the repo). TourTests reads site's JSON.
# The site's build (site/scripts/build.mjs --check) checks every link lands
# on a file, so it's told what was left out (.check-left-out), and takes
# those as there.
files="$lists/files"
left_out="$lists/.check-left-out"
if [ "$files_ok" != 1 ]; then
  echo "Couldn't list checkout files safely." >&2
  exit 1
fi
tr '\0' '\n' <"$files_raw" | grep -vE '^(docs|site)/.*\.(png|gif|jpe?g|mp4|mov|webp)$' | tr '\n' '\0' >"$files"
tr '\0' '\n' <"$files_raw" | grep -E '^(docs|site)/.*\.(png|gif|jpe?g|mp4|mov|webp)$' >"$left_out"
rm -f "$files_raw"
chmod 600 "$changed" "$left_out" "$files" || exit 1
if [ -f "$suppressions_base" ]; then chmod 600 "$suppressions_base" || exit 1; fi
BASE_ARGS=(${ARGS[@]+"${ARGS[@]}"})
SKIP=""
tries=0
# Hosts set aside this run for their connection alone (ssh's 255, a drop):
# looked at again before it gives up (below). How many times that's been
# done, and the hosts that answered a fresh login then.
LOST="" reach_tries=0 answered=""
# readmit <hosts>: those back in, the shared connections left for good.
readmit() {
  local h
  reach_tries=$((reach_tries + 1))
  LOST="$(without "$LOST" "$1")"
  SKIP="$(without "$SKIP" "$1")"
  for h in $1; do
    forget_cant "$h"
    case ", $answered, " in *", $h, "*) ;; *) answered+="${answered:+, }$h" ;; esac
  done
  SSH=("${SSH_OWN[@]}")
  # A new copy's id is never the one the lost run left there.
  moves=$((${moves:-0} + 1))
  echo "$(echo $1) answers again (a connection that dropped, as when this Mac sleeps); choosing again." >&2
}
# Checks that failed on a host that ran out of disk during them, run again
# elsewhere (below): at most DISK_RETRIES, so a change whose own tests fill
# a disk still ends.
disk_tries=0
DISK_RETRIES="${THREADBEAR_CHECK_DISK_RETRIES:-2}"
# The hosts set aside after running out of disk, while the others are tried.
# back_to_out_host: none of those could take it, so they all go back in,
# with their idle build folders given back, and it's chosen again among them
# (one may have room again now its run's files have gone; Codex's review).
OUT_HOSTS=""
back_to_out_host() {
  [ -n "$OUT_HOSTS" ] || return 1
  local hs="$OUT_HOSTS" rest="" s h
  OUT_HOSTS=""
  for s in $SKIP; do case " $hs " in *" $s "*) ;; *) rest+=" $s" ;; esac; done
  SKIP="$rest"
  for h in $hs; do
    echo "No other host could take it, so $h is tried again, after giving back idle build folders there." >&2
    make_room "$h" '$HOME/'"$BASE_REL" >/dev/null 2>&1
  done
  choose
}
# The copy lock: a kernel lock (lockf, or flock on Linux) held by a small
# helper until this run lets go or ends, so one a killed run held frees
# itself. The helper looks every second for its release file and for
# this script.
#
# The lock file is shared by every run from this checkout, so it lives in a
# folder of this user's own (private_dir); the helper's ready and release
# files are this run's alone, in a folder mktemp -d makes (0700, atomically).
# Both were names in $TMPDIR that mktemp -u only made up, not made, which
# another account could have put a link at first (Daybreak, 7 Nov).
holder="" release="" sentinels=""
lock_dir="${XDG_CACHE_HOME:-${HOME:-}/.cache}/threadbear-check-locks"
take_copylock() {
  local ready
  if [ -z "$sentinels" ]; then
    sentinels="$(mktemp -d "${TMPDIR:-/tmp}/tb-check-lock.XXXXXX")" || { sentinels=""; return 1; }
  fi
  ready="$sentinels/ready"
  release="$sentinels/release"
  rm -f "$ready" "$release"
  local hold=': >"$1"; while kill -0 "$2" 2>/dev/null && [ ! -e "$3" ]; do sleep 1; done'
  if command -v flock >/dev/null 2>&1; then flock "$1" /bin/sh -c "$hold" sh "$ready" "$$" "$release" &
  else /usr/bin/lockf -k "$1" /bin/sh -c "$hold" sh "$ready" "$$" "$release" & fi
  holder=$!
  # Waiting for another check from this checkout counts towards MAX_SECS too.
  local cl_prev="$(date +%s)" cl_now
  until [ -e "$ready" ] || ! kill -0 "$holder" 2>/dev/null; do
    cl_now="$(date +%s)"
    if [ $((cl_now - cl_prev)) -gt 15 ]; then
      credit_sleep "$cl_prev" "$cl_now"
    fi
    cl_prev="$cl_now"
    if [ "$cl_now" -ge "$(read_deadline)" ]; then kill_tree "$holder"; wait "$holder" 2>/dev/null; holder="" release=""; over_time busy; fi
    sleep 0.2
  done
  # The helper gone with no ready file never had the lock (a lock file it
  # can't open): no copy without it.
  if [ ! -e "$ready" ]; then
    wait "$holder" 2>/dev/null
    rm -f "$release"
    holder="" release=""
    return 1
  fi
  rm -f "$ready"
}
drop_copylock() {
  [ -n "$holder" ] || return 0
  : >"$release"
  wait "$holder" 2>/dev/null
  rm -f "$release"
  holder="" release=""
}
# A split check's folder for its halves' output (split_run).
split_dir=""
finish() {
  rm -rf "$lists"
  drop_copylock
  [ -z "$sentinels" ] || rm -rf "$sentinels"
  [ -z "$split_dir" ] || rm -rf "$split_dir"
  [ -z "$deadline_dir" ] || rm -rf "$deadline_dir"
}
trap finish EXIT
# A signal stops everything this started, the ssh to the check host among
# them, so the check there stops too (hangup-guard.sh). Without it the
# ssh lived on, and the check with it.
cleanup_partial_copy() {
  timed 4 "${SSH[@]}" "$HOST" "rm -rf '$remote_run' '$remote_run.lists'" </dev/null >/dev/null 2>&1 || true
}
on_signal() {
  local kid
  # ps, not pgrep -P, as in tree_of above.
  for kid in $(ps -A -o pid= -o ppid= 2>/dev/null | awk -v p="$$" '$2 == p { print $1 }'); do kill_tree "$kid"; done
  [ "${copying:-0}" != 1 ] || cleanup_partial_copy
  exit "$1"
}
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP
trap 'on_signal 130' INT
# Each line with `from` and the letters and digits after it (a log folder's
# mktemp suffix) changed to `to`, as the check runs, line by line. Both are
# plain text, read from the environment so neither is ever part of a
# program: this was a sed program with the host's folder spliced into it
# (Daybreak, 7 Nov). ENVIRON, not -v, which would read backslashes.
rewrite_logs() {
  LC_ALL=C REWRITE_FROM="$1" REWRITE_TO="$2" awk '
    BEGIN { from = ENVIRON["REWRITE_FROM"]; to = ENVIRON["REWRITE_TO"]; n = length(from) }
    {
      line = $0; out = ""
      while (n > 0 && (i = index(line, from)) > 0) {
        out = out substr(line, 1, i - 1) to
        line = substr(line, i + n)
        match(line, /^[A-Za-z0-9]*/)
        line = substr(line, RLENGTH + 1)
      }
      print out line
      fflush()
    }'
}
# The host that has this run's copy, and how long it took. A run that loses
# the race for a free host keeps its copy: copying again is what costs, as
# over a slow uplink a first copy took 22 minutes (6 Nov), and one thread's
# app check copied, lost, deleted and copied again. After a slow copy it
# waits in line on that host; after a quick one it chooses again, reusing
# the copy if that's the same host. THREADBEAR_CHECK_STAY_SECS is for the
# tests.
copied_host="" copy_secs=0 moves=""
stay_secs="${THREADBEAR_CHECK_STAY_SECS:-60}"
# A landing's check (THREADBEAR_CHECK_FIRST, from tb land) goes ahead of
# whatever else is waiting on its host (scripts/host-turn.sh), and never
# stays in line on a busy host for its copy's sake: every other landing waits
# while it does. A copy is seconds since each checkout has a mirror there,
# and a slow one (949 s to Tinker Desk on 23 Nov, behind builds) says more
# about the host than the link. So it always looks for a free host instead.
TURN=after
if [ "${THREADBEAR_CHECK_FIRST:-}" = 1 ]; then
  TURN=first
  stay_secs=999999999
fi

# ---- Split across a Linux host and a Mac (the comment at the top). Each
# half is this script again with --part, given only the hosts of its kind,
# so a step can't drift to the other kind of host. Its output is shown as
# it comes, each line marked with its half, then once more, merged, as one
# check's: one "Checking on" line naming both hosts, each half's lines from
# its last run (a half moves on from a host that drops out), and one "To
# run only what failed again" and one "--only ran" line for both, which is
# what tb land reads (worktrees.ts, parseCheckTimes, onlyFailed, onlyRan).
# What a half exits with when no host could take it, told to it and turned
# back into this run's BUSY_EXIT (or 255) here.
SPLIT_BUSY=69
# names_linux_step: whether any step of the run is a Linux host's: every
# --quick run's runner typecheck, or one --only names.
names_linux_step() {
  [ -n "$ONLY" ] || return 0
  local rest="$ONLY;" name
  while [ -n "$rest" ]; do
    name="${rest%%;*}"
    rest="${rest#*;}"
    [[ "${name%%=*}" =~ $LINUX_STEPS ]] && return 0
  done
  return 1
}
# can_split: a --quick run that needs a Mac and has steps a Linux host can
# take. Not --shots (Desk Runner's), not --runner (all Linux), not a half.
can_split() {
  [ -z "$PART" ] && [ "$QUICK" = 1 ] && [ "$RUNNER_ONLY" = 0 ] && [ "$linux_ok" = 0 ] && names_linux_step
}
# host_os <host>: what the probe says it runs, or nothing.
host_os() {
  local out
  out="$(timed 30 "${SSH[@]}" "$1" "$probe" 2>/dev/null </dev/null)" || return 0
  sed -n 2p <<<"$out"
}
# half <label> <hosts> <part> <out file> [max secs]: one half, its output
# kept in <out file> and shown marked, its exit in <out file>.code.
half() {
  (
    env -u THREADBEAR_CHECK_PREFER THREADBEAR_CHECK_BUSY_EXIT="$SPLIT_BUSY" ${deadline_file:+"THREADBEAR_CHECK_DEADLINE_FILE=$deadline_file"} ${5:+"THREADBEAR_CHECK_MAX_SECS=$5"} \
      /bin/bash "$ROOT/scripts/check-remote.sh" "$2" ${ARGS[@]+"${ARGS[@]}"} --part "$3" </dev/null 2>&1
    echo "$?" >"$4.code"
  ) | tee "$4" | LC_ALL=C awk -v p="[$1] " '{ print p $0; fflush() }'
}
couldnt_run() { [ "$1" = "$SPLIT_BUSY" ] || [ "$1" = 255 ]; }
# A half's last run (tb land's lastRun), where it ran, and its copy's time.
last_run_of() { awk '/^Checking on [^ ]+ \(/ { n = 0; next } { l[++n] = $0 } END { for (i = 1; i <= n; i++) print l[i] }' "$1"; }
host_of() { sed -n 's/^Checking on \([^ ]*\) (.*/\1/p' "$1" | tail -n 1; }
copy_of() { grep -E '^Checking on [^ ]+ \(' "$1" | tail -n 1 | sed -n 's/^Checking on [^ ]* (copied in \([0-9]*\)s.*/\1/p'; }
# split_run <linux hosts> <mac hosts>: runs both halves and exits as the
# check: failed if either failed, else no host if either couldn't run.
split_run() {
  local lh="$1" mh="$2" sd lpid mpid lcode lfirst mcode f a r again="" ran="" said_ran=0 lhost mhost on copy="" c code=0
  sd="$(mktemp -d "${TMPDIR:-/tmp}/tb-check-split.XXXXXX")" || { echo "Couldn't make a folder for the split check's output." >&2; exit 1; }
  split_dir="$sd"
  echo "Splitting this check: the steps that need no Mac run on $lh, the ones that need a Mac on $mh, at the same time."
  # Each half gets what's left of this run's MAX_SECS, not a whole one of
  # its own from when it starts (Codex's review).
  c=$(( $(read_deadline) - $(date +%s) ))
  [ "$c" -ge 1 ] || over_time busy
  half "no Mac" "$lh" linux "$sd/linux" "$c" &
  lpid=$!
  half "Mac" "$mh" mac "$sd/mac" "$c" &
  mpid=$!
  wait "$lpid"
  lcode="$(cat "$sd/linux.code" 2>/dev/null)"
  lfirst="${lcode:-1}"
  # No Linux host could take its half (gone, out of room): the Mac hosts
  # can run it too, after their own half, rather than nothing pass. Not for
  # a pair, where each step goes back only to where it ran.
  c=$(( $(read_deadline) - $(date +%s) ))
  if [ -z "$PAIR_L" ] && couldnt_run "$lfirst" && [ "$c" -ge 1 ]; then
    echo "No host of $lh could take the half that needs no Mac, so it runs on $mh as well."
    half "no Mac" "$mh" linux "$sd/linux" "$c" &
    lpid=$!
  fi
  wait "$mpid"
  wait "$lpid"
  lcode="$(cat "$sd/linux.code" 2>/dev/null)" mcode="$(cat "$sd/mac.code" 2>/dev/null)"
  lcode="${lcode:-1}" mcode="${mcode:-1}"
  # A half no host could run says nothing about the check: not where it
  # ran, nor what failed in it (a disk that filled, every try), which tb
  # land would otherwise look for in the landings (Gemini's review). Its
  # own lines, shown marked above, say why.
  couldnt_run "$lcode" && : >"$sd/linux"
  couldnt_run "$mcode" && : >"$sd/mac"
  lhost="$(host_of "$sd/linux")" mhost="$(host_of "$sd/mac")"
  for f in "$sd/linux" "$sd/mac"; do
    last_run_of "$f" >"$f.last"
    a="$(sed -n 's/^To run only what failed again: \(\.\/check\.sh \)\{0,1\}--only "\(.*\)"$/\2/p' "$f.last" | tail -n 1)"
    [ -z "$a" ] || again+="${again:+;}$a"
    if grep -q '^--only ran: "' "$f.last"; then
      said_ran=1
      r="$(sed -n 's/^--only ran: "\(.*\)"$/\1/p' "$f.last" | tail -n 1)"
      [ -z "$r" ] || ran+="${ran:+;}$r"
    fi
    c="$(copy_of "$f")"
    if [ -n "$c" ] && { [ -z "$copy" ] || [ "$c" -gt "$copy" ]; }; then copy="$c"; fi
  done
  if [ -n "$lhost" ] && [ -n "$mhost" ] && [ "$lhost" != "$mhost" ]; then on="$lhost+$mhost"; else on="${mhost:-$lhost}"; fi
  echo
  [ -z "$on" ] || echo "Checking on $on (${copy:+copied in ${copy}s; }split: the steps that need no Mac on ${lhost:-no host}, the ones that need a Mac on ${mhost:-no host})"
  for f in "$sd/linux" "$sd/mac"; do
    grep -vE '^(To run only what failed again: |--only ran: ")' "$f.last"
  done
  if [ -n "$again" ]; then
    echo
    echo "To run only what failed again: ./check.sh --only \"$again\""
  fi
  [ "$said_ran" = 0 ] || echo "--only ran: \"$ran\""
  rm -rf "$sd"
  split_dir=""
  # Only some of what --only asked for ran (tb land's runs of what failed,
  # main's among them): not a pass or a failure of the rest, so no host
  # could run it, rather than main or a landing being blamed for a step that
  # never ran (Gemini's review).
  if [ -n "$ONLY" ] && { couldnt_run "$lcode" || couldnt_run "$mcode"; }; then
    echo "Half of this run of named steps couldn't run on any host, so it says nothing about them." >&2
    code="$BUSY_EXIT"
  elif [ "$lcode" != 0 ] && ! couldnt_run "$lcode"; then code="$lcode"
  elif [ "$mcode" != 0 ] && ! couldnt_run "$mcode"; then code="$mcode"
  elif [ "$lcode" = 255 ] && [ "$mcode" = 255 ] && [ "$lfirst" = 255 ]; then
    # (A Linux host that answered but couldn't take it, 69 the first time, is
    # still there: not a reason to run it all on this Mac. Codex's review.)
    echo "None of $lh, $mh can be reached, so this check can't run on any of them now." >&2
    code=255
  elif [ "$lcode" != 0 ] || [ "$mcode" != 0 ]; then
    couldnt_run "$mcode" && echo "No host of $mh could take the half of this check that needs a Mac, so it didn't pass." >&2
    couldnt_run "$lcode" && echo "No host could take the half of this check that needs no Mac, so it didn't pass." >&2
    code="$BUSY_EXIT"
  fi
  exit "$code"
}
if [ -n "$PAIR_L" ] && [ -z "$PART" ]; then
  if [ "$linux_ok" = 1 ]; then
    HOSTS=("$PAIR_L")
  elif can_split; then
    split_run "$PAIR_L" "$PAIR_M"
  else
    HOSTS=("$PAIR_M")
  fi
  HOST_LIST="${HOSTS[0]}"
elif [ "${THREADBEAR_CHECK_FIRST:-}" = 1 ] && [ "${#HOSTS[@]}" -gt 1 ] && can_split; then
  split_l="" split_m=""
  for h in "${HOSTS[@]}"; do
    case "$h" in -*|"") continue ;; esac
    case "$(host_os "$h")" in
      Linux) split_l+="${split_l:+,}$h" ;;
      Darwin) split_m+="${split_m:+,}$h" ;;
    esac
  done
  [ -z "$split_l" ] || [ -z "$split_m" ] || split_run "$split_l" "$split_m"
fi
while :; do
  # A disk that's filled up since (the check that won may have done it) is no
  # place to wait: choosing again passes it over and deletes the copy.
  if [ -n "$copied_host" ] && [ "$copy_secs" -ge "$stay_secs" ] && ! host_is_low; then
    # HOST, HOST_OS and remote_base are still the copy's.
    FREE=0
  elif ! choose && ! back_to_out_host; then
    [ -z "$copied_host" ] || watched "$copied_host" "${SSH[@]}" "$copied_host" "rm -rf '$remote_run'" 2>/dev/null
    copied_host=""
    # Hosts that looked gone, yet answer a fresh login now: what a run sees
    # as this Mac wakes from sleep, its network not back for the first few
    # seconds. On 15 Dec a group's check passed every step on the cloud box
    # while the lid was shut; on waking its connection was found broken and
    # Tinker Desk's probe failed, both answered seconds later, and the check
    # ended "no host could take it", four landings with it. So those hosts
    # go back in, twice at most, each ssh on a connection of its own (a
    # shared one may be what broke), before any other reason to stop.
    # Two looks, 10 s apart, as the network can take that to come back.
    back=""
    if [ -n "$LOST" ] && [ "$reach_tries" -lt 2 ]; then
      for look in 1 2; do
        for h in $LOST; do
          case " $back " in *" $h "*) continue ;; esac
          [ "$(date +%s)" -lt "$(read_deadline)" ] || over_time busy
          reply="$(timed 20 "${PING[@]}" "$h" echo tb-answers </dev/null 2>/dev/null)"
          case "$reply:$?" in *tb-answers*) back+=" $h" ;; *:255|*:124) ;; *) back+=" $h" ;; esac
        done
        [ -z "$back" ] && [ "$look" = 1 ] || break
        sleep 10
      done
    fi
    if [ -n "$back" ]; then readmit "$back"; continue; fi
    if [ -n "$LOW" ]; then
      # Not 255: a disk to clear isn't a reason to run it all on this Mac.
      echo "No check host has room for this check: $LOW, and it wants $MIN_FREE_GIB GiB. Free some space there and run it again." >&2
      [ -z "$CANT" ] || echo "The others can't run it: $CANT." >&2
      exit "$BUSY_EXIT"
    fi
    if [ -n "$CANT" ]; then
      echo "None of $HOST_LIST can run this check ($CANT), and it doesn't run on this Mac instead. Add a host that can to THREADBEAR_CHECK_HOST, or leave it unset for runner.json's." >&2
      exit "$BUSY_EXIT"
    fi
    # The last word before this Mac takes the check: every host, on a fresh
    # connection of its own. Any that logs in at all (anything but ssh's own
    # 255, or no answer) is reachable, whatever went wrong on the way, and
    # the M5 isn't the place for a check a reachable host couldn't take.
    # Codex's reviews kept finding paths that took one for gone (a broken
    # shared connection, a host back since it dropped, a login whose shell
    # failed); asking here covers them all.
    answering=""
    for h in "${HOSTS[@]}"; do
      case "$h" in -*|"") continue ;; esac
      # A marker that came back proves a login, whatever the exit (a login
      # shell can exit 124 itself; Codex's fourth review).
      reply="$(timed 20 "${PING[@]}" "$h" echo tb-answers </dev/null 2>/dev/null)"
      rc=$?
      case "$reply:$rc" in *tb-answers*) answering+="${answering:+, }$h" ;; *:255|*:124) ;; *) answering+="${answering:+, }$h" ;; esac
    done
    # One back a few seconds after it was looked at above: the same.
    # Past its time, though, it stops as any run past its time does: not 255.
    [ "$(date +%s)" -lt "$(read_deadline)" ] || over_time busy
    if [ -n "$answering" ] && [ "$reach_tries" -lt 2 ]; then readmit "${answering//,/}"; continue; fi
    # One that answered a fresh login earlier in this run isn't gone, even
    # if it doesn't now: never this Mac's check (Codex's review).
    [ -n "$answering" ] || answering="$answered"
    if [ -n "$answering" ]; then
      echo "None of $HOST_LIST could take this check${CANT:+ ($CANT)}, but $answering still answers, so it doesn't run on this Mac instead. Run it again when that host is back to normal." >&2
      exit "$BUSY_EXIT"
    fi
    echo "None of $HOST_LIST can be reached, so this check can't run on any of them now." >&2
    exit 255
  fi
  if [ "$HOST" = "$copied_host" ]; then
    echo "Checking on $HOST (its copy is already there)"
  else
    [ -z "$copied_host" ] || watched "$copied_host" "${SSH[@]}" "$copied_host" "rm -rf '$remote_run'" 2>/dev/null
    copied_host=""
    # $moves (digits, empty until this check has left a line) keeps a new
    # copy's id from ever being one it withdrew, whose waiter may still be
    # in line there and would take the new copy for its own.
    id="$(date +%H%M%S)$moves-$$-$tries"
    remote_run="$remote_base/runs/$id"
    start=$SECONDS
    # This checkout's mirror on the host: one per Mac and checkout, so two
    # worktrees never write the same one. Only what changed goes over the
    # link; the run's copy is made from it there, of exactly this run's files
    # (a file deleted here stays in the mirror but isn't copied).
    key="$(printf '%s' "$(hostname -s):$ROOT" | shasum | cut -c1-16)"
    mirror="$remote_base/mirror/$key"
    # Two checks from this checkout at once take turns at the mirror, from
    # the upload until the run's copy is made, so neither copies the other's
    # files.
    copylock="$lock_dir/copy-$key-$(printf '%s' "$HOST" | tr -c 'A-Za-z0-9._-' '_').lock"
    if ! { [ -d "$(dirname "$lock_dir")" ] || mkdir -p "$(dirname "$lock_dir")"; } || ! private_dir "$lock_dir" || ! take_copylock "$copylock"; then
      # Not 255: running it here instead isn't the answer to a broken lock.
      echo "Couldn't take the lock on this checkout's copy ($copylock; its folder must be this user's own, mode 700)." >&2
      exit 1
    fi
    # A path that became a link, or stopped being one, since the mirror was
    # made (scripts/fix-link-kinds.sh): rsync can't swap those over itself.
    links=()
    while IFS= read -r -d '' f; do
      [ ! -L "$ROOT/$f" ] || links+=("$f")
    done <"$files"
    fix_links=":"
    [ ! -f "$ROOT/scripts/fix-link-kinds.sh" ] \
      || fix_links="bash -c $(printf '%q' "$(cat "$ROOT/scripts/fix-link-kinds.sh")") _ $(printf '%q ' "$mirror" ${links[@]+"${links[@]}"})"
    # By content (-c), not size and time: an edit that keeps both would
    # otherwise leave the mirror's old copy in the run.
    # Keep the lists outside the checkout until the copy is complete.
    # Replace even a directory or symlink the checkout supplied under
    # any of these names. Only this transfer can supply the base.
    copy_it() {
      "${SSH[@]}" "$HOST" "umask 022 && mkdir -p '$mirror' '$remote_run' && mkdir -m 700 '$remote_run.lists' && touch '$mirror' && for d in '$remote_base/mirror' '$mirror' '$remote_run'; do [ -d \"\$d\" ] && [ ! -L \"\$d\" ] && [ -O \"\$d\" ] && chmod go-w \"\$d\" || { echo \"\$d on the check host isn't this account's own\" >&2; exit 1; }; done" \
        && "${SSH[@]}" "$HOST" "$fix_links" \
        && rsync -azc --from0 --files-from="$files" -e "${SSH[*]}" "$ROOT/" "$HOST:$mirror/" \
        && rsync -az -e "${SSH[*]}" "$lists/" "$HOST:$remote_run.lists/" \
        && "${SSH[@]}" "$HOST" "cd '$remote_run.lists' &&
          rsync -a --from0 --files-from=files '$mirror/' '$remote_run/' &&
          rm -rf '$remote_run/.check-changed' '$remote_run/.check-left-out' '$remote_run/.check-suppressions-base' &&
          mv .check-changed .check-left-out '$remote_run/' &&
          { [ ! -s .check-suppressions-base ] || mv .check-suppressions-base '$remote_run/'; } &&
          rm -f files && cd .. && rmdir '$remote_run.lists'"
    }
    copying=1
    watched "$HOST" copy_it
    rc=$?
    copying=0
    if [ "$rc" = 124 ] || [ "$rc" = 125 ]; then
      drop_copylock
      cleanup_partial_copy
      [ "$rc" != 125 ] || over_time busy
      dropped "$HOST"
      continue
    elif [ "$rc" != 0 ]; then
      drop_copylock
      cleanup_partial_copy
      # The next host that can run it, before this Mac (6 Nov: Tinker Desk
      # dropped off mid-copy and the check ran on the M5).
      if host_is_low; then
        echo "Couldn't copy this checkout to $HOST (it has $FREE_GIB GiB free, and this check wants $MIN_FREE_GIB GiB); trying the others." >&2
        LOW_COPY+="${LOW_COPY:+, }$HOST has $FREE_GIB GiB free"
      else
        echo "Couldn't copy this checkout to $HOST; trying the others." >&2
        # ssh's own 255 (or rsync's, for its ssh): the connection, maybe.
        [ "$rc" != 255 ] || LOST+=" $HOST"
        # Still answering: the copy failed there, not the link (a link that
        # went is what sends a check to this Mac; Codex's review, 14 Nov).
        if timed 20 "${PING[@]}" "$HOST" true </dev/null >/dev/null 2>&1; then
          CANT_COPY+="${CANT_COPY:+; }$HOST: it answers, but the copy to it failed"
        fi
      fi
      SKIP+=" $HOST"
      continue
    fi
    drop_copylock
    copied_host="$HOST" copy_secs=$((SECONDS - start))
    echo "Checking on $HOST (copied in ${copy_secs}s; THREADBEAR_CHECK_HOST= ./check.sh --local runs here)"
  fi

  ARGS=(${BASE_ARGS[@]+"${BASE_ARGS[@]}"})

  quoted=""
  for a in ${ARGS[@]+"${ARGS[@]}"}; do quoted+=" $(printf '%q' "$a")"; done
  inner="/bin/bash $(printf '%q' "$remote_run/scripts/check-remote.sh") --on-host $id$quoted"
  guard_pid=-
  # Under hangup-guard.sh, so the check stops there when this does, or when
  # `watched` gives up on the host, rather than running on with the host's
  # lock (13 Nov, remote.sh's run that went on recording on Tinker Desk). Its
  # stdin is the ssh's, which lockf and flock pass on: see alive_stdin. Inside
  # the lock, so a Desk Runner check has stopped before the next one can
  # start (Codex's review). One that loses its ssh while waiting for the lock
  # stops as soon as it gets it.
  guarded="$(guarded_cmd "$guard_pid" /bin/bash -c "$inner")"
  # The host's gate (scripts/perf-lock.pl) first, held throughout as the
  # check has the host alone: builds that share the host hold the check lock
  # shared, and macOS grants a shared lock even while this waits for it, so
  # without the gate a stream of overlapping builds would keep a check out.
  # Then the check lock. scripts/host-turn.sh takes both there, a landing's
  # check (FIRST) ahead of anything else waiting.
  # A free host is taken without waiting (75 if another check got there
  # first); otherwise this waits for its turn.
  now=0
  [ "$FREE" = 1 ] && [ "$tries" -lt 3 ] && now=1
  run="$guarded"
  # A server that runs its own runner and threads: the check goes in under them.
  [ "$HOST_OS" != Linux ] || run="nice -n 10 $guarded"
  remote_cmd="/bin/bash '$remote_run/scripts/host-turn.sh' $TURN $([ "$now" = 1 ] && echo now || echo wait) '$remote_base' $id $(single_quoted "$HOST") $(single_quoted "$run")"

  # A failed step's log path is on the host: its logs come back here, and the
  # path in the output is changed to match.
  local_logs="$(mktemp -d "${TMPDIR:-/tmp}/threadbear-check-remote.XXXXXX")"
  check_ssh() { "${SSH[@]}" "$HOST" "$remote_cmd" <&7; }
  # In the background with a wait, so a TERM, HUP or INT to this script is
  # taken at once (on_signal) rather than once the check ends: bash holds a
  # trap until a pipeline it's waiting on has finished (Codex's review).
  queued_at=$SECONDS
  ( watched "$HOST" check_ssh 2>&1 | rewrite_logs "$remote_base/tmp-$id/threadbear-check." "$local_logs"; exit "${PIPESTATUS[0]}" ) &
  waiter=$!
  # Waiting in line with other hosts to look at, and a copy quick enough to
  # make again elsewhere (a slow one waits, as above).
  if [ "$now" = 0 ] && [ "${#HOSTS[@]}" -gt 1 ] && [ "$copy_secs" -lt "$stay_secs" ] && leave_line "$waiter"; then
    echo "Left check host queue after $((SECONDS - queued_at))s"
    rm -rf "$local_logs"
    copied_host=""
    moves=$((${moves:-0} + 1))
    continue
  fi
  wait "$waiter"
  code=$?
  if [ "$code" = 125 ]; then
    rmdir "$local_logs" 2>/dev/null
    # Still waiting for the host's lock, the check never started: its copy is
    # still under runs/, which --on-host moves out once it has the lock. A
    # host that doesn't answer is taken as still waiting too; a run that did
    # start (a hung step) is the check's own failure (Codex, 9 Nov).
    if ! timed 15 "${SSH[@]}" "$HOST" "test ! -d '$remote_run'" >/dev/null 2>&1; then
      if [ "$now" = 0 ]; then echo "Left check host queue after $((SECONDS - queued_at))s"; fi
      over_time busy
    fi
    over_time
  fi
  # 255 is ssh's own: the connection went before the check ended. Like a host
  # that stops answering, it's the next host's (or, with none, this Mac's): a
  # run that can't finish anywhere would hold the landing for nothing.
  if [ "$code" = 124 ] || [ "$code" = 255 ]; then
    # Its copy over there goes with that host's own clean-up (half a day).
    rmdir "$local_logs" 2>/dev/null
    if [ "$code" = 255 ]; then
      echo "Lost the connection to $HOST during the check; trying the others." >&2
      SKIP+=" $HOST"
      LOST+=" $HOST"
      timed 10 "${SSH[@]}" -O exit "$HOST" >/dev/null 2>&1
      # A new connection still gets in: the check's channel broke, not the
      # host, which is no reason to run it here (Codex, 14 Nov).
      if timed 20 "${PING[@]}" "$HOST" true </dev/null >/dev/null 2>&1; then
        CANT_COPY+="${CANT_COPY:+; }$HOST: the check's connection broke, though it still answers"
      fi
    else
      dropped "$HOST"
    fi
    copied_host=""
    continue
  fi
  if [ "$now" = 1 ] && [ "$code" = 75 ]; then
    # Never started. Its copy stays for the next go (above).
    rmdir "$local_logs" 2>/dev/null
    if [ "$copy_secs" -ge "$stay_secs" ]; then echo "Another check took $HOST first; waiting for it there, as the copy took ${copy_secs}s."
    else echo "Another check took $HOST first; choosing again."; fi
    tries=$((tries + 1))
    continue
  fi
  # The lowest the disk went during the run (the sampler --on-host keeps),
  # else the disk as the failure left it (keep_logs), else as it is now. -s:
  # a full disk can leave a file empty. Leading zeros go: it's written
  # padded, so it can be written over in place.
  fail_kb=""
  if [ "$code" != 0 ]; then
    # Both files when there are both, the lower one counting: a disk that
    # filled between two samples shows in the end's (Codex's review).
    fail_kb=""
    for kb in $(watched "$HOST" "${SSH[@]}" "$HOST" "cd '$remote_base' && if [ -s 'kept-$id/min-free-kb' ] || [ -s 'kept-$id/free-kb' ]; then cat 'kept-$id/min-free-kb' 2>/dev/null; echo; cat 'kept-$id/free-kb' 2>/dev/null; echo; else $free_cmd; fi" 2>/dev/null); do
      case "$kb" in -[0123456789]*) kb=0 ;; esac
      case "$kb" in ""|*[!0123456789]*) continue ;; esac
      [ "${#kb}" -le 15 ] || continue
      kb="$((10#$kb))"
      if [ -z "$fail_kb" ] || [ "$kb" -lt "$fail_kb" ]; then fail_kb="$kb"; fi
    done
  fi
  # A host that ran out of disk during the check: what failed failed for want
  # of space, not for anything in what it checks, and counting it as the
  # landing's would have tb land halve a group and look for a culprit that
  # isn't there (20 Nov, the cloud box at 0.1 GiB). So it's run again on
  # another host that can take it, or this one once idle build folders there
  # are given back if it's the only one.
  if [ "$code" != 0 ] && ran_out "$fail_kb"; then
    if [ "$disk_tries" -lt "$DISK_RETRIES" ]; then
      disk_tries=$((disk_tries + 1))
      others=""
      for h in "${HOSTS[@]}"; do
        case "$h" in -*|""|"$HOST") continue ;; esac
        case " $SKIP " in *" $h "*) continue ;; esac
        others+=" $h"
      done
      if [ -n "$others" ]; then
        echo "$HOST ran out of disk during this check (${OUT_GIB} GiB free at the lowest), so what failed there may have failed for want of space. Running it again on another host." >&2
        # Set aside, not given up: if no other host can take it (a Linux
        # one for a check that needs a Mac, one that's gone), it's run here
        # again after all (Codex's and Gemini's reviews).
        SKIP+=" $HOST"
        OUT_HOSTS+=" $HOST"
      else
        echo "$HOST ran out of disk during this check (${OUT_GIB} GiB free at the lowest), so what failed there may have failed for want of space. Running it again there, after giving back idle build folders." >&2
        make_room "$HOST" "$remote_base" >/dev/null 2>&1
      fi
      watched "$HOST" "${SSH[@]}" "$HOST" "rm -rf '$remote_base/kept-$id' '$remote_run'" 2>/dev/null
      rm -rf "$local_logs"
      copied_host=""
      continue
    fi
    DISK_OUT=1
  fi
  break
done

# find, not a glob: the host's login shell may be zsh, which complains
# out loud when a glob matches nothing.
kept="$(watched "$HOST" "${SSH[@]}" "$HOST" "find '$remote_base/kept-$id' -maxdepth 1 -name 'threadbear-check.*' 2>/dev/null | head -1")"
if [ -n "$kept" ]; then
  watched "$HOST" rsync -a -e "${SSH[*]}" "$HOST:$kept/" "$local_logs/" >/dev/null
fi
watched "$HOST" "${SSH[@]}" "$HOST" "rm -rf '$remote_base/kept-$id' '$remote_run'" 2>/dev/null
[ -n "$(ls -A "$local_logs")" ] || rmdir "$local_logs"

# Last, so it's the line read: what a full disk breaks often looks nothing like
# one (a CodeSign error, 7 Nov).
if [ "${DISK_OUT:-0}" = 1 ]; then
  # Tried again and out of disk every time: the hosts' trouble, not the
  # check's, so it ends as one that no host could take (BUSY_EXIT; tb land
  # then blames none of the landings in it).
  echo "This check failed because $HOST ran out of disk during it (${OUT_GIB} GiB free at the lowest), not because of anything it checks: each of its $((disk_tries + 1)) tries ran a host out of disk. Free some space there (desktop/scripts/trim-remote-cache.sh gives back idle build folders) and run it again." >&2
  exit "$BUSY_EXIT"
fi
if low_on_room "$fail_kb"; then
  echo "$HOST had only $FREE_GIB GiB free when this failed, and this check wants $MIN_FREE_GIB GiB, which may be why. Free some space there and run it again." >&2
fi
exit "$code"
