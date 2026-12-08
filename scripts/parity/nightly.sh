#!/bin/bash
# The nightly parity run, from Mike's main Mac: copies main to Tinker Desk,
# runs scripts/parity/run.sh there in its desktop session (the simulator,
# the Android emulator and the GPUI app's window need one), brings the
# pictures back to ~/Library/Caches/Threadbear/parity/<time>/ (index.html
# shows them side by side), and has Opus compare each scenario's iPhone,
# Android and website pictures with the Mac's (looks.ts). The last 7 runs
# are kept.
#
# Mike's setup only: nothing calls it but his schedule, and it needs a
# parity host (THREADBEAR_PARITY_HOST or checkHosts) with Xcode, Chrome,
# Desk Runner and the Android SDK in /Volumes/TinkerSSD/android-parity,
# plus a small-model pool here for the comparison. check.sh, CI and setup
# never run it, so a fork without those never meets it (docs/parity-run.md).
#
#   scripts/parity/nightly.sh          run it now and wait (about 3 minutes warm)
#   scripts/parity/nightly.sh --check  for the schedule's check (5 minutes at
#                                      most): prints a finished run's problems
#                                      once, else starts a run in the
#                                      background and prints nothing
#
# The schedule runs --check at 2:00 and 4:00: the first starts the run, the
# second reports it, so a thread starts only when something didn't show.
set -uo pipefail
# The Mac to run it on: THREADBEAR_PARITY_HOST, else a reachable Mac check host in
# runner.json (checkHosts, as check.sh reads it). It needs Xcode, Chrome and
# Desk Runner (~/.local/bin/desk) for the simulator and the GPUI app, and
# Rust (remote.sh's, in ~/.cache/threadbear-check/gpui) to build it.
RUNNER_JSON="${THREADBEAR_HOME:-$HOME/Library/Application Support/Threadbear}/runner.json"
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
. "$ROOT/scripts/parity/host.sh"
# Only a run needs it: --check reading a finished gallery doesn't (4 Dec: the
# host didn't answer at 04:00 and the report of the 02:00 run failed).
pick_host() {
  HOST=$(
    if [ -n "${THREADBEAR_PARITY_HOST:-}" ]; then
      printf '%s\n' "$THREADBEAR_PARITY_HOST"
    else
      /usr/bin/python3 -c 'import json,sys
try:
  j=json.load(open(sys.argv[1])); h=j.get("checkHosts") or j.get("checkHost") or []
  h=[h] if isinstance(h,str) else h
  print("\n".join(x for x in h if isinstance(x,str)))
except Exception: pass' "$RUNNER_JSON"
    fi | parity_host
  ) || { echo "Parity could not start: no reachable Mac with Desk Runner (THREADBEAR_PARITY_HOST or $RUNNER_JSON)."; exit 1; }
}
KEEP="$HOME/Library/Caches/Threadbear/parity"
REMOTE=.cache/threadbear-parity
mkdir -p "$KEEP"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10)

if [ "${1:-}" = "--check" ]; then
  # The gallery on disk can still be waiting for the visual check.
  [ -f "$KEEP/.running" ] && kill -0 "$(cat "$KEEP/.running")" 2>/dev/null && exit 0
  latest=$(ls -d "$KEEP"/20* 2>/dev/null | sort | tail -1)
  if [ -n "$latest" ] && [ -f "$latest/results.json" ] && [ ! -f "$latest/.reported" ]; then
    problems=$(/usr/bin/python3 "$ROOT/scripts/parity/report.py" "$latest" 2>/dev/null) ||
      problems="Could not read the parity results in $latest/results.json."
    touch "$latest/.reported"
    [ -n "$problems" ] && printf 'The parity run of %s found:\n%s\nIts pictures: %s/index.html\n' "$(basename "$latest")" "$problems" "$latest"
    exit 0
  fi
  if [ -n "$latest" ] && [ -f "$latest/.failed" ] && [ ! -f "$latest/.reported" ]; then
    touch "$latest/.reported"
    printf "The parity run of %s didn't finish:\n%s\n" "$(basename "$latest")" "$(tail -20 "$latest/run.log")"
    exit 0
  fi
  pick_host
  THREADBEAR_PARITY_HOST=$HOST nohup "$0" > /dev/null 2>&1 &
  exit 0
fi
pick_host

echo $$ > "$KEEP/.running"
trap 'rm -f "$KEEP/.running"' EXIT
stamp=$(date +%Y-%m-%d-%H%M)
dest="$KEEP/$stamp"
mkdir -p "$dest"
# What's committed on main, never a working tree another thread is editing
# (THREADBEAR_PARITY_REF names another commit, to try a change first).
main=$(git -C "$ROOT" rev-parse "${THREADBEAR_PARITY_REF:-main}")
echo "main at $main" > "$dest/run.log"
stage=$(mktemp -d)
git -C "$ROOT" archive "$main" | tar -x -C "$stage"
# Into the same folder each night, so packages and Swift builds stay warm;
# --delete keeps it to main's files, apart from what builds make.
# Its symlinks go first, as rsync puts them back: macOS's rsync won't write
# a file where one was (21 Nov: main turned the iPhone kit's links to the
# Swift app into files, and the copy failed).
"${SSH[@]}" "$HOST" "mkdir -p $REMOTE/src && find $REMOTE/src \( -name node_modules -o -name .build -o -name build -o -name .gradle \) -prune -o -type l -exec rm -f {} +" &&
  rsync -a --delete --exclude node_modules --exclude .build --exclude .parity-packages \
    --exclude /android-native/.gradle --exclude /android-native/app/build --exclude /android-native/kit/build -e "${SSH[*]}" "$stage/" "$HOST:$REMOTE/src/" >> "$dest/run.log" 2>&1
copied=$?
rm -rf "$stage"
if [ $copied -ne 0 ]; then
  echo "couldn't copy main to $HOST" >> "$dest/run.log"
  touch "$dest/.failed"
  exit 1
fi
# Under hangup-guard.sh, so a run stopped here stops driving the host's
# screen too. Desk Runner starts it away from the guard, so it says where it
# is in a pidfile of the run's own, and doesn't start if this has already
# gone; old ones are cleared after a week.
. "$ROOT/scripts/remote-guard-lib.sh"
alive_stdin 7
pidfile="$REMOTE/run-$stamp-$$.pid"
# The last run's pictures and log go first: on 19 Nov a run that never
# started brought back the night before's, and they were reported as new.
"${SSH[@]}" "$HOST" "find $REMOTE -maxdepth 1 -name 'run-*.pid*' -mtime +7 -exec rm -f {} + 2>/dev/null; rm -rf $REMOTE/out $REMOTE/run.log; true" >/dev/null 2>&1
inner="echo \$\$ >$pidfile; [ ! -e $pidfile.gone ] || exit 129; cd ~/$REMOTE/src && bash scripts/parity/run.sh ~/$REMOTE/out > ~/$REMOTE/run.log 2>&1; echo exit \$? >> ~/$REMOTE/run.log"
# In the background with a wait, so a TERM, HUP or INT to this script stops
# the ssh, and with it the run, at once (Codex's review).
# What perf-lock says (why a run couldn't start, such as Desk Runner missing
# a permission) goes in the run's log.
"${SSH[@]}" "$HOST" "perl $REMOTE/src/scripts/perf-lock.pl --desk $pidfile bash -c $(single_quoted "$inner")" <&7 >> "$dest/run.log" 2>&1 &
ssh_pid=$!
# A time limit, so a run that hangs gives up the host's build lock. On 18 Nov
# one sat from 02:10 to 07:10 (behind a macOS prompt nobody was there to
# answer), and every build and check for that Mac queued behind it. A warm
# run takes about 3 minutes, a cold GPUI build under load about 40. Stopping
# the ssh is the usual way out: the host's hangup guard stops the run and
# frees the locks. THREADBEAR_PARITY_LIMIT is in seconds.
limit=${THREADBEAR_PARITY_LIMIT:-7200}
( sleep "$limit" & sleeper=$!
  trap 'kill $sleeper 2>/dev/null; exit 0' TERM
  wait $sleeper && kill -0 $ssh_pid 2>/dev/null && touch "$dest/.timed-out" && kill $ssh_pid 2>/dev/null ) &
watchdog=$!
trap 'kill $ssh_pid $watchdog 2>/dev/null; exit 143' TERM
trap 'kill $ssh_pid $watchdog 2>/dev/null; exit 129' HUP
trap 'kill $ssh_pid $watchdog 2>/dev/null; exit 130' INT
wait $ssh_pid
kill $watchdog 2>/dev/null
wait $watchdog 2>/dev/null
trap - TERM HUP INT
rsync -a -e "${SSH[*]}" "$HOST:$REMOTE/out/" "$dest/" >/dev/null 2>&1
"${SSH[@]}" "$HOST" "[ ! -f ~/$REMOTE/run.log ] || grep -v '^dev-app: screencapture' ~/$REMOTE/run.log" >> "$dest/run.log" 2>&1
# Where it was when stopped: the last lines of the step log it wrote last
# (run.sh keeps each step's in out/), so --check's tail says which step and part.
if [ -f "$dest/.timed-out" ]; then
  last=$(ls -t "$dest"/*.log 2>/dev/null | grep -v '/run\.log$' | head -1)
  [ -n "$last" ] && { echo "the last of ${last##*/}:"; tail -5 "$last"; } >> "$dest/run.log"
fi
# Last, so --check's tail of the log ends with it.
[ -f "$dest/.timed-out" ] && echo "stopped after $((limit / 60)) minutes, nightly.sh's time limit (THREADBEAR_PARITY_LIMIT), so it gave up $HOST's build lock" >> "$dest/run.log"
# The looks check, here where the Claude logins are, then the page again
# with what it found.
if [ -f "$dest/results.json" ]; then
  . "$ROOT/runner/scripts/find-node.sh"
  if NODE="$(threadbear_find_node)"; then
    echo "comparing the pictures with the Mac's" >> "$dest/run.log"
    "$NODE" "$ROOT/scripts/parity/looks.ts" "$dest" >> "$dest/run.log" 2>&1 || echo "the looks check failed" >> "$dest/run.log"
    "$NODE" "$ROOT/scripts/parity/gallery.mjs" "$dest" > /dev/null 2>> "$dest/run.log"
  fi
fi
[ -f "$dest/results.json" ] || touch "$dest/.failed"
# The last 7 runs.
ls -d "$KEEP"/20* 2>/dev/null | sort -r | tail -n +8 | while read -r old; do rm -rf "$old"; done
echo "$dest/index.html"
[ -f "$dest/results.json" ] && /usr/bin/python3 -c 'import json,sys; j=json.load(open(sys.argv[1])); f=j["failures"]+j.get("differences",[]); [print(x) for x in f]; sys.exit(1 if f else 0)' "$dest/results.json"
