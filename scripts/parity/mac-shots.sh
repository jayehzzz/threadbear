#!/bin/bash
# The Mac app's half of the parity run (scripts/parity/run.sh): a dev runner
# on the run's throwaway backend with its owner key, so the seeded threads
# are another runner's to it and reach the app through Convex (relay.ts), as
# a Hetzner or bruce thread does on Mike's Mac. The GPUI app (desktop/), the
# one Mike uses since 12 Nov, built with its automation socket, opens each
# scenario's thread on that runner, checks its rows show the words the
# scenario must show, and saves a picture (gpui-shots.ts). Prints JSON: each
# scenario's file and the words it didn't find. Until 12 Nov this was the
# frozen Swift app (app/Tools/dev-app.sh).
#
#   scripts/parity/mac-shots.sh <convex url> <owner key> <seed.json> <out dir>
set -euo pipefail
URL=$1 KEY=$2 SEED=$3 OUT=$4
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$OUT"
work=$(mktemp -d "${TMPDIR:-/tmp}/tb-parity-mac.XXXXXX")
home="$work/home"
mkdir -p "$home/secrets"
runner=""
cleanup() {
  [ -n "$runner" ] && kill "$runner" 2>/dev/null || true
  [ -n "$runner" ] && wait "$runner" 2>/dev/null || true
  # The dev runner's log beside the pictures, for a run where the app saw
  # none of the other runner's threads (18 Nov) and nothing said why.
  [ -f "$work/runner.log" ] && cp "$work/runner.log" "$OUT/mac-runner.log" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
# Each phase to stderr, which run.sh keeps in the run's out/mac.log: a run
# stopped by nightly.sh's time limit then says where it was (7 Dec: one sat
# in this step for 107 minutes and left nothing to say which part).
say() { echo "$(date '+%H:%M:%S') $*" >&2; }

# The build, with remote.sh's Rust on this host, into a target beside the
# run's copy of the repo (~/.cache/threadbear-parity/gpui-target), on the home
# disk. Not in remote.sh's folder: on Tinker Desk that's a volume on the
# external SSD, where macOS holds a Desk Runner process's hard links for a
# Removable Volumes prompt that can't draw behind the locked screen, and rustc
# hard-links every crate it compiles (8 Dec: the build sat 20 minutes in
# linkat). There, too, other runs' trims deleted it every day, so each night
# built from cold. Here nothing else touches it; it starts again past 20 GiB.
base="$HOME/.cache/threadbear-check/gpui"
if [ -x "$base/cargo/bin/cargo" ]; then
  export CARGO_HOME="$base/cargo" RUSTUP_HOME="$base/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
elif [ -x "$HOME/.cargo/bin/cargo" ]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi
export CARGO_TARGET_DIR="$ROOT/../gpui-target" CARGO_HTTP_MULTIPLEXING=false CARGO_NET_RETRY=10
mkdir -p "$CARGO_TARGET_DIR"
if [ "$(du -sk "$CARGO_TARGET_DIR" | awk '{print $1}')" -gt $((20 * 1048576)) ]; then
  say "the build folder is past 20 GiB, so starting it again"
  rm -rf "$CARGO_TARGET_DIR" && mkdir -p "$CARGO_TARGET_DIR"
fi
free_gib=$(df -Pk "$CARGO_TARGET_DIR" | awk 'NR==2 {print int($4 / 1048576)}')
[ "$free_gib" -ge 10 ] || { echo "only ${free_gib} GiB free on $(df -P "$CARGO_TARGET_DIR" | awk 'NR==2 {print $6}'), too little to build the GPUI app" >&2; exit 1; }
say "building the GPUI app$([ -d "$CARGO_TARGET_DIR/debug" ] || echo ', from cold')"
(cd "$ROOT/desktop" && /usr/sbin/taskpolicy -b cargo build -p threadbear-gpui --features automation) > "$OUT/mac-build.log" 2>&1 \
  || { echo "the GPUI app didn't build:" >&2; tail -30 "$OUT/mac-build.log" >&2; exit 1; }
cp "$CARGO_TARGET_DIR/debug/threadbear-gpui" "$work/threadbear-gpui"

say "built; starting the dev runner"
# The main Mac's runner of a little fleet: the owner key reads other runners' threads.
printf '{ "sync": { "enabled": true, "url": "%s", "name": "Parity Mac" } }\n' "$URL" > "$home/runner.json"
printf '%s\n' "$KEY" > "$home/secrets/convex-key"
chmod 600 "$home/secrets/convex-key"
"$ROOT/runner/scripts/dev-runner.sh" --home "$home" > "$work/runner.log" 2>&1 &
runner=$!
for _ in $(seq 1 60); do [ -x "$home/tb" ] && break; sleep 1; done
[ -x "$home/tb" ] || { echo "the dev runner didn't start:" >&2; tail -20 "$work/runner.log" >&2; exit 1; }

say "opening the scenarios in the app"
TB_RUNNER_HOME="$home" TB_GPUI_BIN="$work/threadbear-gpui" node "$ROOT/scripts/parity/gpui-shots.ts" "$SEED" "$OUT"
