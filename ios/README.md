# Threadbear for iPhone

The phone side of Threadbear: the inbox, a thread's last messages, replies
(typed, with photos taken or chosen), approvals, questions and secrets
(sealed to the runner's key before they leave the phone, so the mirror only
carries ciphertext: `ThreadbearKit/.../Secrets.swift`), Hibernate and the Den, new
threads, sharing a thread by link (`ShareThreadSheet.swift`, `ThreadSharing`) and push. It reads the Convex mirror the runner writes
(`docs/convex-backend.md`, `convex/phone.ts`) and never talks to the runner
directly, so it works with the Mac asleep: whatever you send waits in
`commands` until the runner is back.

- `ThreadbearKit/`: the rows, the inbox order (same rules as the Mac
  sidebar), the Convex transport, a `FakeBackend` with sample data. `swift
  test` runs on the Mac, and `./check.sh` runs it whenever `ios/` changed.
  It also builds the app itself for the simulator (`iphone app build`:
  arm64, unsigned, no simulator booted) whenever something the app compiles
  changed, `--quick` and so `tb land` included, so a Swift error in
  `Threadbear/` stops a landing.
- Every mic tap goes through `Threadbear/MicTap.swift`, which waits for the
  mic's format to settle (a tap too early crashed dictation);
  `MicTapTests` fails on an `installTap` anywhere else.
- The rows look like the Mac sidebar's (`Threadbear/Look.swift`): the
  project's tile with its picture (from `phone:projects`, backend API 5,
  fetched once and kept in `ProjectPictures`), its symbol or first
  letter, a second tile's edge behind it for a thread in two projects, the
  unread dot or done tick in the gutter, the status in the Mac's colours
  (accent while working, orange for Needs you, red for Failed) and the
  same section headings. The accent is the system blue the Mac's accent
  is.
- The mic on new threads and replies (`Threadbear/Dictation.swift`,
  `DictateButton.swift`) uses Apple's speech
  recognition or Whisper, asked on the first tap (Settings › Dictation
  after). Whisper is whisper.cpp's prebuilt framework (`WhisperBinary/`,
  the release Voice Type on the Mac runs) with large-v3-turbo q8_0, an
  874 MB background download into Application Support
  (`Threadbear/Whisper/`), on the GPU. It records while listening and types
  it all out on stop; Apple's fills in until the download's done. Whisper gets a
  word list as its prompt, as Voice Type does ("Convex, Claude."):
  `DictationWords` has defaults, Settings › Dictation › Words edits them,
  and `-ThreadbearAddWords "A, B"` at launch adds some. What Whisper makes
  up over a pause before the mic's tapped off ("Thank you.", "Okay.") is
  dropped, as Voice Type does (`ThreadbearKit/.../MadeUpWords.swift`). Debug builds take `-WhisperTestWAV
  <path>` to transcribe a file at launch and print it (the simulator runs
  it on the CPU, as its Metal can't map the model: about 50 s a clip).
- `Threadbear/`: the SwiftUI app. iOS 18, so the XS Max runs it too.
- `scripts/sim-shots.sh [dir] [--dark]`: screenshots on sample data in the
  simulator (`-ThreadbearFake`, `-ThreadbearOpen <threadId>`,
  `-ThreadbearCompose <text>`, `-ThreadbearSearch <text>`, `-ThreadbearTaskWorkspace` for the Tasks button in the Inbox, with `-ThreadbearInboxTasks` for tasks listed over its threads ("tasks-in-inbox"), `-ThreadbearTasks` for the Tasks page open on its sample tasks ("tasks"), with `-ThreadbearTasksLayout list|board|month` for that layout ("tasks-board", "tasks-month"), `-ThreadbearTasksUndated` for the Month's no due date list open ("tasks-month-undated"), `-ThreadbearTasksFilter <chip>` (`pressing`, `project:<id>`...) for a view chip, `-ThreadbearTaskOpen <taskId>` for that task open ("task-open"), with `-ThreadbearTaskStatusMenu` for its status menu ("task-status"), `-ThreadbearLibrarian` for its Ask librarian box ("task-librarian"), with `-ThreadbearLibrarianAsk <words>` for that asked in it, and `-ThreadbearTaskDue <taskId>` for its Due sheet ("task-due"), `-ThreadbearLong` for a very long thread, "long", `-ThreadbearSecret` for one waiting on a secret card, "secret", `-ThreadbearNotes` for one with each kind of note pill, "notes", and one hibernating whose note has Wake now, "nap" (`-ThreadbearNotesOpen` starts them open, "notes-wake"), `-ThreadbearDone` for a finished turn with three follow-ups ("thread/done"), `-ThreadbearCode` for replies with sql, ts, bash, diff, python, yaml and untagged code blocks, coloured by language (`CodeHighlighter`), "code", `-ThreadbearShortInbox` for one row in the inbox and one of each put away, `-ThreadbearEmptyInbox` for none, `-ThreadbearFinishSoon` for the running thread's turn to end after 14 s, `-ThreadbearNewReply <text> -ThreadbearNewTurn <seconds>` for what a new thread's first turn says and how long it works (for filming one), `-ThreadbearRunnersAwake` with `-ThreadbearRunners` for the MacBook Pro online too, `-ThreadbearClip <text>` to play starting a thread with it (New thread, the words typing in, Start), printing `CLIP <step> <time>` for each step, `-ThreadbearManyThreads` for a long inbox with more starred and running too, `-ThreadbearScrollTo <threadId>` to start with the inbox scrolled to that row (with `-foldedSections "(hibernating,archived)"` for Running open: the headings sticking), `-ThreadbearSlowAnswers` for answers to cards to take 3 s to land, `-ThreadbearRefuseAnswers` for them then to be refused, `-ThreadbearShare` with `-ThreadbearOpen` for that thread shared and its share sheet open, "share", `-ThreadbearProject <projectId>` for a project's sheet open, "project", `-ThreadbearSaveTask` with `-ThreadbearOpen a4 -ThreadbearTaskWorkspace` for Save as task's sheet open on the Done card's first follow-up, "save-task", and `-ThreadbearSavedTask` for it saved, "saved-task", `-ThreadbearDoneMenu` with `-ThreadbearDone -ThreadbearOpen darkmode` for the first follow-up's ⋯ menu open, "done-menu" (debug builds only), and `-ThreadbearDoneStates` for its rows ticked, asked about and started in a new thread, "done-states", `-ThreadbearNewTask` for New › New task's sheet open, with `-ThreadbearNewTaskText <text>` in its box, "new-task"), on a 6.9" iPhone, so they're App Store sized.
- `scripts/sim.sh [boot|stop]`: this worktree's own simulator, for
  `sim-shots.sh` and any repro of your own. It prints the id; use that
  rather than picking a simulator from `simctl list`, which may be another
  thread's (on 1 Nov one thread installed over another's repro and shut it
  down, and nothing said so), and `stop` it when you're done. It refuses to
  boot a third.
- `appstore/` and `scripts/appstore-*`: the App Store listing and release,
  in `appstore/RELEASE.md`.
- `scripts/install-phone.sh`: build, install over wifi, launch. After
  landing an `ios/` change, an agent in Mike's copy tries to install it on
  his phone itself, without asking, so he always has the latest. It's the
  only way his phone gets builds: no TestFlight (Mike, 22 Nov: a nightly
  TestFlight build replaced an agent's install and confused things):
  `taskpolicy -b ios/scripts/install-phone.sh` from the landed commit. It
  takes ten minutes or more, so run it in the background, and don't
  `tb land` or rebase while it builds: files changing under the compile
  broke the first try. Say in the reply that it's installed, or why it
  couldn't be (the phone off the wifi, asleep, or needing a restart for
  "cryptexd"). "Unable to launch ... could not be unlocked" at the end is
  fine: it's installed, just not opened. That's his own phone only:
  uploading to App Store Connect still needs him to ask.
- The app icon (`Assets.xcassets/AppIcon.appiconset/icon-1024.png`) is a copy of
  `shared/icons/threadbear.png`, the one icon every app uses: change that and copy it here.

## The demo

"Look around with sample threads", at the bottom of the pair screen, runs
the app on `FakeBackend`'s made-up threads, on the phone only. It's how App
Review sees the app working without a token into anyone's deployment, so
the sample data must never name Mike's own projects or machines
(`sampleDataHasNothingPersonal`). In Settings, "Leave the demo" takes you back to pairing. It isn't remembered across launches.

## Pairing

The phone carries a phone token (`convex/tokens.ts`), never the runner key.
The Mac app pairs it: Settings › Phone & browser › "Show the code" shows
the pairing QR code, which holds no token (Daybreak finding 127, 15 Nov
2026). It's `TBPAIR1_` and the base64url of
`url=<https://….convex.cloud>&code=<tbp_…>&key=<runnerId>:<key>`: not a
link, so no app can claim it, with a code that works once for ten minutes.
Scan the code (`PairView`) reads it and trades the code for a token with
`tokens:claim` (docs/protocol/moves.md "Devices"). The `key` is the runner's
secret-box key, without which the phone pairs but won't answer secret
cards (docs/protocol/threads.md, "Trusting the key"). The same tab lists paired
phones with Revoke.

By hand, `swift ios/scripts/pair-qr.swift` makes a code with `npx convex
run tokens:issueCode` and draws it the same way, never printing it or
leaving the image on disk. Scan it with the app's Scan the code, or paste
it ("Paste a pairing code"). The app never takes an older
`threadbear://pair?url=…&token=…` link, from anywhere: any app can register
the threadbear scheme, so that token may have reached another app first.
Never route a pairing token through the Mac clipboard. The app checks the token with `phone:me` before
keeping it, in the Keychain keyed by deployment. Debug builds also take
`http://127.0.0.1:3210`, the local `npx convex dev` backend, for the
simulator.

## Push

`phone:registerDevice` with the APNs token. Builds from `install-phone.sh`
are development-signed, so they're `sandbox`; App Store builds (Release,
`THREADBEAR_APS_ENVIRONMENT = production`) are `production`. In 1.0 the
pushes come straight from the paired deployment with Mike's key
(`convex/push.ts`); the relay in docs/setup-and-updates.md 2.4 is later. Tapping a notification opens
its `threadId`.
