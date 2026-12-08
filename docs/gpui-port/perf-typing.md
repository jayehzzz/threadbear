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

## Frames that queue (4 Dec)

ADEMark's run of 1 Dec, on a rented M4: p50 49 ms, p95 69, 9th of 12 (T3
Code 47.9 at the 95th, Traycer 50.1, Synara 50.9, Zeron 59.3).

The window's layer had `displaySyncEnabled` on (CAMetalLayer's default): a
frame presented waits for the display's next refresh behind any frame
already waiting. While a reply streams every tick draws, so once one frame
missed its refresh there was always one waiting, and each frame after it,
a typed letter's too, showed a refresh late. Off, a frame replaces any not
yet on screen and shows at the next composite. That took a refresh off the
median, idle as well as streaming.

But queueing is also what keeps a scroll or an animation smooth when a frame
is late: off, a late frame and the one after it can land in the same
composite, so one picture shows twice and the next is skipped, which would
come up most on a 120 Hz screen, where frames have half the time (Codex and
Gemini Neon both raised it). So frames only stop queueing for a second after
a key is pressed (`frames_queue` in gpui-pre-macos's window.rs, `typed`,
not a held key's repeats, which scroll), and never in full screen, native or
simple, where the layer can go to the display directly and could tear.
Scrolling, streaming and animating with no key pressed present as before.

Tinker Desk, three rounds of each turn about (medians of the rounds' p50 /
p95, ms):

| | Idle | Five streaming |
|---|---|---|
| Frames queue (main) | 50 / 64 | 56 / 74 |
| Off for a second after a key (landed) | 33 / 44 | 35 / 58 |
| Off always outside full screen | 34 / 44 | 37 / 58 |

Tried and dropped: a key drawing its own frame even while ticks draw (with
frames queued it was worse, 58 to 60 / 82; with them off it gained a
millisecond or two, but doubled the draws and could wait on Metal for a
drawable on the main thread); delaying the tick. Still open:

- Streaming, the 95th percentile sits at 58 in every round now (main's
  rounds were 59 to 74): the slowest keys are the ones that arrive while a
  frame is being drawn, wait for it, then for the next tick.
- The first key after more than a second without one may still wait behind
  a frame already queued; whether Metal drops it when the setting changes
  isn't documented (in these rounds the first key streaming took 57 to 67
  ms, main's 58 to 70). Text that comes without a key (dictation, a click in an
  input method's candidates) presents as before.

`features/tools/typing-perf.ts` now writes each key's times
(`TYPING_PERF_JSON`, `perKey`). A check that scrolling looks the same on the
glass (ScreenCaptureKit counting repeated pictures during flings) was tried
and didn't work yet: it saw the strip change only 11 times in 32 flings, so
it isn't in the repo; scrolling with no key pressed presents exactly as
before.

## A scroll after a key (5 Dec)

ADEMark's run of 4 Dec on a rented M4 (tb-A-6) had typing at p50 25 ms,
p95 44 (1st of 12), but its long-thread scroll (A11: 20 wheel events at 60
Hz, up a 2,000-message thread, a fifth of a second after opening it from
Open Anything) went from no frame gaps over 33 ms to 2 or 3 in each of 5
scrolls, the longest 39 to 61 ms. The scroll started inside the second after
the palette's keys, so its frames didn't queue, and on the glass they came 5,
39, 21, 7 ms apart for about a second. Reverting the change above gave 0 gaps
in 5 again (longest 18 to 27 ms) and typing back to p95 66.

So a new scroll (wheel or trackpad, in `handle_view_event`) or a mouse press
(a scrollbar's drag starts with one) now ends the second after a key at
once, and its frames queue. Not the rest of a scroll already going when the
key came: a fling's momentum, or a smooth-scrolling wheel's coast (phase-less
wheel packets, so a smooth wheel counts only when it starts again after 100
ms without one or turns the other way; a notched wheel always counts), and not a trackpad packet that moves nothing (fingers
resting). Page Up and Page Down end the second too. Codex and Gemini Neon
each found some of these. Left as they are: a wheel at the end of a thread,
which moves nothing but still ends the second, and a coast whose packets
come more than 100 ms apart (a busy main thread, a coast's last slow
packets), which can end it while typing, and a click in the same refresh as a key,
before the key's frame is drawn. Same Mac, 5 scrolls: gaps 2, 4, 0, 1, 1 (longest 31
to 61 ms), typing p50 27 / p95 40. Most scrolls still have one late frame
near their start, about where the layer goes back to waiting for the
refresh, but the rounds with 2 and 4 gaps had a few uneven frames after it
too, so that's a guess, not measured. Turning sync on as the scroll event
arrives rather than at the next draw made no difference (2, 1, 1, 0, 2).
It's only for a scroll begun within a second of a key.

## Return, Escape and shortcuts aren't typing (5 Dec)

What the late frame was, measured with a frame log on the same rented M4
(each frame's commit time and Metal's `presentedTime`, on ADEMark's clock):
not queueing, a frame reached the glass 6 to 8 ms after it was committed;
queueing, about 23 ms once settled, but the first frames after the layer went
back to queueing mid-motion took 34 to 66 ms, with the pipeline full behind
them. A11 opens the long thread with Open Anything's Return, the thread's
opening draws at every tick for about 170 ms, and the scroll starts about 200
ms after Return, inside the second: so the scroll's first queued frame showed
40 to 60 ms after the picture before it, the gap over 33 ms at most scrolls'
start. Any switch back to queueing while something moves leaves a hole like
that; switching while nothing moves leaves none.

So Return or Enter (not Shift- or Option-Return, a new line), Escape, F1 to
F35 and Command shortcuts now end the second instead of starting it
(`ends_typing`, beside Page Up and Page Down): they send a reply, open or
close something, or run a command, and what follows is a thread opening or a
reply going out, often then scrolled, not more letters. Command's text edits
(Delete, the arrows, Select All, Copy, Cut, Paste, Undo, with Shift selecting
and Redo, and ⌥⇧⌘V Paste and Match Style) stay typing; otherwise with Option
or Control too, Command is a shortcut (⌥⌘↓, the next thread). While an input
method composes, every key but a Command one stays typing (Return, Escape,
the function and page keys choose, drop or convert a word). The key is classified once, in `handle_key_event`, from
GPUI's parsed keystroke, after a key equivalent's second copy is dropped; a
key for a native view holding the keyboard (a web panel's page) can end the
second but never starts it. Return still ends it where it doesn't send or
open (a new line in the schedule message box, accepting a slash command, the
terminal), Shift- and Option-Return still start it in Open Anything, which
opens on them too, ⌘Z starts it when it reopens an archived thread rather
than undoing an edit, and ⌘[ and ⌘] still end it where they indent (an editor, with
Back and Forward unbound): while replies stream, that's one switch back to
queueing, as the second's end always was. The other way, plain Down in the
focused thread list opens the next thread and starts the second, so a scroll
straight after it can still have the gap; telling that apart needs the app
to say when a key opened something, which the platform layer can't see. Their own frame queues too, about a refresh
slower than in the second (opening a thread from Open Anything, A11's open,
went from about 31 to 49 ms; ADEMark's next best is 77).

Same Mac, 5 scrolls a run, and typing while five agents stream:

| | A11 gaps, each run | A8 p50 / p95, each run |
|---|---|---|
| Main (a scroll ends the second) | 1,1,2,0,1 / 0,1,1,1,0 / 2,0,1,2,2 | 25 / 43, 27 / 40, 28 / 46 |
| Return, Escape, shortcuts end it | 0,0,0,1,0 / 0,1,0,0,1 / 0,0,0,1,0 / 1,0,0,0,0 | 26 / 42, 28 / 49, 28 / 45, 28 / 50 |

The gaps left are single 33 ms intervals in the middle or end of a scroll,
not its start. The one looked at in the frame log was a frame the app drew
and presented on time that the capture saw as unchanged (two wheel events
landing in one frame); frames always queueing had one in 5 too. A8's p95
moves 40 to 50 between runs of the same build, so the change leaves typing
where it was (it touches no letter key).

Tried and dropped:

- Always queueing, skipping a tick while two frames wait to be shown, so no
  backlog builds (Gemini Neon's idea): scrolls 0,0,0,0,1, but typing p50 49 /
  p95 58, since a queued frame takes about 23 ms to the glass however short
  the queue.
- Only a key's own frame not queueing: scrolls 0 in 5 and p95 44, but each
  key's frame then waits behind the streaming frames already queued (p50 34),
  and the layer switching back after every key stalled the streaming replies
  about once a key (32 stalls in A8's 60 keys, against 1).
- Ending the second at the first tick that draws nothing: streams have such
  ticks between words, so it switched back often (p95 53, stalls).
- Starting the second only for a key while the window draws at every tick:
  Open Anything's keys come while the thread list draws, so no change.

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
