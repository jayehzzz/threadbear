#!/bin/bash
# Checks Chromium's own sandbox: with the web runtime inside the app's bundle
# (make-bundle.sh, threadbear_core::web_runtime::put_in_app) every helper
# Chromium starts is sandboxed and agents' pages still draw sealed; with it in
# the data folder (a plain cargo build) they aren't, and the app says live
# pages may not run. Run it after a CEF bump or a change to how the bundle or
# Chromium's start is made. It needs a Mac's desktop session and the pinned
# archive, so it runs on Tinker Desk:
#
#   desktop/scripts/remote.sh tinker-desk --desk -- bash desktop/scripts/test-web-sandbox.sh
#
# Exits 0 only if both halves came out as they should.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
./scripts/pinned-cargo.sh build -p threadbear-gpui --features automation 2>&1 | tail -1
bins="${CARGO_TARGET_DIR:-$PWD/target}/debug"
work="${THREADBEAR_WEB_RUNTIME_PARENT:-$(mktemp -d "${TMPDIR:-/tmp}/tb-web-sandbox.XXXXXX")}"
# The home disk (remote.sh says why): helpers run from an external one asked
# macOS for permission, with nobody there to answer.
export THREADBEAR_WEB_RUNTIME_DIR="$work/runtime"
archive="$(./scripts/web-runtime-archive.sh "$HOME/.cache/threadbear-check/web-archive" | tail -1)"
failed=0
fail() { echo "FAIL: $*"; failed=1; }

# The sandbox state of each helper started by an app whose command line has
# $1 in it (its children), by libsystem's sandbox_check.
helpers_of() {
  /usr/bin/python3 -I - "$1" <<'PY'
import ctypes, subprocess, sys
app = sys.argv[1]
lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
rows = subprocess.run(["ps", "-axwwo", "pid=,ppid=,command="], capture_output=True, text=True).stdout
procs = [r.split(None, 2) for r in rows.splitlines() if len(r.split(None, 2)) == 3]
apps = {pid for pid, _, cmd in procs if app in cmd and "Threadbear Helper" not in cmd}
for pid, ppid, cmd in procs:
    if ppid in apps and "Threadbear Helper" in cmd:
        kind = cmd.split("--type=")[1].split()[0] if "--type=" in cmd else "?"
        print(kind, "sandboxed" if lib.sandbox_check(int(pid), None, 0) == 1 else "unsandboxed")
PY
}

run() { # <id> <binary> <its process's command> <want: sandboxed|unsandboxed>
  local id="$1" bin="$2" proc="$3" want="$4" out
  TB_GPUI_BIN="$bin" ./scripts/dev-app.sh start --mock --no-build --id "$id" >/dev/null 2>&1 || { fail "$id: the app didn't start"; return; }
  if [ "$want" = unsandboxed ]; then
    ./scripts/dev-app.sh do --id "$id" "{\"cmd\":\"webRuntime\",\"do\":\"install\",\"archive\":\"$archive\",\"wait\":180}" --timeout 200 >/dev/null 2>&1
  fi
  out="$(./scripts/dev-app.sh do --id "$id" '{"cmd":"webRuntime","do":"smoke"}' --timeout 120 2>&1)"
  echo "$id smoke: $out" | cut -c1-200
  [[ "$out" == *'"ok":true'* ]] || fail "$id: the sealed page didn't draw"
  out="$(./scripts/dev-app.sh do --id "$id" '{"cmd":"webRuntime","do":"probe"}' --timeout 120 2>&1)"
  echo "$id probe: $out" | cut -c1-200
  [[ "$out" == *'"reached":0'* ]] || fail "$id: an agent's page reached the network"
  out="$(./scripts/dev-app.sh do --id "$id" '{"cmd":"webRuntime","do":"start"}' --timeout 60 2>&1)"
  if [ "$want" = sandboxed ]; then
    [[ "$out" == *'"sandboxed":true'* ]] || fail "$id: the app doesn't say it's sandboxed: $out"
  else
    [[ "$out" == *'"sandboxed":false'* ]] || fail "$id: the app says it's sandboxed: $out"
  fi
  local states
  states="$(helpers_of "$proc")"
  echo "$states" | sed "s/^/$id helper: /"
  [ -n "$states" ] || fail "$id: no helpers found under $proc"
  if [ "$want" = sandboxed ]; then
    ! grep -q unsandboxed <<<"$states" || fail "$id: a helper ran without the sandbox"
  else
    ! grep -q -w sandboxed <<<"$states" || fail "$id: a helper was sandboxed without the runtime in the bundle"
  fi
  ./scripts/dev-app.sh stop --id "$id" >/dev/null 2>&1
}

# A plain build: installs the runtime into the data folder and runs it there.
# dev-app.sh runs it as a copy named "Threadbear Headless Tester".
run sandbox-off "$bins/threadbear-gpui" "Threadbear Headless Tester" unsandboxed
# The same build made into a bundle, which takes the runtime in.
bundle="$work/Sandbox Test.app"
THREADBEAR_BUILT_ON=test ./scripts/make-bundle.sh "$bins" "$bundle" | tail -2
[ -f "$bundle/Contents/Resources/threadbear-web-runtime" ] || fail "make-bundle.sh didn't put the runtime in the bundle"
codesign --verify --deep --strict "$bundle" || fail "the bundle's signature doesn't hold"
run sandbox-on "$bundle/Contents/MacOS/threadbear-gpui" "$bundle/Contents/MacOS/threadbear-gpui" sandboxed
rm -rf "$bundle"
[ "$failed" = 0 ] && echo "OK: helpers sandboxed only with the runtime in the bundle, pages sealed both ways"
exit "$failed"
