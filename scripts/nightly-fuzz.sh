#!/bin/bash
# Tinker Desk's nightly bug hunt (Mike asked on 18 Nov 2026, after a fuzzing
# experiment: ~/dev/me/misc/threadbear-fuzz on his Mac). From about 11pm to
# 6am it takes turns on the host with everything else, about 10 minutes a
# round, rotating the three tools in features/README.md ("Hunting bugs on
# purpose"): stress rounds under a slow runner, a free model using the app,
# and a random walk with a misbehaving runner. Each night's findings go to
# nights/<date>/ with a summary.json, which a morning job on Mike's Mac reads
# and turns into fix threads (~/dev/me/misc/schedules/threadbear-bug-hunt).
#
#   scripts/nightly-fuzz.sh --install     on Tinker Desk: the LaunchAgent and OpenCode
#   scripts/nightly-fuzz.sh --uninstall   takes both away again, and the nights
#   scripts/nightly-fuzz.sh run [--minutes N]   a night now (N minutes, or until 6am)
#
# Everything lives in ~/.cache/threadbear-check/nightly, as the host is also
# where clean installs of Threadbear get tried: its own copy of main (src/,
# fetched with the read-only deploy key), OpenCode with its config and data
# kept inside opencode/ and on nobody's PATH, and nights/. No sign-ins: the
# free model needs none.
#
# Making way: every round goes through remote.sh's "local" host with --try,
# so it starts only when no check, build or measurement holds the host or is
# waiting for it, and a busy host means trying again in a few minutes. No
# round starts while Poddle's 3am phone tests run (their own lock is never
# taken here), nor in the ten minutes before they start.
set -uo pipefail
base="$HOME/.cache/threadbear-check/nightly"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
label=app.mikecann.threadbear-nightly-fuzz
plist="$HOME/Library/LaunchAgents/$label.plist"
oc_home="$base/opencode"

case "${1:-}" in
  --install)
    mkdir -p "$base/nights" "$oc_home/bin" "$HOME/Library/LaunchAgents"
    [ -x "$oc_home/bin/opencode" ] || { echo "Put OpenCode's binary at $oc_home/bin/opencode first (copied from a Mac that has it)." >&2; exit 1; }
    # Through Desk Runner (~/.local/bin/desk), not straight from launchd: on
    # macOS 27 a process launchd starts can't write in the folders remote.sh's
    # runs made there ("Operation not permitted", 18 Nov), while Desk Runner
    # and ssh sessions can. Fetch main, then run the copy just fetched. The fetch happens here, not
    # in the script, as bash reads a script while it runs it. A failed fetch
    # (no network) runs last night's copy.
    cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/python3</string><string>$HOME/.local/bin/desk</string>
    <string>export SHELL=/bin/zsh; cd "$base/src" &amp;&amp; { git fetch -q origin main &amp;&amp; git reset -q --hard FETCH_HEAD; exec /bin/bash scripts/nightly-fuzz.sh run; }</string>
  </array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>0</integer></dict>
  <key>EnvironmentVariables</key><dict><key>SHELL</key><string>/bin/zsh</string><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StandardOutPath</key><string>$base/launchd.log</string>
  <key>StandardErrorPath</key><string>$base/launchd.log</string>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
PLIST
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
    echo "Installed $label: nightly at 23:00, runs in $base."
    exit 0 ;;
  --uninstall)
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    rm -rf "$base"
    echo "Removed $label and $base."
    exit 0 ;;
  run) shift ;;
  *) echo "usage: $0 --install | --uninstall | run [--minutes N]" >&2; exit 2 ;;
esac

minutes=""
[ "${1:-}" != --minutes ] || minutes="${2:?--minutes needs a number}"

# One night at a time.
if [ -z "${NIGHTLY_FUZZ_LOCKED:-}" ]; then
  mkdir -p "$base"
  NIGHTLY_FUZZ_LOCKED=1 exec /usr/bin/lockf -t 0 "$base/.running" /bin/bash "$0" run "$@"
fi

now() { date +%s; }
night="$(date +%F)"
out="$base/nights/$night"
[ -z "$minutes" ] || out="$base/nights/$night-try-$(date +%H%M)"
mkdir -p "$out"
log="$out/night.log"
exec >>"$log" 2>&1
say() { echo "$(date '+%H:%M:%S') $*"; }

if [ -n "$minutes" ]; then
  stop=$(( $(now) + minutes * 60 ))
else
  # 6am tomorrow, or today when started after midnight.
  if [ "$(date +%H)" -lt 12 ]; then stop="$(date -j -v6H -v0M -v0S +%s)"; else stop="$(date -j -v+1d -v6H -v0M -v0S +%s)"; fi
fi
say "night $night from $(git -C "$root" log -1 --format='%h %s' 2>/dev/null | cut -c1-80), until $(date -r "$stop" '+%H:%M')"

. "$root/runner/scripts/find-node.sh"
NODE="$(threadbear_find_node)" || { say "no node"; exit 1; }

# Old nights go after two weeks.
find "$base/nights" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} + 2>/dev/null

poddle_busy() {
  pgrep -f e2e-remote-worker.mjs >/dev/null 2>&1 && return 0
  # Ten minutes before its 3am start: a round then would still be going.
  local hm; hm="$(date +%H%M)"
  [ "$hm" -ge 0250 ] && [ "$hm" -lt 0300 ]
}

# The free model through OpenCode, kept inside opencode/ (XDG folders and all),
# so nothing outside it knows OpenCode is there.
oc_env=(OPENCODE_BIN="$oc_home/bin/opencode" XDG_CONFIG_HOME="$oc_home/config" XDG_DATA_HOME="$oc_home/data"
  XDG_CACHE_HOME="$oc_home/cache" XDG_STATE_HOME="$oc_home/state" OPENCODE_DISABLE_AUTOUPDATE=1)
# OpenCode's free models come and go (GLM 5.3 Flash, the experiment's most
# careful, was withdrawn on 18 Nov, hours after it), so a list: one that says
# it's deprecated or gone is dropped for the night and the next one used.
read -r -a models <<<"${NIGHTLY_FUZZ_MODELS:-deepseek-v4.1-flash-free mimo-v2.6-flash-free minimax-m3.1-flash-free}"
model_i=0
areas=("Sidebar and inbox" "Thread header" "Transcript row kinds" "Composer" "Cards in the composer" "Highlights"
  "Rich content" "Patches panels" "File previews" "Projects, Librarian" "Settings" "Navigation, shortcuts")
conds=(slow slow+dark slow+narrow slow+wide slow+motion order)
agent_backoff_until=0
# OpenCode 2 leaves a background service behind even with --standalone, so
# it's stopped after every model round and when the night ends.
stop_opencode() { pkill -f "$oc_home/bin/opencode" 2>/dev/null || true; }
# A round runs in its own process group (see the cap below), so the night
# ending early has to stop it itself.
pid=""
trap 'stop_opencode; [ -z "$pid" ] || kill -TERM -- "-$pid" 2>/dev/null; [ -z "${probe_pid:-}" ] || { pkill -KILL -P "$probe_pid"; kill -KILL "$probe_pid"; } 2>/dev/null' EXIT

# Whether making a folder on the build volume is held up. The check folder
# (~/.cache/threadbear-check/gpui) is a volume on Tinker Desk's USB SSD, so
# macOS checks Removable Volumes access on every file made there by a process
# without Full Disk Access, and Desk Runner's children are such processes (ssh
# sessions aren't: sshd has it). sandboxd asks the user's tccd one request at a
# time, so while any program's Removable Volumes prompt waits unanswered on
# Tinker Desk's screen, every such file made by a Desk Runner child sleeps
# behind it, though Desk Runner's own access was granted long ago. On 22 Nov a
# headless Chromium's prompt from 13:16 sat there until 07:33 the next
# morning, and each of the night's 5 rounds hung 47 minutes in remote.sh's
# first mkdir. Run first, so a held night waits with the reason in night.log
# and summary.json instead. The probe is left behind if it's held: it finishes
# when the prompt is answered, and the next check takes it away.
#
# A mkdir isn't always what's held, though. From 7 Dec 13:45 a Removable
# Volumes request of colima's (Poddle's tests) went unanswered until someone
# allowed it at 05:56 the next morning; the probe passed before every round,
# remote.sh copied and rsynced as usual, and then the build's own processes
# (the rustup cargo on that disk, bash) slept in the approval wait, so all 5
# rounds hung 47 minutes, stress ones in "Compiling threadbear-gpui", with
# nothing in their logs to say why. The kernel says it, about every 5 s for
# each process kept waiting ("(Sandbox) watchdog expired for approval entry
# <n> (kTCCService<what>, pid <pid>)"), and there were none at all in the
# day before. So a process kept waiting over a minute for Removable Volumes
# approval in the last 3 minutes holds the night too, and a round whose own
# process waits (below) is stopped as held rather than left to its 47.
probe="$HOME/.cache/threadbear-check/gpui/.nightly-probe"
probe_pid=""
# Why the last volume_held said held, for night.log and held.jsonl.
held_why=""
volume_held() {
  local waits
  waits="$(approval_waits 3 | still_waiting 60 SystemPolicyRemovableVolumes)"
  if [ -n "$waits" ]; then
    held_why="macOS has kept $(printf '%s\n' "$waits" | wc -l | tr -d ' ') process(es) waiting over a minute for Removable Volumes approval ($(printf '%s\n' "$waits" | describe_waits | paste -sd ';' - | sed 's/;/; /g'))"
    return 0
  fi
  [ -d "${probe%/*}" ] || return 1
  held_why="making a folder in the check folder is held up"
  # A probe still held from the last check: no second one queued behind it.
  if [ -n "$probe_pid" ] && kill -0 "$probe_pid" 2>/dev/null; then return 0; fi
  # All of it in the background, the rmdirs too, as any of them can be held.
  ( rmdir "$probe" 2>/dev/null; mkdir "$probe" && rmdir "$probe" ) </dev/null >/dev/null 2>&1 &
  probe_pid=$!
  local i=0 rc=0
  while kill -0 "$probe_pid" 2>/dev/null; do
    [ "$i" -lt 30 ] || return 0
    sleep 1; i=$((i + 1))
  done
  wait "$probe_pid" || rc=$?
  probe_pid=""
  # Failing outright isn't a prompt: the round finds out, and three rounds
  # failing at once end the night.
  [ "$rc" = 0 ] || say "couldn't make a folder in the check folder (mkdir exit $rc)"
  return 1
}
# The processes macOS kept waiting for a privacy approval in the last <minutes>,
# from those kernel lines: "<pid> <service> <first> <last>" a line, the times
# in seconds of the day (past midnight, more than 86400). NIGHTLY_FUZZ_APPROVAL_LOG,
# a file of such lines, stands in for the log, for a try.
approval_waits() {
  { if [ -n "${NIGHTLY_FUZZ_APPROVAL_LOG:-}" ]; then cat "$NIGHTLY_FUZZ_APPROVAL_LOG"
    else limited 30 /usr/bin/log show --last "${1:-3}m" --style compact --predicate 'eventMessage BEGINSWITH "watchdog expired for approval entry"' 2>/dev/null; fi; } |
    sed -nE 's/^[0-9-]+ ([0-9]+):([0-9]+):([0-9]+)[.0-9]* .*approval entry [0-9]+ \(kTCCService([A-Za-z]+), pid ([0-9]+)\).*/\5 \4 \1 \2 \3/p' |
    awk '{ t = $3 * 3600 + $4 * 60 + $5; k = $1 " " $2
           # Past midnight; not a line a second out of order, or the clock put back.
           if (k in b && t < b[k] - 43200) t += 86400
           if (!(k in a)) { a[k] = t; order[++n] = k }
           b[k] = t }
         END { for (i = 1; i <= n; i++) print order[i], a[order[i]], b[order[i]] }'
}
# still_waiting <seconds> [service] [HH:MM:SS]: the approval_waits lines of
# processes waiting that long (for that service), and still waiting: the
# kernel named them in the 30 s before that time (now, or when the log was
# read, as log show can take half a minute on a busy host), so one whose
# prompt was answered meanwhile doesn't count.
still_waiting() {
  awk -v min="$1" -v svc="${2:-}" -v now="${3:-$(date +%H:%M:%S)}" '
    BEGIN { split(now, h, ":"); now = h[1] * 3600 + h[2] * 60 + h[3] }
    { t = now; if (t < $3 - 43200) t += 86400
      if ((svc == "" || $2 == svc) && $4 - $3 >= min && t - $4 <= 30) print }'
}
# approval_waits lines in, a line each out: the process, what it waits for and how long.
describe_waits() {
  local wpid service first last cmd
  while read -r wpid service first last; do
    cmd="$(ps -ww -o command= -p "$wpid" 2>/dev/null | cut -c1-120)"
    echo "pid $wpid ${cmd:-(gone now)} has waited $(( (last - first) / 60 )) min $(( (last - first) % 60 )) s for $service"
  done
}
# <seconds> <command...>: the command, stopped by an alarm after that long
# (macOS has no timeout). For a look at the check volume, which can be held.
limited() { perl -e 'alarm shift; exec { $ARGV[0] } @ARGV or exit 127' "$@"; }
# The round's processes: its own group, and the run Desk Runner started for
# it, which leads groups of its own (scripts/perf-lock.pl --desk), found by
# its run's name (run-<key>-<pid>-<n>, in each of its command lines), so the
# pidfile on the check volume isn't read; then everything under those.
round_pids() {
  local snap tag
  # -ww: whole command lines, as the run's name is far along them and ps
  # cuts them to 80 columns without a terminal. A command line with newlines
  # in it (perf-lock.pl's desk start) runs on over lines that aren't processes.
  # (Every awk here reads to the end: one that stopped early left printf a
  # broken pipe to complain of in night.log, each minute.)
  snap="$(ps -ww -A -o pid=,ppid=,pgid=,command= | awk '$1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/')"
  tag="$(printf '%s\n' "$snap" | awk -v g="$pid" '!found && $3 == g && /perf-lock\.pl/ && / --desk / { if (match($0, /run-[0-9a-f]+-[0-9]+-[0-9]+\.pid/)) { print substr($0, RSTART, RLENGTH - 4); found = 1 } }')"
  printf '%s\n' "$snap" | awk -v g="$pid" -v tag="${tag:-}" '
    { p[$1] = $2; grp[$1] = $3; ids[NR] = $1
      if ($3 == g) keep[$1] = 1
      else if (tag != "" && index($0, tag)) { keep[$1] = 1; if ($1 == $3) lead[$3] = 1 } }
    END {
      # A group a tagged process leads keeps what was left of it (orphans
      # handed to launchd); never the group of Desk Runner itself, which none leads.
      for (i = 1; i <= NR; i++) if (grp[ids[i]] in lead) keep[ids[i]] = 1
      do { more = 0; for (i = 1; i <= NR; i++) { x = ids[i]; if (!(x in keep) && (p[x] in keep)) { keep[x] = 1; more = 1 } } } while (more)
      for (x in keep) print x
    }'
}
# What a round is doing and waiting for, into its log: its processes, any of
# them macOS keeps waiting for an approval (and anything else it keeps waiting
# for Removable Volumes), and who holds the host's locks and build folders.
round_report() {
  local pids waits f hpid="" since="" label=""
  pids="$(round_pids | paste -sd, -)"
  echo "--- $1 ($(date +%H:%M:%S)): the round's processes (state U is stuck in the kernel), then what holds it up"
  [ -z "$pids" ] || ps -ww -o pid=,ppid=,pgid=,stat=,etime=,%cpu=,command= -p "$pids" | cut -c1-300
  waits="$(approval_waits 3 | still_waiting 0 | awk -v pids=",$pids," 'index(pids, "," $1 ",") || ($2 == "SystemPolicyRemovableVolumes" && $4 - $3 >= 60)')"
  if [ -n "$waits" ]; then
    echo "macOS is keeping these waiting for a privacy approval, which nobody at Tinker Desk's screen can give:"
    printf '%s\n' "$waits" | describe_waits | sed 's/^/  /'
    f="$(waiting_prompt | LC_ALL=C tr -d '\000-\037')"
    echo "  the prompt waiting on the screen: ${f:-none found in the tccd log}"
  else
    echo "nothing waiting for a macOS privacy approval"
  fi
  # The host lock's holder notes (scripts/perf-lock.pl), on the home disk.
  for f in "$HOME/.cache/threadbear-perf.lock.holder" "$HOME"/.cache/threadbear-perf.lock.holder.build-*; do
    [ -f "$f" ] || continue
    hpid="" since="" label=""
    { read -r hpid; read -r since; read -r label; } 2>/dev/null <"$f" || true
    case "$hpid" in ""|*[!0-9]*) since="" ;; esac
    case "$since" in ""|*[!0-9]*) echo "host lock (${f##*/}): a note with no holder in it"; continue ;; esac
    echo "host lock (${f##*/}): perf-lock pid $hpid for $(( ($(now) - since) / 60 )) min, $(kill -0 "$hpid" 2>/dev/null && echo running || echo "gone, its cleanup stopping what it left"): $label"
  done
  # The locks on the check volume: every process with one open (holder or
  # waiter), looked at with a limit as the volume can be held.
  for f in "$HOME/.cache/threadbear-check/gpui"/shared-*.lock "$HOME/.cache/threadbear-check/gpui/perf-slot.lock" "$HOME/.cache/threadbear-check/gate" "$HOME/.cache/threadbear-check/lock" "$HOME/.cache/threadbear-perf.lock"; do
    [ -e "$f" ] || continue
    hpid="$(limited 10 lsof -nP -t "$f" 2>/dev/null | paste -sd, -)"
    [ -n "$hpid" ] || { echo "${f#"$HOME/"}: open in nothing"; continue; }
    echo "${f#"$HOME/"}: open in"
    ps -ww -o pid=,stat=,etime=,command= -p "$hpid" | cut -c1-200 | sed 's/^/  /'
  done
}
# report_into <log> <title>: round_report appended to the round's log, given
# 120 s: anything that touches the check volume (a glob of its lock files,
# lsof) can sleep in the same approval wait as the round, and the watch
# mustn't. One that doesn't finish is left, and says so.
report_into() {
  # Each line marked, so nothing that reads the round's log for what the
  # round said (the free model's limits, below) takes a pid in it for news.
  { round_report "$2" 2>&1 | sed -l 's/^/watch| /'; } >>"$1" </dev/null &
  local rp=$! i=0
  while kill -0 "$rp" 2>/dev/null; do
    if [ "$i" -ge 120 ]; then
      kill -KILL "$rp" 2>/dev/null
      echo "watch| --- (the report above stopped after 120 s: something it looked at, probably on the check volume, was held)" >>"$1"
      return 0
    fi
    sleep 1; i=$((i + 1))
  done
  wait "$rp" 2>/dev/null || true
}
# The prompt waiting, from tccd's log: the newest one tccd showed that it
# hasn't had an answer for, with the program asking and for what.
waiting_prompt() {
  local lines line id
  lines="$(limited 40 /usr/bin/log show --last 2d --style compact --predicate 'process == "tccd" AND (eventMessage CONTAINS "AUTHREQ_PROMPTING" OR eventMessage CONTAINS "AUTHREQ_RESULT")' 2>/dev/null)"
  printf '%s\n' "$lines" | grep AUTHREQ_PROMPTING | tail -r | while IFS= read -r line; do
    id="$(printf '%s\n' "$line" | sed -nE 's/.*msgID=([0-9.]+),.*/\1/p')"
    [ -n "$id" ] || continue
    printf '%s\n' "$lines" | grep -q "AUTHREQ_RESULT: msgID=$id," && continue
    printf '%s\n' "$line" | sed -nE 's/^([0-9-]+ [0-9:]+).*service=kTCCService([A-Za-z]+).*subject=Sub:\{([^}]*)\}.*/\2 for \3, asked \1/p'
    break
  done
}
held_since=0
# After a round is held, none starts for 15 minutes, though nothing seems to
# wait any more: the prompt can still be on the screen with the process that
# asked gone, and a round would only be held again.
held_round_until=0
# round_said <pattern>: whether the round's folder or log says it, leaving
# out the watch's own reports in the log.
# Counted, not grep -q, which under pipefail can end the first grep early.
round_said() { grep -rqsE "$1" "$dir" || [ "$(grep -v '^watch| ' "$dir.log" 2>/dev/null | grep -cE "$1")" -gt 0 ]; }
# note_held <why> [round log]: says the night is held, and why, in night.log
# and held.jsonl (summary.json's held list), with the prompt waiting.
note_held() {
  local prompt why
  prompt="$(waiting_prompt | LC_ALL=C tr -d '\000-\037"\\')"
  why="$(printf '%s' "$1" | LC_ALL=C tr -d '\000-\037"\\')"
  say "$1: a macOS privacy prompt is waiting on Tinker Desk's screen (${prompt:-none found in the tccd log}). Rounds wait until it's answered."
  printf '{"at":%d,"why":"%s","prompt":"%s","log":"%s"}\n' "$(now)" "$why" "$prompt" "${2:-}" >>"$out/held.jsonl"
  # So the morning job sees it even if the night never finishes a round.
  "$NODE" "$root/scripts/nightly-fuzz-summary.mjs" "$out" "$busy_waits" || say "summary failed"
}

# NIGHTLY_FUZZ_START=3 starts the rotation at the monkey, for a try.
n=${NIGHTLY_FUZZ_START:-0}; stress_n=0; agent_n=0; busy_waits=0; fast_fails=0; held_rounds=0
while [ "$(now)" -lt "$stop" ]; do
  if poddle_busy; then say "Poddle's tests are on: waiting"; sleep 300; continue; fi
  if volume_held; then
    if [ "$held_since" = 0 ]; then
      held_since=$(now)
      note_held "$held_why"
    fi
    sleep 300; continue
  fi
  if [ "$(now)" -lt "$held_round_until" ]; then sleep 300; continue; fi
  if [ "$held_since" != 0 ]; then say "the check folder is free again after $(( ($(now) - held_since) / 60 )) min"; held_since=0; fi
  left=$(( (stop - $(now)) / 60 ))
  [ "$left" -ge 4 ] || break
  # About 7 minutes of work, so with the build and setup a round is about 10.
  round_min=$(( left < 8 ? left - 1 : 7 ))
  # stress, agent, stress, monkey, ...
  case $(( n % 4 )) in
    0|2) kind=stress ;;
    1) kind=agent ;;
    3) kind=monkey ;;
  esac
  if [ "$kind" = agent ] && { [ "$(now)" -lt "$agent_backoff_until" ] || [ "$model_i" -ge "${#models[@]}" ]; }; then kind=monkey; fi
  dir="$out/$(printf '%03d' "$n")-$kind"
  case "$kind" in
    stress)
      cond="${conds[$(( stress_n % ${#conds[@]} ))]}"
      shard="$(( stress_n % 8 + 1 ))/8"
      what="$cond $shard"
      cmd=(node features/tools/stress.mjs --cond "$cond" --shard "$shard" --minutes "$round_min" --out "$dir") ;;
    agent)
      # Two areas, a fresh app each: one session tends to stop at its token cap in about 3 minutes.
      area="${areas[$(( agent_n % ${#areas[@]} ))]}"; area2="${areas[$(( (agent_n + 1) % ${#areas[@]} ))]}"
      what="$area; $area2 (${models[$model_i]})"
      cmd=(env "${oc_env[@]}" FUZZ_OUT="$dir" features/tools/fuzz-agent-desk.sh "opencode:${models[$model_i]}" "$round_min" "$area" "$area2") ;;
    monkey)
      what="mock-weight 40"
      cmd=(env FUZZ_OUT="$dir" features/tools/fuzz-monkey.sh "$(( $(now) % 100000 ))" "$round_min" --mock-weight 40) ;;
  esac
  say "round $n: $kind ${cmd[*]:0:12}"
  started=$(now)
  rc=0
  # NIGHTLY_FUZZ_QUEUE=1 waits in line instead, for a daytime try (the host's
  # busy all day, so a run that always gives way may never get a turn).
  try=--try; [ "${NIGHTLY_FUZZ_QUEUE:-}" != 1 ] || try=""
  # A round that hangs is stopped rather than left to take the night: on
  # 18 Nov round 0's remote.sh sat in one mkdir from 23:00 until it was
  # killed at 07:31, so the whole night was one empty round. A healthy round
  # is its minutes plus a build (25 at most so far), so 40 over is a hang.
  # set -m gives the round its own process group, so the stop reaches all of it.
  cap=$(( (round_min + 40) * 60 ))
  # Appended to, by the round and by the watch's reports alike: a round
  # writing at its own offset would write over a report put in after it.
  : >"$dir.log"
  set -m
  THREADBEAR_REMOTE_TRACE=1 bash "$root/desktop/scripts/remote.sh" local --desk $try -- "${cmd[@]}" >>"$dir.log" 2>&1 </dev/null &
  pid=$!
  set +m
  # Once a minute it looks at what the round is waiting for. One of its own
  # processes kept waiting two minutes for a macOS privacy approval stops it
  # as held (7 Dec: no one answers those at night, and the rest of the round
  # sleeps behind them), and the night waits as above. A round whose log has
  # said nothing for 10 minutes gets what it's doing and waiting for (its
  # processes, the host lock's holder, who has the build folders' locks)
  # written into its log, and again every 10 minutes it stays quiet, so a
  # wait never again takes a round with nothing to say why.
  next_look=$(( started + 60 )); quiet_since=$started; last_report=0; own_size=""; round_held=""
  while kill -0 "$pid" 2>/dev/null; do
    t=$(now)
    if [ $(( t - started )) -ge "$cap" ]; then
      say "round $n: $kind still going after $(( cap / 60 )) min: stopping it (hung)"
      # Where it sticks, in its log before it's stopped: each process of the
      # round with its state (U is stuck in the kernel, as 18 Nov's mkdir was)
      # and what it was running; remote.sh's timed lines above say the step.
      report_into "$dir.log" "hung, as it was stopped"
      kill -TERM -- "-$pid" 2>/dev/null; sleep 30; kill -KILL -- "-$pid" 2>/dev/null
      break
    fi
    if [ "$t" -ge "$next_look" ]; then
      next_look=$(( t + 60 ))
      mine="$(round_pids | paste -sd, -)"
      read_at="$(date +%H:%M:%S)"; waits="$(approval_waits 6)"
      # Its own, found by round_pids; or anything kept waiting 5 minutes for
      # the volume, which catches what round_pids can't see (dev-app.ts's app
      # supervisor leaves the tree once the app is up).
      round_held="$({ printf '%s\n' "$waits" | still_waiting 120 "" "$read_at" | awk -v pids=",$mine," 'index(pids, "," $1 ",")'
        printf '%s\n' "$waits" | still_waiting 300 SystemPolicyRemovableVolumes "$read_at"; } | sort -u | describe_waits | awk 'NR <= 3' | paste -sd ';' - | sed 's/;/; /g')"
      if [ -n "$round_held" ]; then
        say "round $n: $kind held: $round_held. Stopping it."
        report_into "$dir.log" "held by a macOS privacy approval, as it was stopped"
        kill -TERM -- "-$pid" 2>/dev/null; sleep 30; kill -KILL -- "-$pid" 2>/dev/null
        break
      fi
      # Its own reports aren't news from the round.
      size="$(stat -f %z "$dir.log" 2>/dev/null || echo 0)"
      [ "$size" = "$own_size" ] || quiet_since=$t
      own_size=$size
      if [ $(( t - quiet_since )) -ge 600 ] && [ $(( t - last_report )) -ge 600 ]; then
        last_report=$t
        report_into "$dir.log" "nothing new from the round for $(( (t - quiet_since) / 60 )) min"
        own_size="$(stat -f %z "$dir.log" 2>/dev/null || echo 0)"
      fi
    fi
    sleep 15
  done
  wait "$pid" || rc=$?
  pid=""
  if [ "$rc" = 75 ]; then
    # Someone else's turn: give it back and try again shortly.
    rm -f "$dir.log"; busy_waits=$((busy_waits + 1))
    sleep 180; continue
  fi
  if [ -n "$round_held" ]; then
    # Not a round (not in rounds.jsonl, so nothing it wrote is counted), but
    # it uses up its number, so the next one has a folder of its own and the
    # rotation moves on even if each try of one tool gets held. The night
    # waits (above) until macOS stops keeping anything waiting.
    held_log="$dir.held-$(date +%H%M%S).log"
    mv "$dir.log" "$held_log" 2>/dev/null || held_log="$dir.log"
    held_since=$(now)
    note_held "round $n ($kind) was held, $round_held" "$held_log"
    [ "$kind" != agent ] || stop_opencode
    n=$((n + 1)); held_rounds=$((held_rounds + 1)); held_round_until=$(( $(now) + 900 ))
    sleep 300; continue
  fi
  say "round $n: $kind ended $rc after $(( ($(now) - started) / 60 )) min"
  # A round that fails at once is a broken setup, not a finding: three in a
  # row end the night rather than spin until 6am (18 Nov's first launchd try
  # ran 28 empty rounds in a minute).
  if [ "$rc" != 0 ] && [ $(( $(now) - started )) -lt 60 ]; then
    fast_fails=$((fast_fails + 1))
    if [ "$fast_fails" -ge 3 ]; then say "three rounds failed at once: stopping (see $dir.log)"; break; fi
    sleep 60
  else
    fast_fails=0
  fi
  printf '{"n":%d,"kind":"%s","what":"%s","rc":%d,"started":%d,"ended":%d,"dir":"%s"}\n' "$n" "$kind" "$what" "$rc" "$started" "$(now)" "$dir" >>"$out/rounds.jsonl"
  case "$kind" in
    stress) stress_n=$((stress_n + 1)) ;;
    agent)
      agent_n=$((agent_n + 2))
      stop_opencode
      # The free tier saying no: an hour of the other two instead.
      if round_said 'ModelDeprecated|has been deprecated|[Mm]odel not found'; then
        say "${models[$model_i]} is gone: trying the next free model"; model_i=$((model_i + 1))
      elif round_said 'FreeUsageLimit|rate.?limit|429'; then agent_backoff_until=$(( $(now) + 3600 )); say "free model limited: an hour without it"; fi ;;
  esac
  n=$((n + 1))
  "$NODE" "$root/scripts/nightly-fuzz-summary.mjs" "$out" "$busy_waits" || say "summary failed"
done
"$NODE" "$root/scripts/nightly-fuzz-summary.mjs" "$out" "$busy_waits" --done || say "summary failed"
say "night over: $(( n - ${NIGHTLY_FUZZ_START:-0} - held_rounds )) rounds, $held_rounds held, $busy_waits waits for a busy host"
