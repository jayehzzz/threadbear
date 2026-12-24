#!/bin/bash
# Checks the runner and the app on the pinned Node 24: one line per step,
# what failed and the end of the log for each step that failed, and a
# nonzero exit if any did.
#
#   ./check.sh [--quick | --runner] [--all] [--fresh] [--e2e] [--local]
#
# With a check host set (THREADBEAR_CHECK_HOST, or "checkHost" in the
# runner's runner.json, an ssh host such as "tinker-desk"; or "checkHosts",
# a list of them, the first free one that can run it taking each run, which
# wins over checkHost so a copy older than the list still finds one), the checks run
# there instead (scripts/check-remote.sh), so test suites and the app's test
# windows stay off this one. If it can't be reached they run
# here. --e2e always runs here, as it needs this Mac's claude login.
#   --local       run here even with a check host set (narrow it down too:
#                 one test file, or one cargo test)
#
#   (no options)  runner typecheck, unit tests and deploy tests, then the
#                 desktop app's Rust tests and build (desktop/)
#   --quick       runner typecheck and unit tests, macOS runner deploy tests
#                 when deploy/launcher files changed, plus
#                 the desktop app's core and client tests when
#                 desktop/ changed, the unused exports check
#                 (scripts/unused-exports.mjs) when any code changed, the
#                 counts a change raised in eslint-suppressions.json
#                 (scripts/check-suppressions.mjs) when it changed,
#                 the public site's build (site/)
#                 when it or the guide changed, and the GPUI specs'
#                 pairing check (features/verify-pairing.mjs) when a
#                 spec, its steps or docs/gpui-port/features.md changed,
#                 and their steps' typecheck when features/ changed
#   --runner      only the runner's typecheck and unit tests, nothing else
#                 that --quick adds (Convex, web, mock runner, lint, unused
#                 exports, iPhone kit), on
#                 main too: the runner's self-update runs this (deploy.mjs),
#                 so a website test can't hold the runner back, and a Linux
#                 check host can take it
#   --all         don't skip the iPhone kit and deploy tests (below),
#                 nor anything that passed before (next)
#   --fresh       don't skip anything that passed before, and nothing more
#   --no-records  neither read nor write pass records
#
# A step, or one of the runner's unit test files, that passed in the last
# week with exactly the same inputs is skipped, and its ok line says when it
# passed (scripts/check-cache.mjs). The inputs are what the files it reads
# hold, so a pass counts in every worktree, after a rebase and after a
# release comes in; Node, the step's tool (cargo, swift, npm), the lockfiles
# and this file are in them too. A failed run records the test files that
# passed, so the next runs just what failed and what changed. The records
# are this machine's own: ~/Library/Caches/Threadbear/check-passes on a Mac,
# ~/.cache/threadbear/check-passes elsewhere, ~/.cache/threadbear-check/passes
# on a check host (THREADBEAR_CHECK_PASSES names another folder, or "off";
# runner.json's "checkPasses": false turns them off). None are read on
# GitHub or with --all, nor with --fresh (tb land --full,
# THREADBEAR_CHECK_FRESH=1), which runs every step it otherwise would and
# still records what passes.
#
# When up to 8 of the runner's unit test files fail, those run again on
# their own, one at a time, and a pass then counts: the step's line lists
# the tests that needed it (runner_unit_tests, below, says why).
#
# The deploy tests (a few minutes, macOS only) run in --quick too whenever
# something they cover changed from main: runner/scripts/*.{mjs,sh},
# launch.mjs, the launcher, the tests themselves, or the runner/src modules
# those scripts import (convex-admin, platform, rpc-auth, safe-git,
# secure-url, startup-env, system-tools, trusted-fs). They stay out of
# --runner so self-update checks can still run on a Linux host. The iPhone app's ThreadbearKit
# tests run with any of the options when ios/ or shared/cases changed
# (IOS_NEEDS, below), --quick included, so
# `tb land` runs them (MicTapTests guards a crash the phone hit twice). The
# iPhone app itself is built for the simulator the same way when something
# it compiles changed (IOS_APP_NEEDS, "iphone app build").
# (The Swift Mac app's build and tests went with app/ and dock/, 2 Dec 2026.)
#
# A Swift step that prints nothing for 10 minutes, or runs for an hour, is
# killed and fails, saying which test was running and where it was stuck.
#   --e2e         also the runner's end-to-end tests: the real claude CLI on
#                 claude-haiku-5-5 and the first Claude login that works (TB_E2E_ACCOUNT,
#                 else runner/src/test-login.ts's pick), then Codex on
#                 gpt-6-luna at low effort and a Codex install into a temp
#                 folder, all in temp folders (several minutes, a few cents;
#                 TB_E2E_SKIP_CODEX=1 leaves the Codex ones out)
#   --only STEPS  just these steps of the run the other options ask for,
#                 by the names it prints, ";" between them, and for the
#                 runner's unit tests optionally the files:
#                 "site build;runner unit tests=test/unit/a.test.ts test/unit/b.test.ts".
#                 A failed run ends with the --only that runs what failed
#                 again. tb land uses it to find which landing of a group
#                 broke the group's check (THREADBEAR_CHECK_ONLY is the same
#                 thing, for a check command it can't add options to).
#   --part linux|mac  just the steps a Linux host can run (LINUX_STEPS in
#                 scripts/check-remote.sh), or just the rest, which need a
#                 Mac. check-remote.sh splits a landing's check this way
#                 across a Linux and a Mac check host, run at the same time;
#                 the steps of the other part print nothing.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Node: THREADBEAR_NODE, else the node on PATH, else nvm's newest
# Node 24 or newer, else Homebrew's (runner/scripts/find-node.sh).
. "$ROOT/runner/scripts/find-node.sh"
NODE="$(threadbear_find_node)" || exit 1
# Version-manager shims (mise, asdf) are themselves executable, so find-node.sh
# keeps them. Running a shim under a test that remaps HOME makes mise treat the
# user's config as an untrusted project file and refuse it. Resolve the real
# Node binary once up front; under Git Bash convert a Windows drive path.
if real="$("$NODE" -p 'process.execPath' 2>/dev/null)" && [ -n "$real" ]; then
  if command -v cygpath >/dev/null 2>&1; then
    case "$real" in [A-Za-z]:[\\/]*) real="$(cygpath -u "$real")" ;; esac
  fi
  if [ -x "$real" ] && [ ! -d "$real" ]; then
    NODE="$real"
  fi
fi
source_git() {
  "$NODE" "$ROOT/runner/scripts/deploy-git.mjs" "$ROOT" "$@"
}
QUICK=0
RUNNER_ONLY=0
ALL=0
FRESH=0
NO_RECORDS=0
E2E=0
LOCAL=0
ONLY=""
PART=""
# tb land runs whatever command the repo's patch names as its check, so it
# asks for --only through the environment; from here on it's the option, which
# is what reaches a check host.
if [ -n "${THREADBEAR_CHECK_ONLY:-}" ]; then
  set -- "$@" --only "$THREADBEAR_CHECK_ONLY"
  unset THREADBEAR_CHECK_ONLY
fi
# And --all: tb land's run of what failed on main, where the steps that
# follow changes would otherwise skip with nothing changed and blame nobody
# (17 Nov: four hours of group checks halving instead).
if [ "${THREADBEAR_CHECK_ALL:-}" = 1 ]; then
  set -- "$@" --all
fi
unset THREADBEAR_CHECK_ALL
# And --fresh: tb land --full, the whole check again with no pass records.
if [ "${THREADBEAR_CHECK_FRESH:-}" = 1 ]; then
  set -- "$@" --fresh
fi
unset THREADBEAR_CHECK_FRESH
ARGS=("$@")

while [ $# -gt 0 ]; do
  case "$1" in
    --quick) QUICK=1 ;;
    --runner) QUICK=1; RUNNER_ONLY=1 ;;
    --app|--shots)
      echo "$1 was the Swift Mac app's, which was deleted on 2 Dec 2026 (the desktop app's checks run without it)." >&2
      exit 2 ;;
    --all) ALL=1 ;;
    --fresh) FRESH=1 ;;
    --no-records) NO_RECORDS=1 ;;
    --e2e) E2E=1 ;;
    --local) LOCAL=1 ;;
    --only)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "--only needs the steps to run" >&2; exit 2; }
      ONLY="$2"
      shift ;;
    --part)
      case "${2:-}" in linux|mac) PART="$2" ;; *) echo "--part takes linux or mac" >&2; exit 2 ;; esac
      shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

# THREADBEAR_CHECK_HOST_ONLY (below, where the host is picked): a run that's
# for a check host or nowhere. A check command that itself says --local or
# --e2e would run it here all the same (Codex's review, 17 Nov), in tb
# land's own checkout with no packages installed. On a host this isn't set:
# ssh doesn't carry it.
if [ -n "${THREADBEAR_CHECK_HOST_ONLY:-}" ] && { [ "$LOCAL" = 1 ] || [ "$E2E" = 1 ]; }; then
  echo "This check runs on this Mac (--local or --e2e), and this run was only for a check host."
  exit 4
fi
# plain <text> <regex>: whether all of it matches, a line break included
# (grep would take each line by itself), whatever the locale's letters are.
plain() {
  local LC_ALL=C
  [[ "$1" =~ $2 ]]
}
# --part: which steps a Linux host runs is check-remote.sh's list, which
# also decides which host a run can go to, so the two can't differ. A step
# the list doesn't name is a Mac's, so a new one runs on a Mac until it's
# added there.
LINUX_STEPS=""
if [ -n "$PART" ]; then
  LINUX_STEPS="$(sed -n "s/^LINUX_STEPS='\(.*\)'\$/\1/p" "$ROOT/scripts/check-remote.sh" 2>/dev/null | head -1)"
  [ -n "$LINUX_STEPS" ] || { echo "--part needs LINUX_STEPS from scripts/check-remote.sh, and it isn't there." >&2; exit 2; }
fi
# in_part <step>: whether the step is this run's to run or skip (always,
# without --part). The steps that install packages are in both: they only
# run when the packages are missing, and either part may need them.
in_part() {
  [ -n "$PART" ] || return 0
  [ "${1% packages}" = "$1" ] || return 0
  if plain "$1" "$LINUX_STEPS"; then [ "$PART" = linux ]; else [ "$PART" = mac ]; fi
}
# Step names and test file paths only: it's passed to a check host's shell
# and its file names to node.
ONLY_CHARS='^[A-Za-z0-9 ._/=;()-]*$'
if ! plain "$ONLY" "$ONLY_CHARS" || [ "${ONLY#-}" != "$ONLY" ]; then
  echo "--only takes step names with ; between them (and =files for the runner's unit tests), not: $ONLY" >&2
  exit 2
fi

# The check host: THREADBEAR_CHECK_HOST (set and empty means none), or
# runner.json's checkHost. Read before the THREADBEAR_* names go below.
# THREADBEAR_DATA_DIR is the Mac app's name for the same folder, which tb
# land reads too (config.ts): without it here, a landing that found its
# hosts there could be checked in a group on this Mac (Codex's review).
RUNNER_JSON="${THREADBEAR_HOME:-${THREADBEAR_DATA_DIR:-$HOME/Library/Application Support/Threadbear}}/runner.json"
# Pass records turned off here (THREADBEAR_CHECK_PASSES=off, runner.json's
# "checkPasses": false) are off on a check host too, which reads neither:
# --no-records goes with the run (Gemini's review, 22 Nov 2026).
if [ "$NO_RECORDS" = 0 ] && { [ "${THREADBEAR_CHECK_PASSES:-}" = off ] || { [ -x "$NODE" ] && [ -f "$RUNNER_JSON" ] && [ "$("$NODE" -e '
    try { console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).checkPasses === false) } catch {}' "$RUNNER_JSON")" = true ]; }; }; then
  NO_RECORDS=1
  ARGS+=(--no-records)
fi
if [ "$LOCAL" = 0 ] && [ "$E2E" = 0 ]; then
  configured_hosts() {
    [ -x "$NODE" ] && [ -f "$RUNNER_JSON" ] && "$NODE" -e '
      try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const h = Array.isArray(j.checkHosts) ? j.checkHosts : j.checkHost; const l = (Array.isArray(h) ? h : [h]).filter((x) => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(x)); if (l.length) console.log(l.join(",")) } catch {}' "$RUNNER_JSON"
  }
  # A grouped landing's check (tb land sets THREADBEAR_CHECK_GROUP, and
  # THREADBEAR_CHECK_PREFER from what each landing in it asked for) goes to
  # the configured hosts, those asked for tried first (scripts/check-remote.sh):
  # never just the holder's own THREADBEAR_CHECK_HOST, which could leave out
  # every Mac the group needs, or with an empty one run everyone's check on
  # this Mac (Codex's reviews). With nothing configured or asked for, it's the
  # holder's, as before.
  GROUP_HOSTS=""
  if [ -n "${THREADBEAR_CHECK_GROUP:-}${THREADBEAR_CHECK_PREFER:-}" ]; then
    GROUP_HOSTS="$(configured_hosts)"
    [ -n "$GROUP_HOSTS" ] || GROUP_HOSTS="${THREADBEAR_CHECK_PREFER:-}"
  fi
  if [ -n "$GROUP_HOSTS" ]; then
    CHECK_HOST="$GROUP_HOSTS"
  elif [ -n "${THREADBEAR_CHECK_HOST+set}" ]; then
    CHECK_HOST="$THREADBEAR_CHECK_HOST"
  else
    CHECK_HOST="$(configured_hosts)"
  fi
  # THREADBEAR_CHECK_HOST_ONLY: a run that's for a check host or nowhere. tb
  # land sets it for the runs that look for the landing that broke a group
  # (--only, above): those are in a checkout of its own with no packages
  # installed, and several in a row on the Mac someone's working on would be
  # worse than the halving it falls back to. 4, with no step having failed,
  # is nobody's fault.
  if [ -z "$CHECK_HOST" ] && [ -n "${THREADBEAR_CHECK_HOST_ONLY:-}" ]; then
    echo "No check host is set, and this run was only for one."
    exit 4
  fi
  if [ -n "$CHECK_HOST" ]; then
    THREADBEAR_NODE="$NODE" "$ROOT/scripts/check-remote.sh" "$CHECK_HOST" ${ARGS[@]+"${ARGS[@]}"}
    code=$?
    [ "$code" = 255 ] || exit "$code"
    if [ -n "${THREADBEAR_CHECK_HOST_ONLY:-}" ]; then
      echo "No check host could take it, and this run was only for one."
      exit 4
    fi
    if [ -n "${THREADBEAR_CHECK_OFFLINE_EXIT:-}" ]; then
      case "$THREADBEAR_CHECK_OFFLINE_EXIT" in
        [1-9]|[1-9][0-9]|1[01][0-9]|12[0-3])
          echo "No check host could be reached ($CHECK_HOST), and this landing check stays off this Mac." >&2
          exit "$THREADBEAR_CHECK_OFFLINE_EXIT" ;;
      esac
    elif [ "${THREADBEAR_CHECK_FIRST:-}" = 1 ] && [ -n "${THREADBEAR_CHECK_BUSY_EXIT:-}" ]; then
      # Older tb land processes set THREADBEAR_CHECK_FIRST + BUSY_EXIT without
      # OFFLINE_EXIT: keep their landing checks off this Mac too.
      case "$THREADBEAR_CHECK_BUSY_EXIT" in
        [1-9]|[1-9][0-9]|1[01][0-9]|12[0-3])
          echo "No check host could be reached ($CHECK_HOST), and this landing check stays off this Mac." >&2
          exit "$THREADBEAR_CHECK_BUSY_EXIT" ;;
      esac
    fi
    echo "So the checks run on this Mac instead, at low priority."
    # How low is runner.json's jobPriority (runner/src/background.ts), or
    # THREADBEAR_JOB_PRIORITY: background is taskpolicy -b (Mike's, for his
    # M5), low (the default) nice. taskpolicy is macOS's; a Linux runner's
    # self-update (deploy.mjs) gets here too, and there nice does the job
    # (Codex, 9 Nov). THREADBEAR_CHECK_FALLBACK tells it this is the Mac
    # someone's working on.
    export THREADBEAR_CHECK_FALLBACK=1
    PRIORITY="${THREADBEAR_JOB_PRIORITY:-}"
    case "$PRIORITY" in background|low|normal) ;; *)
      PRIORITY="$( [ -x "$NODE" ] && [ -f "$RUNNER_JSON" ] && "$NODE" -e '
        try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).jobPriority; if (["background", "low", "normal"].includes(p)) console.log(p) } catch {}' "$RUNNER_JSON")" ;;
    esac
    # nice adds to what it's run at, and tb land and the runner's update
    # already nice this at low, so a check that's at 10 or more stays as it
    # is rather than going to the bottom (Codex's review, 11 Nov).
    NICENESS="$(ps -o nice= -p $$ 2>/dev/null | tr -d ' ')"
    case "$PRIORITY" in
      normal) exec "$0" --local ${ARGS[@]+"${ARGS[@]}"} ;;
      background) if command -v taskpolicy >/dev/null 2>&1; then exec taskpolicy -b "$0" --local ${ARGS[@]+"${ARGS[@]}"}; fi ;;
    esac
    [ "${NICENESS:-0}" -ge 10 ] 2>/dev/null && exec "$0" --local ${ARGS[@]+"${ARGS[@]}"}
    exec nice -n 10 "$0" --local ${ARGS[@]+"${ARGS[@]}"}
  fi
elif [ "$E2E" = 1 ] && [ "$LOCAL" = 0 ]; then
  echo "--e2e runs on this Mac, which has the claude login it needs."
fi

# Running locally inside a macOS Seatbelt sandbox breaks steps that nest
# sandbox-exec (ThreadbearKit, hang_sample_sandbox), ditto --hfsCompression
# (package_preview) and ps (perf-lock-queue). Threadbear doesn't put a
# thread's shell in one (Mike, 17 Dec 2026), so it's Claude Code's own
# sandbox, turned on in the user's Claude settings, a Codex turn's, or
# another tool's. Fail fast instead of burning tens of minutes on
# sandbox-only failures; `--only` can still run narrow checks that work there.
if [ "$(uname -s)" = Darwin ] && [ -z "$ONLY" ] && [ -x /usr/bin/sandbox-exec ] && [ -x /usr/bin/true ]; then
  SANDBOX_ERR="$(/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>&1)"
  if [ $? -ne 0 ] && plain "$SANDBOX_ERR" 'sandbox_apply|Operation not permitted'; then
    echo "check.sh cannot run locally inside a macOS sandbox, which blocks nested sandbox-exec, ps and ditto. Threadbear doesn't sandbox a thread's shell, so this one is Claude Code's own (turned on under \"sandbox\" in your Claude settings), a Codex turn's, or another tool's." >&2
    echo "Click Land in Threadbear (from a thread below Full access, \`tb land\` asks on a card instead), turn Claude Code's sandbox off in its settings, send a new message after switching a Codex thread to Full access, or pass --only for targeted checks." >&2
    exit 1
  fi
fi

export PATH="$(dirname "$NODE"):$PATH"
export THREADBEAR_NODE="$NODE"
FALLBACK="${THREADBEAR_CHECK_FALLBACK:-}"
# For the pass records (below), before these go: the data dir a run was
# given, and the records folder it names, which no test may inherit.
HOME_GIVEN="${THREADBEAR_HOME:-}"
PASSES_GIVEN="${THREADBEAR_CHECK_PASSES:-}"
# Inside a Threadbear thread these name the live runner and the thread.
# Every test makes its own temp data dir; none may find the real one.
# THREADBEAR_CHECK_BUSY_EXIT is only for sending this run to a host: the
# check-remote tests run under it would otherwise exit with it (Codex, 9 Nov).
unset THREADBEAR_HOME THREADBEAR_DATA_DIR THREADBEAR_PORT THREADBEAR_URL THREADBEAR_LOG \
  THREADBEAR_THREAD_ID THREADBEAR_THREAD_KEY THREADBEAR_RUNNER_VERSION THREADBEAR_RUNNER_HOME THREADBEAR_CHECK_BUSY_EXIT THREADBEAR_CHECK_OFFLINE_EXIT THREADBEAR_CHECK_FALLBACK \
  THREADBEAR_CHECK_PREFER THREADBEAR_CHECK_GROUP THREADBEAR_CHECK_ONLY THREADBEAR_CHECK_HOST_ONLY THREADBEAR_CHECK_PASSES
# And their old names, which the runner and tb would otherwise take for these.
for v in $(compgen -e | grep '^THREADBARE_' || true); do unset "$v"; done
# Inside an Antigravity thread, strip its temp plugin-shim PATH entry (which
# script-trust rejects as a temp PATH folder) and loopback MITM proxy / temp
# proxy_cert_*.pem CA overrides so local test servers and tools behave cleanly.
if [ -n "${ANTIGRAVITY_AGENT:-}${ANTIGRAVITY_PLUGIN_SHIM_DIR:-}" ] || printf '%s' ":$PATH:" | grep -q '/agy-plugin-cli-'; then
  CLEAN_PATH=""
  OLD_IFS="$IFS"
  IFS=':'
  set -f
  for entry in $PATH; do
    base="${entry##*/}"
    if [ "$entry" = "${ANTIGRAVITY_PLUGIN_SHIM_DIR:-__none__}" ] || [ "${base#agy-plugin-cli-}" != "$base" ]; then
      continue
    fi
    CLEAN_PATH="${CLEAN_PATH:+$CLEAN_PATH:}$entry"
  done
  set +f
  IFS="$OLD_IFS"
  export PATH="$CLEAN_PATH"
  unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy
  for v in NODE_EXTRA_CA_CERTS SSL_CERT_FILE CURL_CA_BUNDLE GIT_SSL_CAINFO AWS_CA_BUNDLE PIP_CERT REQUESTS_CA_BUNDLE GRPC_DEFAULT_SSL_ROOTS_FILE_PATH npm_config_cafile; do
    val="$(printenv "$v" 2>/dev/null || true)"
    vbase="${val##*/}"
    if [ -n "$val" ] && [ "${vbase#proxy_cert_}" != "$vbase" ] && [ "${vbase%.pem}" != "$vbase" ]; then
      unset "$v"
    fi
  done
  for v in $(compgen -e | grep -E '^(ANTIGRAVITY_|AGY_)' || true); do unset "$v"; done
fi
# The jobs the tests' runners start get no lower than the check itself
# already is, and no test reads the real runner.json for it.
export THREADBEAR_JOB_PRIORITY=normal
# No runner a check starts may install or update a CLI.
export THREADBEAR_CLI_UPDATES=off
# Nor write to the real Convex project (the sync e2e points its own runner
# at a local deployment with THREADBEAR_SYNC_URL).
export THREADBEAR_SYNC=off

# What this checkout changes from main: committed since they parted, plus
# anything uncommitted or untracked. Empty on main itself.
if [ -n "${THREADBEAR_CHECK_CHANGED_FILE:-}" ]; then
  # On a check host: worked out on the Mac that sent the copy, which has
  # no .git (scripts/check-remote.sh).
  CHANGED="$(cat "$THREADBEAR_CHECK_CHANGED_FILE")"
else
CHANGED="$(t="$(mktemp)" && "$NODE" "$ROOT/runner/scripts/deploy-git.mjs" --check-lists "$ROOT" "$t" - 2>/dev/null; cat "$t" 2>/dev/null; rm -f "$t")"
fi

# needed <regex>: whether a step whose inputs match it should run.
needed() {
  [ "$ALL" = 1 ] || [ -z "$CHANGED" ] || printf '%s\n' "$CHANGED" | grep -qE "$1|^check\.sh$"
}

# links_out finds what a folder's links lead to outside it. grep to
# /dev/null rather than -q below: -q stops reading at the first match, and
# with pipefail the grep -v before it then fails on the closed pipe (Codex's
# review, 12 Nov: a few thousand changed files said "nothing changed").
ROOT_REAL="$(cd "$ROOT" && pwd -P)"
# links_out <folder> <into-regex>: the files and folders <folder>'s links
# lead to outside it, matching <into-regex>, as a regex of paths.
links_out() {
  local from="$1" into="$2" link to dir out=""
  while IFS= read -r link; do
    to="$(readlink "$link")"
    dir="$(cd "$(dirname "$link")" && cd "$(dirname "$to")" 2>/dev/null && pwd -P)" || continue
    case "$dir/" in "$ROOT_REAL/$from"/*|"$ROOT_REAL/$from/") continue ;; "$ROOT_REAL"/*) ;; *) continue ;; esac
    to="$dir/$(basename "$to")"
    to="${to#"$ROOT_REAL"/}"
    printf '%s\n' "$to" | grep -E "$into" >/dev/null || continue
    out="$out|^$(printf '%s' "$to" | sed 's/[][\\.*^$()+?{}|]/\\&/g')"
    [ -d "$ROOT_REAL/$to" ] && out="$out/"
  done < <(find "$ROOT_REAL/$from" -type l -not -path '*/.build/*' 2>/dev/null)
  printf '%s' "$out"
}
# What the iPhone kit's tests cover: ios/, the shared cases, and anything
# outside ios/ that ThreadbearKit builds through links (none since 21 Nov
# 2026, when the Swift files it linked from the Mac app moved into it). On
# 9 Nov a change to one of those, then in the Mac app, used a type the kit
# didn't have, the kit's tests didn't run as nothing under ios/ had
# changed, and the iPhone app stopped building on main.
IOS_NEEDS="^ios/|^shared/cases/$(links_out ios '.')"
# What the iPhone app's build compiles (ios/Threadbear.xcodeproj): its two
# targets' synchronized folders (Threadbear/, NotificationService/), their
# entitlements (Config/) and the three local packages, plus the same links.
IOS_APP_NEEDS="^ios/(Threadbear|Threadbear\.xcodeproj|NotificationService|Config|ThreadbearKit|SentryBinary|WhisperBinary)/$(links_out ios '.')"

skip() {
  in_part "$1" || return 0
  printf 'skip  %-20s (%s; --all runs it)\n' "$1" "$2"
}

# Swift's test modules (XCTest, Testing) come with Xcode, not the Command
# Line Tools: with only those, swift test can't build a test target, so its
# steps are skipped and say why.
# (An if, not a case: patch trust follows check.sh, and it reads no case.)
XCODE_DIR="${DEVELOPER_DIR:-}"
if [ -z "$XCODE_DIR" ]; then XCODE_DIR="$(xcode-select -p 2>/dev/null || true)"; fi
NO_XCODE=""
if [ -z "$XCODE_DIR" ] || [ "${XCODE_DIR%/CommandLineTools}" != "$XCODE_DIR" ]; then NO_XCODE=1; fi
swift_test_step() {
  in_part "$1" || return 0
  if [ -n "$NO_XCODE" ]; then
    printf 'skip  %-20s (needs Xcode; only the Command Line Tools are here)\n' "$1"
  else
    step "$@"
  fi
}

TMP_ROOT="${TMPDIR:-/tmp}"
LOGS="$(mktemp -d "${TMP_ROOT%/}/threadbear-check.XXXXXX")"
FAILED=""

# Pass records (scripts/check-cache.mjs; the comment at the top). Only for a
# real check's runs: a test's run of this script has a THREADBEAR_HOME or a
# HOME of its own (clean-env.ts) and names its own folder if it wants one,
# and a GitHub run must have run everything it says passed.
PASSES=""
PASSES_READ=1
[ "$ALL" = 0 ] || PASSES_READ=0
[ "$FRESH" = 0 ] || PASSES_READ=0
if [ -n "${GITHUB_ACTIONS:-}" ] || [ "$PASSES_GIVEN" = off ] || [ ! -f "$ROOT/scripts/check-cache.mjs" ]; then
  :
elif [ -n "$PASSES_GIVEN" ]; then
  PASSES="$PASSES_GIVEN"
elif [ -z "$HOME_GIVEN" ] || [ "$HOME_GIVEN" = "$HOME/Library/Application Support/Threadbear" ]; then
  # (A thread's tb land has THREADBEAR_HOME set to the real one.)
  if [ "$(uname -s)" = Darwin ]; then
    PASSES="$HOME/Library/Caches/Threadbear/check-passes"
  else
    PASSES="${XDG_CACHE_HOME:-$HOME/.cache}/threadbear/check-passes"
  fi
fi
[ "$NO_RECORDS" = 0 ] || PASSES=""
if [ -n "$PASSES" ]; then
  # What every file of this checkout holds, once: each key is made from it.
  if mkdir -p "$PASSES/steps" "$PASSES/tests" && "$NODE" "$ROOT/scripts/check-cache.mjs" tree "$ROOT" "$LOGS/tree" 2>/dev/null; then
    # When and on which branch, for the line a skip prints. A check host's
    # copy is always on main, so there it's when alone.
    PASSES_BY="$(date '+%d %b %H:%M')"
    if [ -z "${THREADBEAR_CHECK_CHANGED_FILE:-}" ]; then
      PASSES_BY="$PASSES_BY on $(source_git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "a copy")"
    fi
    # Past a week a record no longer counts (check-cache.mjs, RECORD_DAYS).
    find "$PASSES/steps" "$PASSES/tests" -type f -mtime +7 -delete 2>/dev/null
  else
    PASSES=""
  fi
fi
# step_key <name> <command...>: the step's key, or nothing (never skipped).
# STEP_TREE names another tree to make it from (still_same).
step_key() {
  [ -n "$PASSES" ] || return 0
  "$NODE" "$ROOT/scripts/check-cache.mjs" step "${STEP_TREE:-$LOGS/tree}" "$ROOT" "$@" 2>/dev/null
}
# now_tree: what the checkout holds now, in $LOGS/tree.now. A pass is only
# recorded under the key it ran with when the files are still what that key
# was made from: a test or step that rewrote one of its inputs
# (UPDATE_CONTEXT_BUDGET=1) passed on the new files, not the old (Codex's
# review, 22 Nov 2026).
now_tree() {
  "$NODE" "$ROOT/scripts/check-cache.mjs" tree "$ROOT" "$LOGS/tree.now" 2>/dev/null
}
# passed_before <name> <key>: says so and succeeds when the key passed in
# the last week.
passed_before() {
  local rec="$PASSES/steps/$2"
  [ -n "$2" ] && [ "$PASSES_READ" = 1 ] && [ -f "$rec" ] && [ -n "$(find "$rec" -mtime -7 2>/dev/null)" ] || return 1
  # ok, not skip: it passed, and the runner's updater counts a landing's
  # passing steps (update.ts, passedLandCheck).
  printf 'ok    %-20s %4ss  (skipped: passed with the same inputs %s)\n' "$1" 0 "$(head -n 1 "$rec")"
}
# record_pass steps|tests <key>
record_pass() {
  [ -n "$PASSES" ] && [ -n "$2" ] || return 0
  printf '%s\n' "$PASSES_BY" >"$PASSES/$1/$2.$$" && mv "$PASSES/$1/$2.$$" "$PASSES/$1/$2"
}

# only_entry <step>: --only's entry for it ("name" or "name=files"), failing
# when --only was given and doesn't name it. (Loops, not a case: step names
# have spaces and brackets in them.)
only_entry() {
  [ -n "$ONLY" ] || return 0
  local rest="$ONLY;" e
  while [ -n "$rest" ]; do
    e="${rest%%;*}"
    rest="${rest#*;}"
    if [ "${e%%=*}" = "$1" ]; then
      printf '%s' "$e"
      return 0
    fi
  done
  return 1
}
# ran_asked <step>: notes a step --only named as run, for the line a run
# with --only ends with. tb land runs what failed on main too before it
# blames a landing, and exit 0 alone wouldn't tell main passing a step from
# main skipping it (the iPhone kit's tests never run on main with nothing changed).
ONLY_RAN=""
ran_asked() {
  if [ -n "$ONLY" ] && only_entry "$1" >/dev/null; then ONLY_RAN="$ONLY_RAN${ONLY_RAN:+;}$1"; fi
}
# left_out <step>: says so and succeeds when --only leaves the step out. The
# steps that install packages always run: they aren't checks, and the ones
# asked for need them.
left_out() {
  [ "${1% packages}" = "$1" ] || return 1
  # The other part's step: its own run says how it went.
  in_part "$1" || return 0
  only_entry "$1" >/dev/null && return 1
  printf 'skip  %-20s (--only left it out)\n' "$1"
}

# step <name> <dir> <command...>: runs it with its output in a log file.
step() {
  local name="$1" dir="$2"
  if left_out "$name"; then return; fi
  ran_asked "$name"
  shift 2
  local key
  key="$(step_key "$name" "$@")"
  if passed_before "$name" "$key"; then return; fi
  local log="$LOGS/$(printf '%s' "$name" | tr -c 'a-zA-Z0-9' '-').log"
  local start=$SECONDS
  if (cd "$dir" && "$@") >"$log" 2>&1; then
    printf 'ok    %-20s %4ss\n' "$name" "$((SECONDS - start))"
    if [ -n "$key" ] && now_tree && [ "$(STEP_TREE="$LOGS/tree.now" step_key "$name" "$@")" = "$key" ]; then
      record_pass steps "$key"
    fi
  else
    printf 'FAIL  %-20s %4ss  %s\n' "$name" "$((SECONDS - start))" "$log"
    FAILED="$FAILED$name|$log
"
  fi
}

# The Swift steps run through this, as one frozen test holds the check host
# and so every thread's landing (scripts/limit-step.mjs says how it tells). Each test prints when
# it starts, so 10 minutes of nothing is plenty even on a loaded machine, and a
# build from cold takes 5 to 10 minutes in all but keeps printing.
# NSUnbufferedIO is what makes xctest print as it goes when it isn't on a
# terminal: without it a frozen run's log doesn't say which test.
export NSUnbufferedIO=YES
LIMITED=("$NODE" "$ROOT/scripts/limit-step.mjs"
  --silence "${THREADBEAR_CHECK_SILENCE_SECS:-600}" --total "${THREADBEAR_CHECK_TOTAL_SECS:-3600}" --)

# The runner's unit tests, as `npm test` runs them (runner/package.json),
# plus a reporter that writes the files with a failure. Plenty of them
# start real processes with real timeouts, and on a loaded machine those
# fail with nothing wrong: six did at once, taking 13 to 145 s, while other
# threads built the app on the M5 (6 Nov). So when a few files failed, just
# those run again, one file at a time; passing then counts, but the step
# says which tests needed it, so one that keeps turning up gets fixed. A
# test that fails on its own as well still fails the step.
RERUN_MAX_FILES=8
UNIT_FAILED_FILES=""
# On GitHub the job's log is all there is to watch, and with the tests'
# output in a file this step printed nothing until it ended: the Mac jobs
# were stopped at their 30 minutes 18 runs in a row (22 to 23 Nov 2026)
# and no log said which file they were on. So there the process that runs
# the files says each minute which are still going, and the slowest at the
# end (test/helpers/progress-reporter.mjs), on its stderr, which unit_tests
# sends to this script's output rather than to the log (the test files' own
# stderr is piped to that process, so it still goes to the log). Only where
# the reporter is: a test's stand-in checkout has none, and a reporter node
# can't load fails the run.
UNIT_PROGRESS=()
if [ -n "${GITHUB_ACTIONS:-}" ] && [ -f "$ROOT/runner/test/helpers/progress-reporter.mjs" ]; then
  UNIT_PROGRESS=(--test-reporter=./test/helpers/progress-reporter.mjs --test-reporter-destination=stderr)
fi
# unit_tests <log> <command...>: runs it in runner/ with its output in <log>,
# and its stderr too unless that's the progress above (through fd 3).
unit_tests() {
  local out="$1" code
  shift
  : >"$out"
  if [ "${#UNIT_PROGRESS[@]}" -gt 0 ]; then exec 3>&1; else exec 3>>"$out"; fi
  (cd "$ROOT/runner" && "$@") >>"$out" 2>&3 3>&-
  code=$?
  exec 3>&-
  return "$code"
}
runner_unit_tests() {
  local name="runner unit tests" dir="$ROOT/runner"
  local log="$LOGS/runner-unit-tests.log" list="$LOGS/runner-unit-tests.failed"
  local start=$SECONDS
  if left_out "$name"; then return; fi
  # (Run, for --only's last line, also when none of its files are here:
  # files this checkout doesn't have are files it can't fail.)
  ran_asked "$name"
  # All of them, or the files --only names for this step. One this checkout
  # doesn't have can't fail here: tb land runs a group's failed files on each
  # of its landings alone, and another landing's new test isn't in this one.
  local targets=("test/unit/**/*.test.ts") asked f
  asked="$(only_entry "$name")"
  if [ "$asked" != "${asked#*=}" ]; then
    targets=()
    set -f
    for f in ${asked#*=}; do
      if [ "${f#test/unit/}" != "$f" ] && [ "${f%.test.ts}" != "$f" ] && [ "${f#*..}" = "$f" ] && [ -f "$dir/$f" ]; then
        targets+=("$f")
      fi
    done
    set +f
    if [ "${#targets[@]}" = 0 ]; then
      printf 'skip  %-20s (none of the files --only names are in this checkout)\n' "$name"
      return
    fi
  fi
  # Test files that passed before with what they read now (their imports
  # and the files they and the scripts they run name, scripts/check-cache.mjs)
  # are left out, and the ones that run are recorded as they pass.
  local keys="$LOGS/runner-unit-tests.keys" passed="$LOGS/runner-unit-tests.passed" note="" record=()
  if [ -n "$PASSES" ]; then
    local listed=() ran=() verdict key skipped=0
    if [ "${targets[0]}" = "test/unit/**/*.test.ts" ]; then
      while IFS= read -r f; do listed+=("$f"); done < <(cd "$dir" && find test/unit -name '*.test.ts' -type f | LC_ALL=C sort)
    else
      listed=("${targets[@]}")
    fi
    # One line for each file, or none of it counts (and everything runs).
    if (cd "$dir" && "$NODE" "$ROOT/scripts/check-cache.mjs" tests "$LOGS/tree" "$ROOT" "$PASSES" "${listed[@]}") >"$keys.all" 2>/dev/null \
      && [ "$(grep -c . "$keys.all")" = "${#listed[@]}" ]; then
      : >"$keys"
      while IFS=' ' read -r verdict f key _; do
        if [ "$verdict" = skip ] && [ "$PASSES_READ" = 1 ]; then
          skipped=$((skipped + 1))
        else
          ran+=("$f")
          printf '%s %s\n' "$f" "$key" >>"$keys"
        fi
      done <"$keys.all"
      if [ "${#ran[@]}" = 0 ]; then
        printf 'ok    %-20s %4ss  (skipped: all %s test files passed with what they read now; --fresh runs them)\n' "$name" "$((SECONDS - start))" "$skipped"
        return
      fi
      targets=("${ran[@]}")
      # Older Node 24 reports the helper as the file that passed.
      case "$("$NODE" --version)" in
        v24.[0-9].*|v24.1[0-9].*|v24.2[01].*)
          echo "Use Node 24.22 or later to cache passes for tests declared in helpers. Those files may run again." >&2 ;;
      esac
      record=(--test-reporter=./test/helpers/passed-files-reporter.mjs --test-reporter-destination="$passed")
      if [ "$skipped" -gt 0 ]; then
        note="  (skipped $skipped test files that passed with what they read now)"
        # Which ran, when that's few enough to read.
        [ "${#ran[@]}" -gt 20 ] || note="$note
        ran: ${ran[*]}"
      fi
    else
      rm -f "$keys"
    fi
  fi
  # As node --test runs them, through test/helpers/run-test-files.mjs, which
  # starts the longest first by the times it keeps beside the pass records:
  # node starts them in order of name, and the run waited on long files late
  # in the alphabet (24 Nov 2026). package.json's test script is the same
  # (update.test.ts holds them together). A test's stand-in checkout without
  # it runs node --test, as before.
  local run=(node ./test/helpers/run-test-files.mjs --import=./test/helpers/clean-env.ts --test-timeout=300000 --test-force-exit --test-reporter=spec)
  local times=()
  if [ ! -f "$dir/test/helpers/run-test-files.mjs" ]; then
    run=(node --import=./test/helpers/clean-env.ts --test --test-timeout=300000 --test-force-exit --test-reporter=spec)
  elif [ -n "$PASSES" ]; then
    times=(--times="$PASSES/test-times")
  fi
  # tb land's check (--quick) stops at the first file that fails rather
  # than finishing the rest: a 2 s failure was reported after 52 minutes
  # (1 Dec 2026; Ville Lahdenvuo-Malta's idea). That file runs again alone:
  # failing again, the step fails there, with the files after it not run;
  # passing (a test that fails only under load), the files that hadn't
  # passed yet run on, the same way. After three of those the rest run to
  # the end, and anything that fails then goes as below. The tests that
  # failed the first time are kept, for the line saying they needed it.
  local fast=() stop="$LOGS/runner-unit-tests.stopped.json" flaky="$LOGS/runner-unit-tests.flaky" round=0
  : >"$flaky"
  if [ "$QUICK" = 1 ] && [ "${run[1]}" = ./test/helpers/run-test-files.mjs ]; then
    fast=(--fail-fast="$stop")
  fi
  while :; do
    # And the list of files that failed: a run that dies before its reporter
    # starts would leave the last round's, and those passed alone (Gemini's
    # review, 21 Dec 2026).
    rm -f "$stop" "$list"
    if unit_tests "$log" "${run[@]}" --test-reporter-destination=stdout \
        --test-reporter=./test/helpers/failed-files-reporter.mjs --test-reporter-destination="$list" \
        ${record[@]+"${record[@]}"} ${UNIT_PROGRESS[@]+"${UNIT_PROGRESS[@]}"} ${times[@]+"${times[@]}"} ${fast[@]+"${fast[@]}"} "${targets[@]}"; then
      record_test_passes "$passed"
      if [ "$round" = 0 ]; then
        printf 'ok    %-20s %4ss%s\n' "$name" "$((SECONDS - start))" "$note"
      else
        unit_flaky_line "$name" "$start" "$flaky"
      fi
      return
    fi
    # Each file that passed counts, though the step failed: the next check
    # runs just the ones that failed (and whatever changed since).
    record_test_passes "$passed"
    [ "${#fast[@]}" -gt 0 ] || break
    local stopped_files=() unfinished=() kind
    while IFS=' ' read -r kind f; do
      case "$kind" in
        failed) stopped_files+=("$f") ;;
        unfinished) unfinished+=("$f") ;;
        test) printf '        ✖ %s\n' "$f" >>"$flaky" ;;
      esac
    done < <("$NODE" -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      for (const k of ["failed", "unfinished"]) for (const f of s[k]) if (/^[^\n]+$/.test(f)) console.log(k, f);
      for (const t of s.tests) console.log("test", String(t).replace(/\s+/g, " "));' "$stop" 2>/dev/null)
    # With no report of where it stopped, which files never ran isn't known,
    # and running just the failed ones again could pass with those left
    # out (Codex's review): the step fails.
    if [ "${#stopped_files[@]}" = 0 ]; then
      unit_whole_again "$name" "$start" "$log" "failed, and said nothing of where it stopped"
      return
    fi
    round=$((round + 1))
    local round_log="$LOGS/runner-unit-tests.round-$round.log" alone_log="$LOGS/runner-unit-tests-alone-$round.log" alone=()
    mv "$log" "$round_log"
    [ "${#record[@]}" = 0 ] || alone=(--test-reporter=./test/helpers/passed-files-reporter.mjs --test-reporter-destination="$passed.alone")
    # (With the times, so one that passes here no longer goes first.)
    if ! unit_tests "$alone_log" "${run[@]}" --test-reporter-destination=stdout --test-concurrency=1 \
        ${alone[@]+"${alone[@]}"} ${UNIT_PROGRESS[@]+"${UNIT_PROGRESS[@]}"} ${times[@]+"${times[@]}"} "${stopped_files[@]}"; then
      UNIT_FAILED_FILES="${stopped_files[*]}"
      if ! plain "$UNIT_FAILED_FILES" '^test/unit/[A-Za-z0-9._/-]+( test/unit/[A-Za-z0-9._/-]+)*$'; then UNIT_FAILED_FILES=""; fi
      printf 'FAIL  %-20s %4ss  %s (stopped at the first file that failed, which failed again alone; %s files not run; the run: %s)\n' \
        "$name" "$((SECONDS - start))" "$alone_log" "${#unfinished[@]}" "$round_log"
      FAILED="$FAILED$name|$alone_log
"
      return
    fi
    record_test_passes "$passed.alone"
    if [ "${#unfinished[@]}" = 0 ]; then
      unit_flaky_line "$name" "$start" "$flaky"
      return
    fi
    targets=("${unfinished[@]}")
    [ "$round" -lt 3 ] || fast=()
  done
  local files=()
  [ -f "$list" ] && while IFS= read -r f; do [ -n "$f" ] && files+=("$f"); done <"$list"
  # For the --only line a failed run ends with: the files, when they're few
  # enough to have been run again and are plain test paths.
  if [ "${#files[@]}" -ge 1 ] && [ "${#files[@]}" -le "$RERUN_MAX_FILES" ]; then
    # The reporter gives whole paths; --only takes them from runner/, as
    # another checkout (and a check host's copy) is somewhere else.
    local real rel=()
    real="$(cd "$dir" && pwd -P)"
    for f in "${files[@]}"; do
      f="${f#"$dir"/}"
      rel+=("${f#"$real"/}")
    done
    UNIT_FAILED_FILES="${rel[*]}"
    if ! plain "$UNIT_FAILED_FILES" '^test/unit/[A-Za-z0-9._/-]+( test/unit/[A-Za-z0-9._/-]+)*$'; then UNIT_FAILED_FILES=""; fi
  fi
  if [ "${#files[@]}" -ge 1 ] && [ "${#files[@]}" -le "$RERUN_MAX_FILES" ]; then
    local relog="$LOGS/runner-unit-tests-again.log"
    # (With the pass reporter too: the files that passed on their own, no
    # test of theirs skipped, are the ones recorded. Codex's review.)
    local again=()
    [ "${#record[@]}" = 0 ] || again=(--test-reporter=./test/helpers/passed-files-reporter.mjs --test-reporter-destination="$passed.again")
    if unit_tests "$relog" "${run[@]}" --test-reporter-destination=stdout --test-concurrency=1 \
        ${again[@]+"${again[@]}"} ${UNIT_PROGRESS[@]+"${UNIT_PROGRESS[@]}"} ${times[@]+"${times[@]}"} "${files[@]}"; then
      record_test_passes "$passed.again"
      # The tests that failed the first time: the spec reporter's ✖ lines,
      # once each (its summary at the end repeats them).
      sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g' "$log" | grep -E '^[[:space:]]*✖ ' | grep -v '✖ failing tests:' | sed -E 's/^[[:space:]]*/        /' >>"$flaky"
      unit_flaky_line "$name" "$start" "$flaky"
      return
    fi
    printf 'FAIL  %-20s %4ss  %s (failed again on its own; the whole run: %s)\n' "$name" "$((SECONDS - start))" "$relog" "$log"
    FAILED="$FAILED$name|$relog
"
    return
  fi
  if [ "${#files[@]}" = 0 ]; then
    unit_whole_again "$name" "$start" "$log" "failed without naming a test file"
    return
  fi
  printf 'FAIL  %-20s %4ss  %s (%s files failed, more than the %s run again alone)\n' "$name" "$((SECONDS - start))" "$log" "${#files[@]}" "$RERUN_MAX_FILES"
  FAILED="$FAILED$name|$log
"
}

# unit_whole_again <name> <start> <first run's log> <how it failed>: a run
# of the runner's unit tests that failed without naming a test file (node
# died, or a reporter was lost) isn't a test failing, and there's no file to
# run again alone, so the files it was running go once more, as the
# runner's self-update does (deploy-steps.mjs, unitTests). Failing again, the
# step fails, naming its files for --only when they're few, as a first run
# would. It reads runner_unit_tests' run, record, times, targets, list,
# passed and flaky.
unit_whole_again() {
  local relog="$LOGS/runner-unit-tests-whole-again.log" whole=() f files=()
  [ "${#record[@]}" = 0 ] || whole=(--test-reporter=./test/helpers/passed-files-reporter.mjs --test-reporter-destination="$passed.whole")
  rm -f "$list"
  if unit_tests "$relog" "${run[@]}" --test-reporter-destination=stdout \
      --test-reporter=./test/helpers/failed-files-reporter.mjs --test-reporter-destination="$list" \
      ${whole[@]+"${whole[@]}"} ${UNIT_PROGRESS[@]+"${UNIT_PROGRESS[@]}"} ${times[@]+"${times[@]}"} "${targets[@]}"; then
    record_test_passes "$passed.whole"
    printf 'ok    %-20s %4ss  (passed on a second run: the first %s, %s)\n' "$1" "$((SECONDS - $2))" "$4" "$3"
    # Any tests that needed a second go in earlier rounds, as unit_flaky_line.
    [ ! -s "$flaky" ] || sort -u "$flaky" | head -n 12
    return
  fi
  record_test_passes "$passed.whole"
  [ -f "$list" ] && while IFS= read -r f; do [ -n "$f" ] && files+=("${f#"$(cd "$ROOT/runner" && pwd -P)"/}"); done <"$list"
  if [ "${#files[@]}" -ge 1 ] && [ "${#files[@]}" -le "$RERUN_MAX_FILES" ]; then
    files=("${files[@]#"$ROOT/runner"/}")
    UNIT_FAILED_FILES="${files[*]}"
    if ! plain "$UNIT_FAILED_FILES" '^test/unit/[A-Za-z0-9._/-]+( test/unit/[A-Za-z0-9._/-]+)*$'; then UNIT_FAILED_FILES=""; fi
  fi
  printf 'FAIL  %-20s %4ss  %s (%s, and failed again on a second run; the first: %s)\n' "$1" "$((SECONDS - $2))" "$relog" "$4" "$3"
  FAILED="$FAILED$1|$relog
"
}

# unit_flaky_line <name> <start> <file>: the ok line for unit tests that
# passed only when the files that failed ran again by themselves, with the
# tests that failed (the file's ✖ lines) once each. tb land reads it, by
# "passed on a second run", as a flaky step (worktrees.ts, parseCheckTimes).
unit_flaky_line() {
  printf 'ok    %-20s %4ss  (passed on a second run of the files that failed:)\n' "$1" "$((SECONDS - $2))"
  sort -u "$3" | head -n 12
}

# record_test_passes <file>: records the test files it lists (whole paths, as
# the reporters write them) as passed, with the keys worked out above.
# Each only when its key made from the files as they are now is the same
# (now_tree, above).
record_test_passes() {
  local keys="$LOGS/runner-unit-tests.keys" dir="$ROOT/runner" f rel real key files=()
  [ -n "$PASSES" ] && [ -s "$1" ] && [ -f "$keys" ] || return 0
  real="$(cd "$dir" && pwd -P)"
  while IFS= read -r f; do
    rel="${f#"$dir"/}"
    files+=("${rel#"$real"/}")
  done <"$1"
  now_tree && (cd "$dir" && "$NODE" "$ROOT/scripts/check-cache.mjs" tests "$LOGS/tree.now" "$ROOT" "$LOGS/no-records" "${files[@]}") >"$keys.now" 2>/dev/null || return 0
  for rel in "${files[@]}"; do
    key="$(awk -v f="$rel" '$1 == f { print $2; exit }' "$keys")"
    [ -n "$key" ] && [ "$(awk -v f="$rel" '$2 == f { print $3; exit }' "$keys.now")" = "$key" ] && record_pass tests "$key"
  done
}

# A worktree's node_modules may be a link to the main checkout's
# (worktree-setup.sh). Once this branch's lock differs from the one there
# (a release bring-in, a package bump), the link runs lint and tests against
# the old packages: two forks' bring-ins failed lint on an old mikecann-lint
# (4 Dec). The link goes (not the files it points at), so the steps below
# install this branch's own.
for dir in . runner mock-runner features; do
  link="$ROOT/$dir/node_modules"
  [ -L "$link" ] || continue
  target="$(readlink "$link")"
  case "$target" in /*) ;; *) target="$ROOT/$dir/$target" ;; esac
  if ! cmp -s "$ROOT/$dir/package-lock.json" "$(dirname "$target")/package-lock.json"; then
    echo "$dir: package-lock.json differs from the linked checkout's, so its own npm ci"
    rm "$link"
  fi
done
# npm writes the hidden lock at the end. An interrupted install can leave
# the directory behind without any binaries. Never run ci through a link.
packages_ready() {
  [ -f "$1/node_modules/.package-lock.json" ] && return 0
  if [ -L "$1/node_modules" ]; then rm "$1/node_modules"; fi
  return 1
}
if ! packages_ready "$ROOT/runner"; then
  step "runner packages" "$ROOT/runner" npm ci --no-audit --no-fund
fi
# Runner tests import Convex code, so even the runner typecheck needs
# the root packages on a fresh checkout.
if ! packages_ready "$ROOT"; then
  step "convex packages" "$ROOT" npm ci --no-audit --no-fund
fi
step "runner typecheck" "$ROOT/runner" npm run typecheck
if [ "$RUNNER_ONLY" = 0 ]; then
  # The mock runner isn't typechecked or run here: at least it has to
  # parse. A quote slip in a tool went unnoticed until it was next run (2 Nov).
  step "mock runner parse" "$ROOT" bash -c 'for f in mock-runner/*.mjs; do node --check "$f" || exit 1; done'
  # The Convex functions (convex/), against the generated types in git.
  step "convex typecheck" "$ROOT" npm run convex:typecheck
  step "web typecheck" "$ROOT" npm run web:typecheck
  step "web tests" "$ROOT" npm run web:test
  # The mock runner is one big switch on the method: a second case of a name
  # never runs, and a new `mock.thread` lookup shadowed the one that makes
  # threads, failing a dozen specs on CI only (3 Dec). eslint.config.mjs
  # ignores mock-runner/, so this rule alone, without the config.
  step "mock runner cases" "$ROOT" npm run lint:mock-runner
  # ESLint with mikecann-lint's rules (eslint.config.mjs; old problems are
  # recorded in eslint-suppressions.json). The whole thing takes about 40 s
  # and 3 GB, so a landing lints only the code files it changed, and all of
  # it when the lint setup or packages changed, with --all, or on main.
  # Old problems fixed by hand don't fail it (--pass-on-unpruned-suppressions):
  # `npx eslint . --prune-suppressions` tidies the file whenever.
  # grep to /dev/null, not -q (see links_out).
  lint_before="$FAILED"
  if [ "$ALL" = 1 ] || [ -z "$CHANGED" ] \
    || printf '%s\n' "$CHANGED" | grep -E '^(eslint\.config\.mjs|eslint-suppressions\.json|package(-lock)?\.json)$' >/dev/null; then
    # Node's own heap limit (about 2 GB) is under what the whole lint takes,
    # and it died out of memory on the cloud box (21 Nov 2026).
    step "lint" "$ROOT" env NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=4096" npm run lint:files -- .
  else
    LINT_FILES=()
    while IFS= read -r f; do
      if [ -f "$ROOT/$f" ]; then LINT_FILES+=("$f"); fi
    done < <(printf '%s\n' "$CHANGED" | grep -E '\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$' || true)
    if [ "${#LINT_FILES[@]}" -gt 0 ]; then
      step "lint" "$ROOT" npm run lint:files -- "${LINT_FILES[@]}"
    else
      skip "lint" "no code changed"
    fi
  fi
  # One problem over a file's count in eslint-suppressions.json brings back
  # every old one of that rule in the file, so a single new `any` read as
  # dozens (Ville, 22 Nov). The log says so.
  if [ "$FAILED" != "$lint_before" ] && [ -f "$LOGS/lint.log" ]; then
    printf '\nA file over its count in eslint-suppressions.json shows every old problem of that rule in it, not just the new one.\nFix the one this change added (git diff shows which); the rest were there before. Never hand-edit the file (a count raised by hand fails the "lint suppressions" step): npx eslint <file> --suppress-rule <rule> records one that must stay.\n' >>"$LOGS/lint.log"
  fi
  # A count in eslint-suppressions.json this change raised, or an entry it
  # added, has to be what ESLint finds (scripts/check-suppressions.mjs says
  # why): one bumped by hand past the real number is slack the next problems
  # hide in, and the lint above passes it. Only when the file changed from
  # main, and it lints just the files whose counts rose; nothing rose, no
  # lint. A check host's copy has no history, so main's copy of the file
  # comes with it (scripts/check-remote.sh, .check-suppressions-base).
  # grep to /dev/null, not -q (see links_out).
  if printf '%s\n' "$CHANGED" | grep -x 'eslint-suppressions\.json' >/dev/null; then
    SUPPRESSIONS_BASE=()
    if [ -n "${THREADBEAR_CHECK_CHANGED_FILE:-}" ]; then
      SUPPRESSIONS_BASE=(--base-file "$(dirname "$THREADBEAR_CHECK_CHANGED_FILE")/.check-suppressions-base")
    fi
    step "lint suppressions" "$ROOT" node scripts/check-suppressions.mjs ${SUPPRESSIONS_BASE[@]+"${SUPPRESSIONS_BASE[@]}"}
  elif in_part "lint suppressions"; then
    printf 'skip  %-20s (%s)\n' "lint suppressions" "eslint-suppressions.json is as main has it"
  fi
  # An export nothing imports any more: dead code, or an old API left for the
  # next agent to copy (Mike, 8 Dec 2026). scripts/unused-exports.mjs reads
  # every code file each time, a second or two, as the export that lost its
  # last importer is in a file the landing didn't touch, which the lint above
  # never sees. What was there that day passes (unused-exports-allow.txt
  # beside it); the script's header says what counts as a use.
  if needed '\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|html)$|(^|/)package\.json$|^scripts/unused-exports-allow\.txt$'; then
    step "unused exports" "$ROOT" node scripts/unused-exports.mjs
  else
    skip "unused exports" "no code changed"
  fi
  # The public site (site/) makes its docs pages from docs/guide.md (and the
  # experiments list from docs/experiments.md), and its build refuses some
  # guide content: a section with no icon in site/docs-icons.json, a link
  # that isn't #slug or https://. Twice on 13 Nov a guide change landed that
  # it refused, and only the next deploy found out. Plain node, no packages
  # and no git (--check), well under a second.
  if needed '^site/|^docs/(guide|experiments)\.md$'; then
    step "site build" "$ROOT/site" node scripts/build.mjs --check
  else
    skip "site build" "nothing the site reads changed"
  fi
  if needed '^features/|^docs/gpui-port/features\.md$|^desktop/scripts/own-folder\.ts$' \
    && ! packages_ready "$ROOT/features"; then
    step "features packages" "$ROOT/features" npm ci --no-audit --no-fund
  fi
  # The Desktop workflow checks the GPUI specs' tags and step definitions
  # before it builds the app. Run the same check before landing changes.
  if needed '^features/|^docs/gpui-port/features\.md$'; then
    step "feature pairing" "$ROOT/features" npm run check
  else
    skip "feature pairing" "no spec, step file or features.md changed"
  fi
  # The specs' steps and tools are TypeScript Node runs as it is, so a type
  # error in one showed up only when the Desktop workflow ran that spec
  # (features/tsconfig.json). A few seconds.
  if needed '^features/|^desktop/scripts/own-folder\.ts$'; then
    step "features typecheck" "$ROOT/features" npm run typecheck
  else
    skip "features typecheck" "nothing under features/ changed"
  fi
fi
# The desktop app's Rust (desktop/, the GPUI port), when something it reads
# changed: desktop/ itself, the mock runner its client's tests start and the
# runner code that mock imports (and the icon it serves), the shared cases
# core's tests read, and the art and diagram library (Pele) the GPUI app
# builds in. Nothing ran it before, and
# on 11 Nov a GPUI change that built a file:// URL outside the open gate
# landed on main, exactly what core's open_gate_source test is there to catch.
# --quick runs the small crates' tests (the core logic, the golden
# transcripts, the open-gate source check, the client against the mock),
# which build without GPUI, and a cargo check of the GPUI app when
# something it builds from changed. The full check also builds everything else
# (cargo check of the GPUI app, the dock and every test), a few minutes from
# cold. On a check host cargo's target folder is kept between runs
# (scripts/check-remote.sh), so --quick stays about a minute.
DESKTOP_NEEDS='^desktop/|^rust-toolchain\.toml$|^features/support/sample\.png$|^site/app-doc-slugs\.json$|^mock-runner/|^runner/src/|^shared/cases/|^shared/art/|^shared/rich/|^shared/icons/'
# What cargo builds from outside desktop/ (include_bytes!, include_str!), folders
# or files, for the hashing below.
DESKTOP_BUILT_IN=(shared/art shared/rich site/app-doc-slugs.json features/support/sample.png)
#
# That kept target is shared by every checkout that sends a run, and cargo
# calls a crate fresh when none of its files is newer than its last build: a
# checkout whose edit is older than another checkout's last build would be
# tested as that build. So there (THREADBEAR_CHECK_SHARED_TARGET) what cargo
# builds from is hashed before each cargo step, and any file that differs from
# what that step last built (or all of them, with no record) is touched to now.
# A record per step, as `cargo test` and `cargo check` build different things:
# a --quick run brings core's tests up to date, not the GPUI app's check. The
# record goes before cargo starts and comes back only when the step passed, so
# a run that failed or was cut short (a bad manifest, a killed build) touches
# everything that differs again next time (Codex's review).
cargo_step() {
  local name="$1" sums="" record="" before="$FAILED"
  # Before anything below: a step --only leaves out builds nothing, so it
  # mustn't write down these files as what the shared target was built from.
  if left_out "$name"; then return; fi
  shift
  # A pass with these inputs: nothing to build, and so nothing to write
  # down as what the shared target was built from.
  if [ -n "${CARGO:-}" ] && passed_before "$name" "$(step_key "$name" "${LIMITED[@]}" "$CARGO" "$@")"; then
    ran_asked "$name"
    return
  fi
  if [ -z "$CARGO" ]; then
    if [ -n "${THREADBEAR_CHECK_CHANGED_FILE:-}" ]; then
      # On a check host a skip would let a desktop change land unchecked.
      local log="$LOGS/$(printf '%s' "$name" | tr -c 'a-zA-Z0-9' '-').log"
      echo "No cargo on this check host, and something desktop/ reads changed: rustup.rs installs it." >"$log"
      printf 'FAIL  %-20s       %s\n' "$name" "$log"
      FAILED="$FAILED$name|$log
"
    else
      printf 'skip  %-20s (no cargo here: rustup.rs installs it)\n' "$name"
    fi
    return
  fi
  if [ "${THREADBEAR_CHECK_SHARED_TARGET:-}" = 1 ] && [ -n "${CARGO_TARGET_DIR:-}" ]; then
    mkdir -p "$CARGO_TARGET_DIR"
    record="$CARGO_TARGET_DIR/.check-sums-$(printf '%s' "$name" | tr -c 'a-zA-Z0-9' '-')"
    sums="$LOGS/desktop-sums"
    local old="$LOGS/desktop-sums-old" inputs=(desktop) d
    for d in "${DESKTOP_BUILT_IN[@]}"; do [ ! -e "$ROOT/$d" ] || inputs+=("$d"); done
    if [ -f "$record" ]; then mv "$record" "$old"; else : >"$old"; fi
    if ! (cd "$ROOT" && find "${inputs[@]}" \( -type f -o -type l \) -not -path 'desktop/target/*' -print0 | xargs -0 shasum -a 256 | LC_ALL=C sort) >"$sums" \
      || ! LC_ALL=C comm -23 "$sums" "$old" | sed -E 's/^[0-9a-f]+  //' | (cd "$ROOT" && while IFS= read -r f; do touch "$f" || exit 1; done); then
      # Couldn't tell what changed: everything is new, and no record is kept.
      (cd "$ROOT" && find "${inputs[@]}" \( -type f -o -type l \) -not -path 'desktop/target/*' -exec touch {} +)
      record=""
    fi
  fi
  step "$name" "$ROOT/desktop" "${LIMITED[@]}" "$CARGO" "$@"
  [ -z "$record" ] || [ "$FAILED" != "$before" ] || mv "$sums" "$record"
}
# The cargo for desktop/: the first on the PATH that answers --version, unless
# it says it's another version than rust-toolchain.toml pins and rustup's is
# here. Homebrew's cargo ignores the pin, and its newer clippy failed code
# nobody had changed (Ville, 22 Nov). Only a cargo that names another version
# is passed over, so a stand-in that names none (the tests' fakes) is still
# used — but one that errors on --version at all (such as a version-manager
# shim with no rust configured) is skipped so later PATH entries and rustup's
# ~/.cargo/bin/cargo still get tried.
pick_cargo() {
  local c="" first="" v pin r="" d
  local -a dirs=()
  IFS=: read -ra dirs <<< "${PATH:-}"
  for d in "${dirs[@]}"; do
    [ -n "$d" ] && [ -x "$d/cargo" ] && [ ! -d "$d/cargo" ] || continue
    [ -n "$first" ] || first="$d/cargo"
    if (cd "$ROOT/desktop" 2>/dev/null && "$d/cargo" --version >/dev/null 2>&1); then
      c="$d/cargo"
      break
    fi
  done
  if [ -z "$c" ] && [ -x "$HOME/.cargo/bin/cargo" ] && [ ! -d "$HOME/.cargo/bin/cargo" ]; then
    [ -n "$first" ] || first="$HOME/.cargo/bin/cargo"
    if (cd "$ROOT/desktop" 2>/dev/null && "$HOME/.cargo/bin/cargo" --version >/dev/null 2>&1); then
      c="$HOME/.cargo/bin/cargo"
    fi
  fi
  # If executable cargo binaries exist but none answered --version (e.g. a
  # broken rustup toolchain pin), return the first candidate so callers fail
  # loudly instead of silently skipping desktop checks as "no cargo here".
  [ -n "$c" ] || c="$first"
  [ -n "$c" ] || return 0
  pin="$(sed -n 's/^channel *= *"\([0-9][0-9.]*\)".*/\1/p' "$ROOT/rust-toolchain.toml" 2>/dev/null)"
  v="$(cd "$ROOT/desktop" 2>/dev/null && "$c" --version 2>/dev/null | sed -n 's/^cargo \([0-9][0-9.]*\).*/\1/p')"
  if [ -n "$pin" ] && [ -n "$v" ] && [ "$v" != "$pin" ]; then
    if [ -x "$HOME/.cargo/bin/rustup" ] && [ -x "$HOME/.cargo/bin/cargo" ]; then
      r="$HOME/.cargo/bin/cargo"
    else
      r="$(command -v rustup || true)"
      # Homebrew's rustup links into bin/ and keeps its cargo beside the real one.
      [ -z "$r" ] || r="$(realpath "$r" 2>/dev/null || echo "$r")"
      if [ -n "$r" ] && [ -x "${r%/*}/cargo" ]; then r="${r%/*}/cargo"; else r=""; fi
    fi
    if [ -n "$r" ]; then echo "$r"; return; fi
    printf 'note  %s is cargo %s, not the %s rust-toolchain.toml pins, and there is no rustup: rustup.rs installs it\n' "$c" "$v" "$pin" >&2
  fi
  echo "$c"
}
# desktop/'s Rust as cargo fmt writes it (desktop/rustfmt.toml, with the
# rustfmt of rust-toolchain.toml), --quick included: no build, a few seconds,
# so it runs wherever this does, this Mac included. The log ends with the fix.
if [ "$RUNNER_ONLY" = 0 ] && in_part "desktop format"; then
  if needed '^desktop/|^rust-toolchain\.toml$'; then
    FMT_CARGO="$(pick_cargo)"
    if [ -n "$FMT_CARGO" ]; then
      step "desktop format" "$ROOT/desktop" bash -c '"$1" fmt --all -- --check && exit 0
        printf "\ndesktop/ is not formatted as cargo fmt writes it (the diff is above).\nFix: cd desktop && cargo fmt --all, then commit what it changed.\n"
        exit 1' _ "$FMT_CARGO"
    elif [ -n "${THREADBEAR_CHECK_CHANGED_FILE:-}" ]; then
      log="$LOGS/desktop-format.log"
      echo "No cargo on this check host, and desktop/ changed: rustup.rs installs it." >"$log"
      printf 'FAIL  %-20s       %s\n' "desktop format" "$log"
      FAILED="${FAILED}desktop format|$log
"
    else
      skip "desktop format" "no cargo here: rustup.rs installs it"
    fi
  else
    skip "desktop format" "nothing in desktop/ changed"
  fi
fi

report_failures_and_exit() {
  printf '%s' "$FAILED" | while IFS='|' read -r name log; do
    # The failures themselves first: a failing test can be hundreds of
    # lines above the end of its log (XCTest's "error:" and "failed (", Swift Testing's ✘, the
    # node test runner's ✖ and "not ok", tsc's "error TS").
    # (swift colours its output even into a file, so that comes off first.)
    failures="$(sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g' "$log" | grep -nE ': error[: ]|^error(\[E[0-9]+\])?:|error TS[0-9]|'"'"' failed \(|^not ok|✖|✘|\.\.\. FAILED$|panicked at' | head -n 20)"
    if [ -n "$failures" ]; then
      echo
      echo "--- $name: what failed (line: text) in $log"
      printf '%s\n' "$failures"
    fi
    echo
    echo "--- $name: end of $log"
    tail -n 30 "$log"
  done
  # What failed, as a whole ./check.sh --only command: run by hand it's the
  # quick way to see a fix work. It names check.sh, as tb land takes no
  # --only and an agent told just "--only" tried it there (19 Nov). tb land
  # reads this line off a group's failed check to run
  # just that on each of the group's landings alone (worktrees.ts, findBroken).
  AGAIN=""
  while IFS='|' read -r name log; do
    [ -n "$name" ] || continue
    if [ "$name" = "runner unit tests" ] && [ -n "$UNIT_FAILED_FILES" ]; then name="$name=$UNIT_FAILED_FILES"; fi
    AGAIN="$AGAIN${AGAIN:+;}$name"
  done <<EOF_FAILED
$FAILED
EOF_FAILED
  if [ -n "$AGAIN" ] && plain "$AGAIN" "$ONLY_CHARS"; then
    echo
    echo "To run only what failed again: ./check.sh --only \"$AGAIN\""
  fi
  [ -z "$ONLY" ] || echo "--only ran: \"$ONLY_RAN\""
  echo
  echo "Logs kept in $LOGS; rm -rf it when you're done."
  exit 1
}

# Keep the ordinary failure report for group isolation. A targeted rerun
# needs a verdict on every named step, even after the first one fails.
if [ "$QUICK" = 1 ] && [ "$RUNNER_ONLY" = 0 ] && [ "$E2E" = 0 ] && [ -n "$FAILED" ] \
  && [ -z "$ONLY" ] && [ "$ALL" = 0 ] && [ "$FRESH" = 0 ]; then
  echo "Quick check stopped before the slow steps."
  report_failures_and_exit
fi

runner_unit_tests
if [ "$RUNNER_ONLY" = 0 ] && in_part "runner deploy tests"; then
  if [ "$(uname -s)" != Darwin ]; then
    printf 'skip  %-20s (%s)\n' "runner deploy tests" "macOS only: uses plutil and codesign"
  elif needed '^runner/(scripts/[^/]*\.(mjs|sh)$|launch\.mjs$|launcher/|test/deploy/|src/(convex-admin|platform|rpc-auth|safe-git|secure-url|startup-env|system-tools|trusted-fs)\.ts$)'; then
    step "runner deploy tests" "$ROOT/runner" bash test/deploy/run.sh
  else
    skip "runner deploy tests" "nothing they cover changed"
  fi
fi

if [ "$RUNNER_ONLY" = 0 ]; then
  if ! needed "$DESKTOP_NEEDS"; then
    skip "desktop core tests" "nothing desktop/ reads changed"
  elif ! in_part "desktop core tests" && { [ "$PART" != mac ] || [ "$QUICK" = 0 ] || [ "$(uname -s)" != Darwin ] || [ "$FALLBACK" = 1 ] || [ "$E2E" = 1 ]; }; then
    # The other part's: nothing here builds Rust (but the Mac part's macOS
    # check of the app, below, on a check host).
    :
  elif [ "$FALLBACK" = 1 ] || { [ "$E2E" = 1 ] && [ "$LOCAL" = 0 ]; }; then
    # This is the Mac someone's working on (no check host could take the run,
    # or --e2e, which runs here for the claude login), and Rust builds stay
    # off it (AGENTS.md): desktop/scripts/remote.sh runs them. A landing that
    # changes desktop/ fails rather than go in unchecked; one that only
    # touches the runner code the mock imports doesn't wait for a host.
    why="Rust builds stay off this Mac; desktop/scripts/remote.sh <host> -- bash -c 'cd desktop && cargo test -p threadbear-core -p threadbear-client'"
    # (Not `needed`: on main, with nothing changed, it says yes to everything.)
    if [ "$FALLBACK" = 1 ] && printf '%s\n' "$CHANGED" | grep -q '^desktop/'; then
      log="$LOGS/desktop-core-tests.log"
      echo "No check host could take this run. $why" >"$log"
      printf 'FAIL  %-20s       %s\n' "desktop core tests" "$log"
      FAILED="${FAILED}desktop core tests|$log
"
    else
      printf 'skip  %-20s (%s)\n' "desktop core tests" "$why"
    fi
  else
    CARGO="$(pick_cargo)"
    # On a Mac with no check host (anyone else's copy), each worktree built
    # desktop/ from cold in a target of its own: minutes a check and gigabytes
    # a worktree (Ville, 21 Nov). So these go through the shared targets a
    # check host's builds use (desktop/scripts/shared-cargo/cargo says how and
    # why it copies first): one warm target in ~/.cache/threadbear-check, the
    # checks taking turns. Not on a check host, whose runs set their own.
    if [ -n "$CARGO" ] && [ -z "${THREADBEAR_CHECK_CHANGED_FILE:-}" ] && [ -z "${THREADBEAR_SHARED_CARGO_BASE:-}" ] \
      && [ -x "$ROOT/desktop/scripts/shared-cargo/cargo" ]; then
      export THREADBEAR_SHARED_CARGO_BASE="${XDG_CACHE_HOME:-$HOME/.cache}/threadbear-check/local-builds"
      export THREADBEAR_SHARED_CARGO_SRC="$ROOT" THREADBEAR_SHARED_CARGO_KEY="${ROOT##*/}"
      # The wrapper runs this one, not whichever cargo the PATH finds first.
      export THREADBEAR_SHARED_CARGO_REAL="$CARGO"
      # After the pinned node, not before it: cargo's folder can hold
      # another node (Homebrew's, the system's).
      export PATH="$PATH:${CARGO%/*}"
      CARGO="$ROOT/desktop/scripts/shared-cargo/cargo"
    fi
    # The client's tests start the mock runner, which needs its packages.
    if [ -n "$CARGO" ] && ! packages_ready "$ROOT/mock-runner"; then
      step "mock runner packages" "$ROOT/mock-runner" npm ci --no-audit --no-fund
    fi
    cargo_step "desktop core tests" test --locked --no-fail-fast -p threadbear-core -p threadbear-client
    # Clippy over the whole workspace, with desktop/Cargo.toml's
    # [workspace.lints] (each says why it's there) and desktop/clippy.toml,
    # --quick included, when the Rust or the toolchain changed: a warning
    # fails it.
    if needed '^desktop/|^rust-toolchain\.toml$'; then
      lint_before="$FAILED"
      cargo_step "desktop lint" clippy --locked --workspace --all-targets -- -D warnings
      if [ "$FAILED" != "$lint_before" ] && [ -f "$LOGS/desktop-lint.log" ]; then
        printf '\nClippy found the problems above. To see them: cd desktop && cargo clippy --workspace --all-targets -- -D warnings\n(desktop/Cargo.toml says what each lint is for; an exception needs #[expect(clippy::..., reason = "...")]).\n' >>"$LOGS/desktop-lint.log"
      fi
    else
      skip "desktop lint" "nothing in desktop/ changed"
    fi
    # The GPUI app itself, which the core tests never build: main's app
    # stopped compiling twice in the week to 13 Nov (tour.rs's
    # panel_available, fixed in 92c48ee73) with every landing's --quick
    # green. With automation on, as the specs and dev apps build it, and its
    # tests, so a test module that stopped compiling fails here too. Only
    # when something it builds from changed: the runner code the mock
    # imports can't break it.
    if [ "$QUICK" = 1 ] && needed '^desktop/|^shared/(art|rich)/|^features/support/sample\.png$'; then
      cargo_step "desktop app check" check --locked -p threadbear-gpui --features automation --all-targets
      # And as it's installed (install-app.sh, stage-update.sh: frame-stats,
      # no automation), so code that slips out of its automation cfg fails
      # here rather than in self-update. Two forks' updates were stuck on
      # just that (emilsbauga's and TeeLusk's, 14 to 16 Nov).
      cargo_step "desktop app check (as installed)" check --locked -p threadbear-gpui --features frame-stats
      # Those two run on the Linux host when a landing's check is split
      # (--part, scripts/check-remote.sh), which builds none of the app's
      # macOS code: its #[cfg(target_os = "macos")] Rust and the Objective-C
      # and Swift shims desktop/gpui/build.rs compiles. So the Mac half
      # checks both of those on macOS too (Codex's reviews), off the Linux
      # half's critical path: the Mac half is short. Without --part, a run
      # on a Mac has them in the two above already; --only naming them runs
      # them, as tb land does to find who broke one.
      if [ "$(uname -s)" = Darwin ]; then
        for name in "desktop macos check" "desktop macos check as installed"; do
          [ "$PART" = mac ] || { [ -n "$ONLY" ] && only_entry "$name" >/dev/null; } || continue
          if [ "$name" = "desktop macos check" ]; then
            cargo_step "$name" check --locked -p threadbear-gpui --features automation --all-targets
          else
            cargo_step "$name" check --locked -p threadbear-gpui --features frame-stats
          fi
        done
      fi
    fi
    [ "$QUICK" = 1 ] || cargo_step "desktop build" check --locked --workspace --all-targets
  fi
fi
# The iPhone app's logic and source checks (ios/ThreadbearKit), on the Mac.
# The app itself is built by the step after this one ("iphone app build").
# Convex's Swift library (convex-swift) ships for Apple silicon only, so
# neither the kit nor the simulator app can link it on an Intel Mac.
IPHONE_SKIP_REASON=""
if [ "$(uname -s)" = Darwin ] && [ "$(uname -m)" != arm64 ]; then
  IPHONE_SKIP_REASON="Convex's Swift library is Apple silicon only"
fi
if [ "$RUNNER_ONLY" = 1 ]; then
  :
elif ! in_part "iphone kit tests"; then
  :
elif [ -n "$IPHONE_SKIP_REASON" ]; then
  printf 'skip  %-20s (%s)\n' "iphone kit tests" "$IPHONE_SKIP_REASON"
elif needed "$IOS_NEEDS"; then
  swift_test_step "iphone kit tests" "$ROOT/ios/ThreadbearKit" "${LIMITED[@]}" swift test --disable-keychain
else
  skip "iphone kit tests" "nothing in ios/ changed"
fi
# The iPhone app itself, which the kit's tests never compile: on 18 Dec 2026
# 8d78cb9a4 landed with ios/Threadbear/Composer.swift declaring LinkChips
# twice, and the check passed. Built for the simulator with none booted,
# unsigned, and arm64 only: Convex's libconvexmobile.a has no x86_64 slice,
# so a generic simulator build fails to link. Its derived data stays between
# runs, so only a cold build takes minutes: on a check host beside the kit's
# build folder (THREADBEAR_CHECK_BUILD_DIR, scripts/check-remote.sh),
# elsewhere in this account's caches, checked private first
# (ios/scripts/private-dir.mjs; Tinker Desk has two accounts). One
# Threadbear build at a time on the machine (scripts/one-build.sh), the
# wait for that outside the step's time limits. Its log is just the errors
# and xcodebuild's verdict; the whole output is kept beside it.
iphone_app_build() {
  local want="$1" full="$LOGS/iphone-app-build-full.log" dd rc
  shift
  dd="$("$NODE" "$ROOT/ios/scripts/private-dir.mjs" "$want")" || return 1
  "$ROOT/scripts/one-build.sh" "${LIMITED[@]}" "$@" -derivedDataPath "$dd" build >"$full" 2>&1
  rc=$?
  sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g' "$full" | grep -E '(^| )error:|^\*\* BUILD (SUCCEEDED|FAILED)|^limit-step:' | awk '!seen[$0]++' | head -n 40
  if [ "$rc" != 0 ]; then
    grep -qE '(^| )error:' "$full" || tail -n 30 "$full"
    echo "xcodebuild's whole output: $full"
  fi
  return "$rc"
}
if [ "$RUNNER_ONLY" = 1 ]; then
  :
elif ! in_part "iphone app build"; then
  :
elif ! needed "$IOS_APP_NEEDS"; then
  skip "iphone app build" "nothing the iPhone app builds from changed"
elif [ -n "$IPHONE_SKIP_REASON" ]; then
  printf 'skip  %-20s (%s)\n' "iphone app build" "$IPHONE_SKIP_REASON"
elif [ -n "$NO_XCODE" ] || ! command -v xcodebuild >/dev/null 2>&1; then
  printf 'skip  %-20s (needs Xcode, which isn'"'"'t here)\n' "iphone app build"
elif ! xcrun --sdk iphonesimulator --show-sdk-path >/dev/null 2>&1; then
  printf 'skip  %-20s (Xcode here has no iOS Simulator SDK)\n' "iphone app build"
else
  if [ -n "${THREADBEAR_CHECK_BUILD_DIR:-}" ]; then
    IOS_APP_DD="$THREADBEAR_CHECK_BUILD_DIR/iphone-app"
  else
    IOS_APP_DD="$HOME/Library/Caches/Threadbear/ios-builds/check"
  fi
  step "iphone app build" "$ROOT/ios" iphone_app_build "$IOS_APP_DD" xcodebuild -project Threadbear.xcodeproj \
    -scheme Threadbear -configuration Debug -sdk iphonesimulator -arch arm64 ONLY_ACTIVE_ARCH=YES \
    CODE_SIGNING_ALLOWED=NO COMPILER_INDEX_STORE_ENABLE=NO
fi
if [ "$E2E" = 1 ]; then
  # Claude's first, then Codex's (codex*.e2e.test.ts: the conversation
  # tests and the install test), which TB_E2E_SKIP_CODEX=1 leaves out.
  # One login for every e2e file, named here so a failure says which.
  TB_E2E_ACCOUNT="$("$NODE" "$ROOT/runner/src/test-login.ts")"
  export TB_E2E_ACCOUNT
  echo "e2e login: $TB_E2E_ACCOUNT"
  E2E_RUN=(node --test --test-reporter=spec --test-concurrency=1 --test-timeout=600000)
  CLAUDE_E2E=()
  CODEX_E2E=()
  for f in "$ROOT"/runner/test/e2e/*.test.ts; do
    case "$(basename "$f")" in codex*) CODEX_E2E+=("$f") ;; *) CLAUDE_E2E+=("$f") ;; esac
  done
  step "runner e2e" "$ROOT/runner" "${E2E_RUN[@]}" "${CLAUDE_E2E[@]}"
  if [ "${TB_E2E_SKIP_CODEX:-0}" = 1 ]; then
    echo "skip  codex e2e            (TB_E2E_SKIP_CODEX=1)"
  elif [ "${#CODEX_E2E[@]}" -gt 0 ]; then
    step "codex e2e" "$ROOT/runner" "${E2E_RUN[@]}" "${CODEX_E2E[@]}"
  fi
fi

if [ -n "$FAILED" ]; then report_failures_and_exit; fi
[ -z "$ONLY" ] || echo "--only ran: \"$ONLY_RAN\""
rm -rf "$LOGS"
