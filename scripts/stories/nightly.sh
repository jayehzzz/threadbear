#!/bin/bash
# Nightly incremental refresh for Threadbear's cross-platform UI stories cache (.stories/).
# Opt-in only: nothing in check.sh, CI, or setup calls it unless you schedule it.
#
# Only re-captures platforms whose watched UI folders changed since the last capture
# (desktop/, ios/, android-native/, web/, shared/), skips platforms with uncommitted
# local edits, and rebuilds .stories/gallery.html when done.
#
#   scripts/stories/nightly.sh          run a stale-only refresh now and wait
#   scripts/stories/nightly.sh --check  for a Threadbear schedule check: stays silent
#                                       when everything is fresh or while a run is in
#                                       flight; kicks off a background refresh when
#                                       any platform is stale; prints output once if
#                                       the last refresh failed.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${THREADBEAR_STORIES_OUT:-$ROOT/.stories}"
mkdir -p "$OUT"

. "$ROOT/runner/scripts/find-node.sh"
NODE="$(threadbear_find_node)" || {
  echo "Stories nightly refresh could not find Node 24+."
  exit 0
}

LOCKDIR="$OUT/.nightly.lock"
PIDFILE="$LOCKDIR/pid"
LOGFILE="$OUT/nightly.log"
FAILFILE="$OUT/.nightly-failed"
REPORTEDFILE="$OUT/.nightly-reported"
OKFILE="$OUT/.nightly-last-ok"

is_running() {
  [ -f "$PIDFILE" ] || return 1
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

acquire_lock() {
  if mkdir "$LOCKDIR" 2>/dev/null; then
    echo $$ > "$PIDFILE"
    return 0
  fi
  if is_running; then
    return 1
  fi
  # Stale lock from a crashed process.
  rm -rf "$LOCKDIR"
  mkdir "$LOCKDIR" 2>/dev/null || return 1
  echo $$ > "$PIDFILE"
  return 0
}

if [ "${1:-}" = "--check" ]; then
  if is_running; then
    exit 0
  fi

  if [ -f "$FAILFILE" ] && [ ! -f "$REPORTEDFILE" ]; then
    touch "$REPORTEDFILE"
    printf 'The nightly stories gallery refresh did not finish cleanly:\n%s\nLog: %s\n' \
      "$(tail -25 "$LOGFILE" 2>/dev/null || cat "$FAILFILE")" "$LOGFILE"
    exit 0
  fi

  status_json="$("$NODE" "$ROOT/scripts/stories/capture.mjs" --out "$OUT" --status --skip-dirty --json 2>&1)"
  status_rc=$?
  if [ "$status_rc" -ne 0 ]; then
    printf 'Stories freshness check failed (exit %d):\n%s\n' "$status_rc" "$status_json"
    exit 0
  fi

  stale_count="$(printf '%s' "$status_json" | "$NODE" -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(0, "utf8"));
    console.log(Array.isArray(data.stalePlatforms) ? data.stalePlatforms.length : 0);
  ')"

  if [ "${stale_count:-0}" -gt 0 ]; then
    rm -f "$FAILFILE" "$REPORTEDFILE"
    THREADBEAR_STORIES_OUT="$OUT" nohup "$0" > /dev/null 2>&1 < /dev/null &
  fi
  exit 0
fi

acquire_lock || exit 0
cleanup() {
  rm -rf "$LOCKDIR"
}
trap cleanup EXIT

rm -f "$FAILFILE" "$REPORTEDFILE"

head_sha="$(git -C "$ROOT" rev-parse --short=9 HEAD 2>/dev/null || echo unknown)"
printf '=== Nightly stories refresh %s (HEAD %s) ===\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$head_sha" > "$LOGFILE"

limit="${THREADBEAR_STORIES_NIGHTLY_LIMIT:-2700}"
"$NODE" "$ROOT/scripts/stories/capture.mjs" --out "$OUT" --stale-only --skip-dirty --bundle >> "$LOGFILE" 2>&1 &
run_pid=$!

(
  sleep "$limit" &
  sleeper=$!
  trap 'kill "$sleeper" 2>/dev/null; exit 0' TERM
  wait "$sleeper"
  if kill -0 "$run_pid" 2>/dev/null; then
    printf '\nTimed out after %d minutes (THREADBEAR_STORIES_NIGHTLY_LIMIT).\n' "$((limit / 60))" >> "$LOGFILE"
    kill "$run_pid" 2>/dev/null
  fi
) &
watchdog=$!

trap 'kill "$run_pid" "$watchdog" 2>/dev/null; cleanup; exit 143' TERM
trap 'kill "$run_pid" "$watchdog" 2>/dev/null; cleanup; exit 129' HUP
trap 'kill "$run_pid" "$watchdog" 2>/dev/null; cleanup; exit 130' INT

wait "$run_pid"
rc=$?
kill "$watchdog" 2>/dev/null
wait "$watchdog" 2>/dev/null
trap cleanup EXIT

if [ "$rc" -eq 0 ]; then
  date -u +%Y-%m-%dT%H:%M:%SZ > "$OKFILE"
  rm -f "$FAILFILE" "$REPORTEDFILE"
  exit 0
fi

printf 'exit %d at %s\n' "$rc" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$FAILFILE"
exit "$rc"
