# The quilt: achievements

Part of the [protocol](../protocol.md). Experiment `quilt`
(`runner/src/experiments/quilt.md`). The runner works out which squares are
earned and keeps them for good; the desktop app draws them
(`desktop/core/src/quilt.rs`, `desktop/gpui/src/quilt.rs`). Mike picked the
quilt from three designs on 22 Dec 2026. The iPhone, Android and website
don't have it.

## `quilt.get`

Params: `{ threads?: number }`, how many threads the app counts across every
runner, samples left out. This runner only holds its own, so the thread-count
squares go by the highest number it has ever been given or counted.

Answers `{ on: false }` while the experiment is off, otherwise a **Quilt**:

```json
{
  "on": true,
  "squares": [
    { "id": "threadbear.threads-100", "at": "2026-10-27T02:11:09.000Z", "shownAt": "…", "seenAt": "…" },
    { "id": "threadbear.threads-10000", "progress": { "have": 5000, "of": 10000 } }
  ],
  "stats": { "threads": 5000, "daysInARow": 58, "mostInADay": 120, "agents": 5 }
}
```

- `squares`: every square this runner knows, in the quilt's order. `at` is
  when it was earned, and is absent until then. `progress` only on one that
  counts towards a number and isn't earned.
- An app skips an id it doesn't know, and shows one it knows but isn't sent as
  not earned. Ids are namespaced (`threadbear.`), so a plugin's own could join
  later.
- `stats`: from threads the user started themselves, but for `threads`, which
  is the count above. `daysInARow` is the run up to today (or yesterday, until
  today's first thread).

## A square's life

```text
not earned ──earned──▶ earned (at) ──quilt.shown──▶ shown (shownAt) ──quilt.seen──▶ seen (seenAt)
                            └────────────────quilt.seen (sets both)──────────────────▲
```

It never goes back: deleting threads, breaking a run of days or turning the
experiment off loses nothing. Squares earned before the runner first worked
the quilt out arrive already seen, except the highest thread count reached,
which arrives earned, so the app celebrates that one alone. What the one look
through old events finds arrives seen too. A thread count passed while a lower
one is still waiting to be shown marks the lower one seen.

The runner first works it out when an app first asks (`quilt.get`), as only
the app knows the count across every runner. So an app asks as soon as it
connects, whether or not the experiment is on, and again when its count
changes.

- **`quilt.shown`** `{ ids }`: the app has played the celebration or the
  note. Answers the Quilt.
- **`quilt.seen`** `{ ids }`: the user has looked at them on the quilt, so its
  left-bar button can go. Answers the Quilt.

Unknown and unearned ids are ignored by both.

## `quilt.updated`

Sent to every client when a square is earned, shown or seen, and when the
experiment is switched on or off (one edited into runner.json by hand is
noticed the next time an app asks). Its params are what `quilt.get` answers.
Progress and stats alone changing sends nothing: ask as the quilt opens. All
three requests are refused to agents.

## The squares

| Id | Earned by | From past threads |
| --- | --- | --- |
| `threadbear.threads-100`, `-1000`, `-5000`, `-10000` | That many threads | Yes |
| `threadbear.days-30`, `-100` | Starting a thread on that many days in a row | Yes |
| `threadbear.day-100` | Starting 100 threads in one day | Yes |
| `threadbear.agents-5` | Using five different agents | Yes |
| `threadbear.night` | Starting a thread between 3 and 4 am | Yes |
| `threadbear.away` | Sending a message from the phone or the website | Yes, once, from the events |
| `threadbear.month` | A thread worked in again 30 days or more after it began | Yes |
| `threadbear.max` | A turn on max effort | Only a thread still on it |
| `threadbear.allowance` | A login's weekly allowance running out | No |
| `threadbear.plugin` | A thread writing a plugin, or one of the patches plugins replace | Yes, once, from the events |
| `threadbear.asleep` | A turn finishing between midnight and 6 am with the computer untouched for two hours | No |
| `threadbear.inbox` | The Inbox going from something to empty and staying so for 10 seconds | No |

Days and hours are the computer's own time zone. "Starting" counts threads the
user started, not a schedule, a tool or another thread (`startedBy`), and so do
the agents, month and max effort squares. Sample threads never count.
Plugins aren't built yet, so for now only a patch earns `threadbear.plugin`.
The allowance is a login's weekly window reading as empty, not the 5-hour one.
