#!/bin/bash
# Tinker Desk's evening mutation run (Mike asked on 8 Dec 2026): each evening,
# for two hours, runner/scripts/mutate.ts plants small bugs in the runner's
# modules, one at a time, and records the ones no test noticed. It carries on
# where the last evening stopped (a module is only redone when it or its tests
# change), so over a few weeks it goes round all of runner/src. Each run
# leaves nights/<date>/mutation.json: what ran, the score, and the survivors
# that are new.
#
#   scripts/nightly-mutation.sh --install     on Tinker Desk: its copy of main, and the LaunchAgent
#   scripts/nightly-mutation.sh --uninstall   takes both away again, and the results
#   scripts/nightly-mutation.sh run [--minutes N]   a run now (N minutes, or until 22:30)
#   scripts/nightly-mutation.sh --report      the latest night in a few lines
#   scripts/nightly-mutation.sh try DIR FILE... [mutate.ts options]
#       the modules named, from this copy, with results in DIR (a folder of
#       the caller's own, so the evenings' state.json isn't touched); run it
#       through `heavy`
#
# A survivor is a gap in the tests, not a bug. So nothing here goes into
# nightly-fuzz-summary.mjs's findings or the morning bug-hunt job, which
# turn findings into fix threads: these wait to be read with --report
# (docs/dev-tools.md, "Mutation testing", says how to read one).
#
# When: 20:30 to 22:30. The host is also the check host all day, the fuzz
# night's from 23:00 to 6:00 (scripts/nightly-fuzz.sh), the parity run's at
# 2:00 and 4:00 and Poddle's phone tests' at 3:00, so the evening is what's
# left, and half an hour is kept clear before the fuzz night starts. The run
# takes its turn through Tinker Desk's `heavy` queue and runs at low
# priority, so a landing's check still goes first. The two hours end at 22:30
# however late its turn came: a turn that comes with under three minutes left
# runs nothing.
#
# Not a round of nightly-fuzz.sh, and not through Desk Runner as that is:
# its rounds go through remote.sh's desk lane, which needs the screen and the
# build volume on the USB SSD, and both have hung it (a locked screen, and
# macOS's Removable Volumes prompts nobody answers at night). This needs
# neither: no window, no build. So launchd starts it directly, and everything
# is in ~/.cache/threadbear-check/mutation on the home disk, because a
# process launchd starts may not read or write the SSD at all ("Operation
# not permitted", with no prompt to answer: tried 8 Dec 2026). That is also
# why its copy of main is fetched over https, which needs no key: ssh reads
# ~/.ssh/config, whose first line includes a file on the SSD, and stopped
# there. NIGHTLY_MUTATION_REPO names another repo to fetch.
set -uo pipefail
base="${NIGHTLY_MUTATION_BASE:-$HOME/.cache/threadbear-check/mutation}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
self="$root/scripts/nightly-mutation.sh"
label=app.mikecann.threadbear-nightly-mutation
plist="$HOME/Library/LaunchAgents/$label.plist"
repo="${NIGHTLY_MUTATION_REPO:-https://github.com/mikecann/threadbear.git}"
# No sign-in is ever asked for: the repo is public, and a prompt at night
# would wait for ever.
no_prompt=(env GIT_TERMINAL_PROMPT=0 git -c credential.helper=)

case "${1:-}" in
  --install)
    mkdir -p "$base/nights" "$HOME/Library/LaunchAgents"
    # Only the newest commit: nothing here reads history.
    if [ ! -d "$base/src/.git" ]; then
      "${no_prompt[@]}" clone -q --depth 1 --branch main "$repo" "$base/src" || { echo "Couldn't clone $repo into $base/src." >&2; exit 1; }
    fi
    # Fetch main, then run the copy just fetched, as nightly-fuzz.sh does: the
    # fetch happens here, not in the script, as bash reads a script while it
    # runs it. A failed fetch (no network) runs last night's copy.
    cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string><string>-c</string>
    <string>cd "$base/src" &amp;&amp; { GIT_TERMINAL_PROMPT=0 git -c credential.helper= fetch -q --depth 1 origin main &amp;&amp; git reset -q --hard FETCH_HEAD; exec /bin/bash scripts/nightly-mutation.sh run; }</string>
  </array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>20</integer><key>Minute</key><integer>30</integer></dict>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string><key>NIGHTLY_MUTATION_BASE</key><string>$base</string></dict>
  <key>StandardOutPath</key><string>$base/launchd.log</string>
  <key>StandardErrorPath</key><string>$base/launchd.log</string>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
PLIST
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
    echo "Installed $label: each evening at 20:30 for two hours, in $base."
    exit 0 ;;
  --uninstall)
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    rm -rf "$base"
    echo "Removed $label and $base."
    exit 0 ;;
  --report | run | in-turn | try) ;;
  *) echo "usage: $0 --install | --uninstall | run [--minutes N] | --report | try DIR FILE..." >&2; exit 2 ;;
esac

. "$root/runner/scripts/find-node.sh"
NODE="$(threadbear_find_node)" || exit 1
export PATH="${NODE%/*}:/usr/bin:/bin:/usr/sbin:/sbin"

if [ "$1" = --report ]; then
  # The tool needs the runner's packages, which the night's own copy has.
  [ ! -d "$base/src/runner/node_modules" ] || root="$base/src"
  exec "$NODE" "$root/runner/scripts/mutate.ts" --report --results "$base"
fi

if [ "$1" = try ]; then
  results="${2:?try needs a folder for its results}"
  [ -n "${3:-}" ] || { echo "try needs the modules to mutate, as paths from runner/ (src/cron.ts)" >&2; exit 2; }
  shift 2
  cd "$root/runner" || exit 1
  exec nice -n 10 "$NODE" scripts/mutate.ts --source "$root" --results "$results" "$@"
fi

# in-turn <stop> <night folder>: what `heavy` runs once it's this job's turn.
# The minutes are worked out here, not before the wait: the turn may have
# come an hour late, and the run still ends when it was going to.
if [ "$1" = in-turn ]; then
  left=$(( ($2 - $(date +%s)) / 60 ))
  if [ "$left" -lt 3 ]; then echo "$(date '+%H:%M:%S') its turn came with $left minutes left: nothing run"; exit 0; fi
  cd "$root/runner" || exit 1
  exec nice -n 10 "$NODE" scripts/mutate.ts --source "$root" --results "$base" --night "$3" --minutes "$left"
fi

shift
minutes=""
[ "${1:-}" != --minutes ] || minutes="${2:?--minutes needs a number}"

# One run at a time.
if [ -z "${NIGHTLY_MUTATION_LOCKED:-}" ]; then
  mkdir -p "$base"
  NIGHTLY_MUTATION_LOCKED=1 exec /usr/bin/lockf -t 0 "$base/.running" /bin/bash "$self" run "$@"
fi

now() { date +%s; }
night="$(date +%F)"
out="$base/nights/$night"
[ -z "$minutes" ] || out="$base/nights/$night-try-$(date +%H%M)"
mkdir -p "$out"
exec >>"$out/night.log" 2>&1
say() { echo "$(date '+%H:%M:%S') $*"; }

if [ -n "$minutes" ]; then stop=$(( $(now) + minutes * 60 )); else stop="$(date -j -v22H -v30M -v0S +%s)"; fi
say "mutation run from $(git -C "$root" log -1 --format='%h %s' 2>/dev/null | cut -c1-80), until $(date -r "$stop" '+%H:%M')"

# Old nights go after two weeks. state.json, which holds every module's
# results, stays.
find "$base/nights" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} + 2>/dev/null

# Tinker Desk's queue for heavy work; a machine without it just runs.
heavy=()
[ ! -x "$HOME/.local/bin/heavy" ] || heavy=("$HOME/.local/bin/heavy")

# The packages the runner's tests load: its own, and the repo root's
# (test/helpers/convex-memory.ts loads convex/server from there). Installed
# again only when a lockfile changes: the mark is in node_modules itself, so
# it goes when they do.
for dir in . runner; do
  hash="$(shasum -a 256 "$root/$dir/package-lock.json" | cut -c1-16)"
  mark="$root/$dir/node_modules/.nightly-mutation-lock"
  [ "$(cat "$mark" 2>/dev/null)" != "$hash" ] || continue
  # A worktree's are a link to the main checkout's, which every thread
  # shares: never reinstalled from here.
  if [ -L "$root/$dir/node_modules" ]; then say "$dir/node_modules is a link to another checkout's: used as it is"; continue; fi
  say "npm ci in $dir (its lockfile is new here)"
  (cd "$root/$dir" && ${heavy[@]+"${heavy[@]}"} npm ci --no-audit --no-fund --loglevel=error) || { say "npm ci failed in $dir: nothing run"; exit 1; }
  echo "$hash" >"$mark"
done

${heavy[@]+"${heavy[@]}"} /bin/bash "$self" in-turn "$stop" "$out"
say "run over (exit $?)"
"$NODE" "$root/runner/scripts/mutate.ts" --report --results "$base" || say "no report"
