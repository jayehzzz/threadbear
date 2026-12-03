# Typing while threads stream: key to glass

ADEMark (ademark.dev, a public benchmark of agent desktop apps) times
"typing lag" (A8): five threads streaming replies (a replay server, 80
tokens a second in 50 ms chunks), the first of them open, and 60 letters
typed into its box one every 250 ms give or take a fifth, each timed from
the key to its letter on the screen by screen capture. The score is the 95th
percentile. Threadbear got 75 ms on a rented M2, 11th of 13; the best was 48
ms (T3 Code), Claude Code in a bare terminal 79 ms.

## Measuring it

`features/tools/typing-perf.ts` does the same on Tinker Desk's M2 (a 60 Hz
screen) against the mock: five new threads, each opened in turn (so four
stay loaded and subscribed behind the first), each streaming a reply with
tool calls at 30 chunks a second (the most the runner sends a thread), the
first open, 60 real keys through the window server at ADEMark's pace, into
a 1600 x 880 window. `key-glass.swift` posts the keys and watches a strip of
the screen over the box's line of words with ScreenCaptureKit, counting a
key seen when the strip shows something it hadn't in the 1.2 s before it
(in at least 3 columns), as ADEMark does, so the caret's blink doesn't
count. The app's own input probe adds when each key was handled and when the
frame after it was handed to Metal. A round with nothing streaming comes
first. Builds compare by running it on each in turn (`TB_GPUI_BIN`).

## What a key waited for

On main (059f37a6e), streaming, across the rounds:

| | ms |
|---|---|
| Key posted to handled | 4 to 6 |
| Key posted to its frame handed to Metal | 18 to 21 |
| Key posted to the glass | 61 to 66 (95%: 70 to 73) |

The app's own work was small: 4 to 7 ms a frame, the main thread busy about
40% of the time with five streams (410 ms of CPU a second, 54 frames a
second). Nothing streaming, the glass was the same (64 ms). So most of the
wait was after the frame was handed over: about 44 ms, close to three
refreshes.

The window drew from a `CAMetalDisplayLink` (gpui-pre's choice on macOS 14
and later), which hands out each frame's drawable for a presentation two
refreshes ahead (`preferredFrameLatency`, 2 by default). Setting it to 1
made no difference (p50 64, p95 69 to 92). gpui-pre's older path, a
`CVDisplayLink` tick drawing into the layer's `nextDrawable` and presenting
as soon as it's done, was a refresh sooner in every round. A view's own
`CADisplayLink` (macOS 14's `-[NSView displayLinkWithTarget:selector:]`,
Gemini Neon's suggestion) drew the same way, but AppKit held each key back
about 10 ms before handing it over (handled 11 to 15 ms after it was posted,
against 4 to 6 on the other two), which took most of the gain away.

| Build, two rounds each | Idle, p50 / p95 | Streaming, p50 / p95 |
|---|---|---|
| main (CAMetalDisplayLink) | 64 / 75 to 86 | 63 to 65 / 70 to 73 |
| preferredFrameLatency 1 | 64 / 69 to 71 | 64 / 70 to 92 |
| CVDisplayLink | 46 to 51 / 61 | 50 to 53 / 59 to 66 |
| View CADisplayLink | 44 to 48 / 51 to 69 | 53 to 57 / 68 |

## The change

`desktop/vendor/gpui-pre-macos` (desktop/Cargo.toml lists the patch):

- Every window draws from the `CVDisplayLink` registry, on every macOS.
- It stays idle when idle: a tick that draws nothing pauses the window's
  subscription (`Ticks` in display_link.rs), GPUI's frame waker resumes it,
  and a display whose windows are all paused stops its link, so neither the
  main thread nor the link's own thread wakes for an idle window, as the
  Metal link paused itself before. Upstream's `CVDisplayLink` path ran
  forever while a window was on screen.
- A key that changed something (it woke the window while it was handled)
  draws its frame at once, rather than at the next tick up to a refresh
  later (`draw_after_key` in window.rs, for keys AppKit hands over as key
  equivalents too), at most once a refresh, and only when the last tick drew
  nothing. A frame drawn between ticks that draw (a reply streaming in)
  joined the screen's queue behind the tick's, and every frame after it
  showed a refresh later:

| Key frames, two rounds each | Idle, p50 / p95 | Streaming, p50 / p95 |
|---|---|---|
| None | 51 to 53 / 68 to 70 | 50 to 53 / 60 to 66 |
| Always | 40 to 41 / 51 to 53 | 58 to 60 / 82 |
| Unless the last two ticks both drew, three rounds | 40 to 47 / 61 to 63 | 51 to 58 / 69 to 86 |

Codex (gpt-6.1-sol) and Gemini (gemini-4-neon) each reviewed it twice,
trying to break it. What held up and was fixed: a start CoreVideo refuses
now retries every 100 ms (once per display), where it had left a window
with no ticks and no way to get them; starting a running link and stopping
a stopped one aren't failures; a key's frame needs the key itself to have
woken the window, not a wake left from the last tick; a key handled across a
nested run loop can't leave the next key waiting.

## After

Main against the change, three rounds each turn about, 1 Dec. Tinker Desk
was busy in two of main's rounds (its 95th percentiles of 88 and 109 ms);
its quiet round is in brackets.

| | Main, p50 | Main, p95 | Change, p50 | Change, p95 |
|---|---|---|---|---|
| Nothing streaming | 64 to 66 | 76 to 109 (71) | 40 to 42 | 58 to 64 |
| Five streaming, typing into one | 65 to 66 | 73 to 88 (73) | 50 to 54 | 60 to 72 |

Over every round of the work, streaming: main 63 to 66 ms at the median and
70 to 77 at the 95th percentile when the host was quiet (14 rounds); the
CVDisplayLink builds with the landed key frames or none, 50 to 56 and 60 to
72 (9 rounds). ADEMark's 75 ms (an M2 too) should
come down by about the same 8 to 12 ms.

Settled idle (a long thread open, nothing moving, 10 s after 13 s to settle,
three rounds each), unchanged: main 4.9 to 5.3 interrupt wakeups a second
and 0.51 to 0.53% of a core, the change 4.8 to 4.9 and 0.39 to 0.55%, 0.1
frames a second both.

## What's left

- The main thread is about 40% busy with five streams, and a key that
  arrives mid-frame waits for it (handled 6 ms after posting at the median,
  15 at the 95th, against 4 and 11 idle). The frames are the open thread's
  transcript and box drawn again for each flush and each step of the words'
  fade, 54 a second.
- From the frame handed over to the glass is still about two refreshes,
  which is the window server's compositing, not the app.
- Ticks come through the main dispatch queue, which a modal run loop
  entered from a main-queue block (the quit prompt's `runModal` from a
  foreground task) doesn't drain, so the window behind such a prompt doesn't
  animate until it closes (Codex's review; GPUI's own tasks wait the same
  way there). The Metal link was a run loop source and kept going.
