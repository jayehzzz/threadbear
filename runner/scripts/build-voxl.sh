#!/bin/bash
# Builds the Voxl that runner screens use (experiment runnerScreens,
# runner/src/screen.ts): voxl-server from crates.io at VOXL_VERSION, for Apple
# silicon, with x264 and Opus linked in, so the one file runs on a Mac with no
# Homebrew. Needs Rust and Homebrew's x264, opus and pkgconf (run it on Tinker
# Desk: `~/.local/bin/heavy`). It prints the tarball and its SHA-256, which go
# in a GitHub release named voxl/<version> and in screen.ts's VOXL_BUILD.
#
#   runner/scripts/build-voxl.sh [out dir]
set -euo pipefail
VOXL_VERSION=0.4.1
OUT="${1:-$PWD/voxl-build}"
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
export PKG_CONFIG_ALL_STATIC=1
# The oldest macOS it runs on. ScreenCaptureKit's display capture is 12.3+,
# and Voxl asks for 14.
export MACOSX_DEPLOYMENT_TARGET=14.0
rm -rf "$OUT" && mkdir -p "$OUT"
cargo install --locked --quiet --root "$OUT/root" --version "$VOXL_VERSION" voxl-server
BIN="$OUT/root/bin/voxl"
# Only the system's libraries: anything from /opt/homebrew would be missing
# on a Mac without it.
if otool -L "$BIN" | tail -n +2 | grep -v -E '^\s+/(System/Library|usr/lib)/'; then
  echo "voxl links something outside the system's libraries" >&2
  exit 1
fi
NAME="voxl-$VOXL_VERSION-macos-arm64"
mkdir -p "$OUT/$NAME" && cp "$BIN" "$OUT/$NAME/voxl"
tar -C "$OUT" -czf "$OUT/$NAME.tar.gz" "$NAME"
shasum -a 256 "$OUT/$NAME.tar.gz"
