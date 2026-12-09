---
id: runnerScreens
name: Runner screens
title: Runner screens: a Screen switch on each Mac in the Runners panel shares its screen, opened in your browser
added: 2026-12-08
on: false
reminder: b28ac48b
---

## What it does

Each Mac runner in the Runners panel gets a Screen switch. Switched on, Threadbear sets that Mac's screen up by itself: it downloads [Voxl](https://github.com/tembo/voxl) (a pinned build, checked against its SHA-256) into `~/Applications/Threadbear Screen.app`, makes the screen a password, runs Voxl from a LaunchAgent and puts it on your tailnet with `tailscale serve`, so only your own devices reach it. Open a runner's card in the Runners panel: its Screen section has a "Share its screen" switch and a line saying how it's going (Setting up; macOS hasn't let it see the screen yet; View only: macOS hasn't let it click or type yet; or why it failed). Once it's on, the screen icon on the runner's header, or "<name>'s screen" in Open Anything (⌘K, type "screen" or the runner's name), opens it in your browser already signed in.

macOS makes a person allow Screen Recording (and Accessibility, for clicks and keys) once. On the Mac you're at, "Turn on permission" opens System Settings on that pane. For another Mac, it starts and opens a thread here whose agent turns the switches on over a headless VNC connection to that Mac, asking you for its login password with ask_secret; Screen Sharing has to be on there (System Settings > General > Sharing). Switched off, the screen comes off the tailnet and stops; the app and its password stay, so macOS's permission does too.

Tailscale has to be running on that Mac, and it has to be Apple silicon.

You can still give a runner a screen address of your own in this Mac's `runner.json`, keyed by the runner's name or id; it wins over the one Threadbear sets up:

```json
"screens": { "studio": "https://studio.example.ts.net:6901/" }
```

Only https addresses, or http on this Mac (`localhost`, `127.0.0.1`), are used. An address can carry the screen's sign-in (Voxl's `?token=`); it stays in this Mac's `runner.json` and the browser's history, never goes to the backend, and is left off the runners list threads can read: only the app's open button gets it whole.

## Lives in

`runner/src/screen.ts`: `ScreenManager` sets the screen up and takes it down on the Mac it runs on, from `screen` in its runner.json (`{ on, port? }`, port 6901 by default), and reads its state from Voxl's log; `ScreenRpc` is the `screen.set`, `screen.open` and `screen.approve` RPCs (wired in `main.ts`, refused to threads in `rpc-gate.ts`), with `approvePrompt` the approve thread's brief. Another runner is reached through the `screen.set` and `screen.token` relay calls (`relay.ts`, the target side in `sync.ts`, `CALLS` in `convex/relay.ts`), and its state comes in its heartbeat (`screen`, backend API 132, its `port` from 133: `convex/sync.ts` `screenOf`, `runners.screen` in `convex/schema.ts`). `runner/scripts/build-voxl.sh` builds the Voxl it downloads; `VOXL_BUILD` pins it. `runner/src/runner-screens.ts` adds the hand-written `screenUrl` to `runners.list` (`withScreens` in `Scheduler.runners`, `runner/src/schedules.ts`, which adds `screen` too), from `screens` in runner.json (`RunnerJson`, `runner/src/config.ts`). The app's Screen section on a runner's card (`desktop/core/src/runners.rs`, `desktop/gpui/src/runners_panel.rs`, calling `screen.set`, `screen.open` and `screen.approve`; the mock runner's in `mock-runner/server.mjs`), its `RunnerInfo.screen_url` and `screen` (`desktop/core/src/remote.rs`) and the icon in `render_runner_header` (`desktop/gpui/src/runners_panel.rs`), which opens it through `screen.open` and `open_gate::open_web`, and `Page::Screen` in Open Anything (`desktop/core/src/open_anything.rs`, `anything_pages` and `open_anything_page` in `desktop/gpui/src/open_anything.rs`). `features/runners.feature` and `features/open-anything.feature` try them. Tests: `runner/test/unit/screen.test.ts`, and the screen tests in `schedules.test.ts`, `sync.test.ts`, `backend-limits.test.ts` and `thread-keys.test.ts`.

## Taking it out

Switch every runner's Screen off first (that takes each one's LaunchAgent and `tailscale serve` port away). Then delete this file, `screen.ts` and its test, `runner-screens.ts`, `screen` and `screens` in `RunnerJson`, the `screens` option and `withScreens` calls in `schedules.ts` and their tests in `schedules.test.ts`, the screen wiring in `main.ts`, the `screen.*` line in `rpc-gate.ts`, `screenSet`/`screenToken` in `relay.ts` and `sync.ts` (and the heartbeat's `screen`), `screen.set` and `screen.token` in `convex/relay.ts` `CALLS`, `build-voxl.sh`, `screenUrl`, `screen` and `RunnerScreen` in `docs/protocol/types.md`, the three RPCs in `docs/protocol/connection.md` and "A runner's screen" in `docs/protocol/runners.md`, `screen_url` and `screen` in `remote.rs`, the Screen section in `runners.rs` and `runners_panel.rs`, the screen RPCs in `mock-runner/server.mjs`, the icon in `runners_panel.rs`, `Page::Screen` in both `open_anything.rs`, and their scenarios. The backend's `screen` field (heartbeat, runners row) can stay, as older runners may send it. On each Mac, `~/Applications/Threadbear Screen.app`, `<data dir>/screen/` and `<data dir>/secrets/screen-password` and `screen-voxl.sha256` can be deleted by hand.
