#!/bin/bash
# Installs the desktop app as ~/Applications/Threadbear.app (app_place below
# says when it's still Threadbear GPUI.app), talking to the runner. Mac only
# for now. Setup and the old Swift app's "Start using the new app" use
# switch-from-swift.sh instead, which builds main.
#
#   desktop/scripts/install-app.sh [--build-on <ssh host>] [--keep-links]
#
# With --build-on it builds there (desktop/scripts/remote.sh) and copies the
# result here, for a Mac that shouldn't do a 10-minute Rust build. Otherwise it
# builds on this machine, at low priority.
#
# threadbear://thread/<id> links (BrowserBear's Open thread pill) open this app
# afterwards: both apps claim the scheme, so it's made the default for it
# (desktop/scripts/thread-links.sh, which gives them back to the Swift app).
# --keep-links leaves them with whichever app has them.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
build_on=""
links=gpui
while [ $# -gt 0 ]; do
  case "$1" in
    --build-on) build_on="${2:?--build-on needs an ssh host}"; shift 2 ;;
    --keep-links) links=""; shift ;;
    *) echo "usage: install-app.sh [--build-on <ssh host>] [--keep-links]" >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = Darwin ] || { echo "Only for a Mac so far: on Linux, run target/release/threadbear-gpui." >&2; exit 2; }

# View > Show Frame Rate (desktop/gpui/src/frame_stats.rs), for seeing how
# smoothly it draws on this Mac.
features=frame-stats

work="$(mktemp -d "${TMPDIR:-/tmp}/threadbear-gpui-XXXX")"
trap 'rm -rf "$work"' EXIT

if [ -n "$build_on" ]; then
  # This Mac's own folders on the host (remote.sh), as the checkout's path
  # can be the same on two Macs that share one.
  THREADBEAR_REMOTE_KEY="$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | awk -F'"' '/IOPlatformUUID/ { print $4; exit }')"
  export THREADBEAR_REMOTE_KEY="${THREADBEAR_REMOTE_KEY:-$(hostname)}"
  # pipefail, so a build that fails stops here rather than passing on tail's
  # success and copying the last good build's binaries under this commit's
  # name; and the binaries come from where the build says it built
  # (remote.sh sets CARGO_TARGET_DIR), not a key worked out here (Codex's
  # reviews, 12 Nov).
  "$root/desktop/scripts/remote.sh" "$build_on" --build -- bash -c "set -o pipefail; cd desktop && nice ./scripts/pinned-cargo.sh build --release -p threadbear-gpui --features $features 2>&1 | tail -2 && echo \"BUILT_IN=\$CARGO_TARGET_DIR\"" > "$work/remote.out" 2>&1 || { cat "$work/remote.out" >&2; exit 1; }
  cat "$work/remote.out"
  built_in="$(sed -n 's/^BUILT_IN=//p' "$work/remote.out" | tail -1)"
  [[ "$built_in" == /* ]] || { echo "The build on $build_on didn't say where it built." >&2; exit 1; }
  # The app and its web helper, which the same build makes (desktop/gpui/Cargo.toml).
  for bin in threadbear-gpui threadbear-web-helper; do
    scp -q "$build_on:$built_in/release/$bin" "$work/$bin"
  done
else
  export CARGO_HTTP_MULTIPLEXING=false CARGO_NET_RETRY=10
  # The pinned Rust, as the app's own updates build with (pinned-cargo.sh).
  (cd "$root/desktop" && taskpolicy -b "$root/scripts/one-build.sh" "$root/desktop/scripts/pinned-cargo.sh" build --release -p threadbear-gpui --features "$features")
  cp "$root/desktop/target/release/threadbear-gpui" "$root/desktop/target/release/threadbear-web-helper" "$work/"
fi

bundle="$work/Threadbear.app"
# The bundle, its icon, signature and build.json (make-bundle.sh), from this
# checkout, which the installed app then follows.
THREADBEAR_BUILT_ON="$build_on" "$root/desktop/scripts/make-bundle.sh" "$work" "$bundle" "$root"

# Where the app is installed: ~/Applications/Threadbear.app. Under its old
# name, Threadbear GPUI.app, while it's still there or the old Swift app has
# the plain one: the app renames itself as it restarts (app_update.rs,
# take_plain_name), which a script can't do under an app that's running.
app_place() {
  local plain="$HOME/Applications/Threadbear.app" old="$HOME/Applications/Threadbear GPUI.app"
  if [ -d "$old" ] || { [ -e "$plain" ] && [ ! -e "$plain/Contents/MacOS/threadbear-gpui" ]; }; then
    echo "$old"
  else
    echo "$plain"
  fi
}
mkdir -p "$HOME/Applications"
target="$(app_place)"
# Beside it and named after it, where the app stages its updates.
beside="$(dirname "$target")/.$(basename "$target")"
# An update staged by the app that's there now goes too: an older app,
# still running, would swap it over this one when it quits, and one from
# before 12 Nov 2026 may have had it built by a check host (Daybreak 108).
# Stopped if it can't go, rather than installed under it.
rm -rf "$beside.next" "$beside.next.making" "$beside.swapping"
[ ! -e "$beside.next" ] || { echo "Couldn't remove the staged update at $beside.next; remove it and run this again." >&2; exit 1; }
rm -rf "$target"
# A clone where it can be (the bundle can hold the 300 MB web runtime,
# make-bundle.sh), a copy where it can't.
cp -cR "$bundle" "$target" 2>/dev/null || { rm -rf "$target"; ditto "$bundle" "$target"; }
echo "Installed $target"
if [ -n "$links" ]; then
  # Not fatal: the app's in, and the links can be moved later.
  if "$root/desktop/scripts/thread-links.sh" gpui; then
    echo "desktop/scripts/thread-links.sh swift gives them back to the Swift app."
  else
    echo "threadbear:// links weren't moved to this app; desktop/scripts/thread-links.sh gpui tries again." >&2
  fi
fi
