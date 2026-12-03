# Cross-platform UI stories

`catalog.json` is the declarative list of core Threadbear screens and states
used to capture real screenshots across platforms and view them side by side.

All captures are opt-in dev commands. Nothing here runs in `./check.sh` or CI,
and generated PNGs, baselines and manifests go into the git-ignored `.stories/`
folder so repositories and forks stay small.

## Quick start

```bash
# Capture both Mac (GPUI) and iPhone (SwiftUI) in dark + light mode
node scripts/stories/capture.mjs

# Capture a single platform or subset of stories
node scripts/stories/capture-desktop.mjs --themes dark
node scripts/stories/capture-desktop.mjs --story thread/
node scripts/stories/capture-ios.mjs --themes dark,light

# Open the side-by-side viewer
node scripts/stories/serve.mjs
```

## Baselines and visual diffs

Save the current captures as a local baseline in `.stories/baseline/`:

```bash
node scripts/stories/capture.mjs --save-baseline
```

Subsequent captures compare each PNG's SHA-256 hash against the saved baseline
and mark changed shots in `.stories/manifest.json`. The viewer offers a
draggable before/after curtain and pixel-difference overlay for any changed shot.

## How each platform captures

- **Mac (`desktop`):** Drives the headless GPUI build through
  `desktop/scripts/dev-app.sh --mock` (using `mock-runner/fixtures/`), so it
  never touches your real data folder or pulls a window over your screen. If
  `runner.json` configures a Mac in `updateBuildHosts`, builds offload there
  automatically.
- **iPhone (`ios`):** Builds the Debug simulator app and runs `FakeBackend`
  launch flags on the worktree's simulator (`ios/scripts/sim.sh`). If
  `runner.json` has a Mac in `updateBuildHosts` (or `--host <ssh-host>` is
  given), the Xcode build and simulator run offload there and PNGs copy back to
  `.stories/shots/ios/`; pass `--local` to run on this Mac instead. The bundle
  ID is read from `ios/Threadbear.xcodeproj/project.pbxproj`, so forks work
  without editing scripts.
- **Android (`android`) & Web (`web`):** Listed in `catalog.json` as `planned`
  (or `unsupported` where intentionally omitted, such as `thread/secret` on web)
  so gaps stay visible until their capture scripts plug into
  `mergePlatformCaptures`.
