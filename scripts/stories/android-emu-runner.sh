#!/usr/bin/env bash
# Builds the Debug fdroid Android APK once, boots a per-checkout headless
# Android emulator, drives android-emu-drive.mjs (which starts throwaway local
# Convex backends and captures every job into <out>/<theme>/<slug>.png +
# <out>/results.json), and shuts the emulator down on exit.
#
#   android-emu-runner.sh <repo-root> <jobs.json> <out-dir> <app-id> [avd-name]
set -euo pipefail

REPO_ROOT=$1
JOBS_JSON=$2
OUT_DIR=$3
APP_ID=$4
AVD_NAME=${5:-tb-stories-local}

mkdir -p "$OUT_DIR"

# Locate Android SDK + JDK (supports Tinker Desk's /Volumes/TinkerSSD/android-parity,
# THREADBEAR_STORIES_ANDROID / THREADBEAR_PARITY_ANDROID, or standard ANDROID_HOME).
AND_BUNDLE="${THREADBEAR_STORIES_ANDROID:-${THREADBEAR_PARITY_ANDROID:-/Volumes/TinkerSSD/android-parity}}"
if [[ -d "$AND_BUNDLE/sdk" ]]; then
  export ANDROID_HOME="$AND_BUNDLE/sdk"
  export ANDROID_SDK_ROOT="$AND_BUNDLE/sdk"
  export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$AND_BUNDLE/avd}"
  export ANDROID_EMULATOR_HOME="${ANDROID_EMULATOR_HOME:-$AND_BUNDLE}"
  export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$AND_BUNDLE/gradle}"
  if [[ -x "$AND_BUNDLE/jdk/Contents/Home/bin/java" ]]; then
    export JAVA_HOME="$AND_BUNDLE/jdk/Contents/Home"
  fi
else
  export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
  export ANDROID_SDK_ROOT="$ANDROID_HOME"
fi

EMULATOR="$ANDROID_HOME/emulator/emulator"
ADB="$ANDROID_HOME/platform-tools/adb"
AVDMANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager"
if [[ ! -x "$EMULATOR" || ! -x "$ADB" ]]; then
  echo "Android emulator/adb not found under ANDROID_HOME=$ANDROID_HOME" >&2
  exit 1
fi

# Find Node 24+ (same helper as check.sh / parity).
. "$REPO_ROOT/runner/scripts/find-node.sh"
NODE="$(threadbear_find_node)" || exit 1
export PATH="${NODE%/*}:${JAVA_HOME:+$JAVA_HOME/bin:}$PATH"

# Ensure root node_modules (needed for `npx convex deploy`) are installed once per lockfile.
cd "$REPO_ROOT"
LOCK_STAMP="$(shasum package-lock.json 2>/dev/null | cut -c1-12 || true)"
if [[ ! -d "$REPO_ROOT/node_modules/convex" || "$(cat "$REPO_ROOT/.stories-npm-stamp" 2>/dev/null || true)" != "$LOCK_STAMP" ]]; then
  npm ci --no-audit --no-fund --silent
  printf '%s\n' "$LOCK_STAMP" > "$REPO_ROOT/.stories-npm-stamp"
fi

echo "Building Android debug APK (:app:assembleFdroidDebug)..." >&2
if command -v taskpolicy >/dev/null 2>&1 && [[ -z "${TB_STORIES_REMOTE:-}" ]]; then
  (cd "$REPO_ROOT/android-native" && /usr/sbin/taskpolicy -b ./build.sh :app:assembleFdroidDebug -q)
else
  (cd "$REPO_ROOT/android-native" && ./build.sh :app:assembleFdroidDebug -q)
fi

APK="$REPO_ROOT/android-native/app/build/outputs/apk/fdroid/debug/app-fdroid-debug.apk"
if [[ ! -f "$APK" ]]; then
  echo "Expected built APK at $APK" >&2
  exit 1
fi

mkdir -p "${ANDROID_AVD_HOME:-$HOME/.android/avd}"
AVD_DIR="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
if [[ ! -f "$AVD_DIR/$AVD_NAME.ini" ]]; then
  # Pick the newest installed arm64-v8a or x86_64 system image.
  IMAGE_PATH="$(find "$ANDROID_HOME/system-images" -maxdepth 3 -mindepth 3 -type d 2>/dev/null | sort | tail -n 1 || true)"
  if [[ -z "$IMAGE_PATH" ]]; then
    echo "No Android emulator system image found under $ANDROID_HOME/system-images" >&2
    exit 1
  fi
  REL="${IMAGE_PATH#"$ANDROID_HOME/"}"
  IMAGE="${REL//\//;}"
  echo no | "$AVDMANAGER" -s create avd -n "$AVD_NAME" -k "$IMAGE" -d pixel_7 >&2
  printf 'hw.ramSize=2048\nvm.heapSize=256\nhw.keyboard=yes\ndisk.dataPartition.size=4G\n' >> "$AVD_DIR/$AVD_NAME.avd/config.ini"
fi

"$ADB" start-server >/dev/null 2>&1 || true

# Pick a free even emulator console port (avoiding parity's 5584 and any running emulators).
PORT="$("$NODE" -e '
  const net = require("node:net");
  async function free(p) {
    return new Promise((res) => {
      const s = net.createServer();
      s.once("error", () => res(false));
      s.listen(p, "127.0.0.1", () => s.close(() => res(true)));
    });
  }
  (async () => {
    for (let p = 5590; p <= 5678; p += 2) {
      if ((await free(p)) && (await free(p + 1))) { console.log(p); process.exit(0); }
    }
    process.exit(1);
  })();
')"
SERIAL="emulator-$PORT"

EMU_PID=""
cleanup() {
  "$ADB" -s "$SERIAL" emu kill >/dev/null 2>&1 || true
  if [[ -n "$EMU_PID" ]]; then
    sleep 2
    kill "$EMU_PID" 2>/dev/null || true
    wait "$EMU_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Booting headless Android emulator ($AVD_NAME on $SERIAL)..." >&2
"$EMULATOR" -avd "$AVD_NAME" -port "$PORT" -no-window -no-audio -no-boot-anim -no-snapshot -wipe-data \
  -memory 2048 -gpu swiftshader_indirect > "$OUT_DIR/.android-emulator.log" 2>&1 &
EMU_PID=$!

BOOTED=""
for _ in $(seq 1 120); do
  if [[ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
    BOOTED=1
    break
  fi
  kill -0 "$EMU_PID" 2>/dev/null || break
  sleep 2
done
if [[ -z "$BOOTED" ]]; then
  echo "Android emulator did not finish booting:" >&2
  tail -n 30 "$OUT_DIR/.android-emulator.log" >&2 || true
  exit 1
fi
rm -f "$OUT_DIR/.android-emulator.log"

for s in window_animation_scale transition_animation_scale animator_duration_scale; do
  "$ADB" -s "$SERIAL" shell settings put global "$s" 0 >/dev/null
done
"$ADB" -s "$SERIAL" install -r -g "$APK" >/dev/null

"$NODE" "$REPO_ROOT/scripts/stories/android-emu-drive.mjs" "$ADB" "$SERIAL" "$REPO_ROOT" "$JOBS_JSON" "$OUT_DIR" "$APP_ID"
