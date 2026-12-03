# How a slice of the GPUI port gets done

The plan is [../gpui-port.md](../gpui-port.md). A slice is a small piece of what
the Swift Mac app did, done in the GPUI app and proved to be the same. The Swift
app was deleted on 2 Dec 2026: read its code from git history
(`git show f948d0152:app/...`), and run nothing of it.

## The method

1. **Find what it should do.** The rows in [features.md](features.md) for your
   area say what exists and which Swift files it was in. Read that Swift from git
   history. The Swift app was the definition of right.
2. **Write the scenario first**, in `features/` (`features/README.md` says how:
   one `.feature` per area, its steps in `steps/<name>.steps.ts`, each scenario
   tagged with its features.md id, and `node verify-pairing.mjs` passing). Write
   behaviour someone would notice, not implementation. Scenarios assert on what's
   drawn.
3. **Build it in `desktop/`.** The app's `automation` commands and `dump` kept the
   Swift app's names. A new command goes in `desktop/gpui/src/automation.rs`.
4. **Pass it on the GPUI app**, on Linux (`cloud`) and on a real Mac (Tinker Desk).
5. **Check the pictures.** `features/tools/shot.ts` saves the app's window
   (`TB_APPEARANCE=dark` or `light`). Match the layout the Swift app had (its old
   screenshots and code are in git history; `features/tools/compare.ts`, which put
   both apps side by side, went with it): spacing, sizes, colours (from
   `desktop/gpui/src/style.rs`, which holds the Swift values; add to it rather than
   typing numbers). A GPUI row that only reads the same isn't done.
6. **Log it** in `LOG.md`: what changed, files, what's left, and a
   `Verification:` line that names a spec run or a screenshot. A slice with no
   runtime check doesn't count.

Commit each slice on its own, with passing specs. Keep `cargo test -p
threadbear-core` and the specs green.

## Where things run

Rust builds and spec runs never go on Mike's M5.

```bash
desktop/scripts/remote.sh cloud -- bash -c 'cd desktop && cargo build -p threadbear-gpui --features automation 2>&1 | tail -5'
desktop/scripts/remote.sh cloud -- bash -c 'cd features && TB_APP=gpui TB_TAGS="@sidebar.search" node_modules/.bin/cucumber-js 2>&1 | tail -30'
desktop/scripts/remote.sh tinker-desk -- bash -c 'cd desktop && cargo build -p threadbear-gpui --features automation 2>&1 | tail -5'
desktop/scripts/remote.sh tinker-desk --desk -- bash -c 'cd features && TB_APP=gpui node_modules/.bin/cucumber-js 2>&1 | tail -30'
```

- `threadbear-core` is small: `cargo test -p threadbear-core` in `desktop/` is fine
  on this Mac with `taskpolicy -b` (`$HOME/.cargo/bin` on the PATH).
- macOS has no `timeout` command. Never use `npx` for cucumber (it fetches a
  package of that name if ours is missing).
- Never `pkill` or `killall` on these machines: other threads' work runs there.
  Stop what you started by its pid.
- Pictures from Tinker Desk: `TB_APP=gpui node features/tools/shot.ts "<thread
  title>" "$TMPDIR/out.png"` through `--desk`, then `scp` it back (its TMPDIR
  there is `~/.cache/threadbear-check/gpui/tmp`). Dark mode unless told otherwise.
  Delete pictures when done unless they're evidence for the log.

## How it has to look and behave

From AGENTS.md, and Mike's standing rules:

- UI copy: plain words, no eyebrow or kicker labels, no em dashes.
- Every control gets a tooltip.
- Every click shows something at once: an optimistic change, or a spinner with
  the control disabled until the work lands. Never a button that looks idle while
  it waits and can be pressed twice.
- Comments say why, especially for anything unusual. Name the Swift type or
  function a piece of Rust ports.
- The automation commands are compiled only with the `automation` feature, never
  into a release.
- Don't add a dependency without a good reason, and pin it exactly.
