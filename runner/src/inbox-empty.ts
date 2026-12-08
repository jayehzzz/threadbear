// "Or if inbox empties" (docs/protocol/hibernation.md, "Or if inbox empties"): Mike hibernates a thread until a time, or until his Inbox empties
// if that comes first. Mike asked for it on 3 Dec 2026, so a thread he's put
// off till tomorrow comes back as soon as he's cleared everything else.
//
// The Inbox is every runner's: this runner's threads by their wait state, and
// the other online runners' rows (thread-index.ts). Starred threads have their
// own section and don't count, nor do running, hibernating or archived ones.
//
// The watch is a small state machine, worked out here so it can be tested
// without a runner:
//
//   unknown ──can tell──▶ full (count > 0) ──count 0──▶ settling ──10 s──▶ wake one
//                          ▲                              │
//                          └──────── count > 0 ───────────┘
//
// - A sleeper is armed once the Inbox has been seen with something in it
//   while it slept. Hibernating the last Inbox thread, or one put away while
//   the Inbox was already empty, waits for the next time it fills and empties
//   again, rather than waking straight back up.
// - The Inbox has to stay empty for SETTLE_MS before anything wakes: an
//   archive undone with ⌘Z, or a thread passing from one turn to the next,
//   empties it for a moment.
// - One wakes at a time, the one put away longest ago, so clearing the Inbox
//   doesn't fill it with every waiting thread at once. The one woken is in
//   the Inbox, so the next waits for it to empty again.
// - Not knowing what's in the Inbox (another runner's rows not in yet, this
//   runner still starting) wakes nothing.
// Armed sleepers are kept in memory: after a restart a thread waits for the
// Inbox to fill and empty again, which can only make it later, never early.

import { WAIT_STATES, type WaitState } from './wait-state.ts';

export const SETTLE_MS = 10_000;

export type InboxWatch = {
  // Seen with something in it, and when it went empty since.
  emptySince?: number;
  // Sleepers that have seen the Inbox with something in it while they slept.
  armed: ReadonlySet<string>;
};

export type Sleeper = { id: string; snoozedAt?: string };

export type InboxStep = { watch: InboxWatch; wake?: string; recheckAt?: number };

export const NEW_WATCH: InboxWatch = { armed: new Set() };

// One look at the Inbox. `count` is how many threads it has, or undefined
// when that can't be told. `sleepers` are the threads waiting for it to
// empty now (hibernating with wakeOnEmptyInbox, not archived).
export function inboxStep(w: InboxWatch, o: { now: number; count: number | undefined; sleepers: readonly Sleeper[] }): InboxStep {
  const ids = new Set(o.sleepers.map((s) => s.id));
  // Only threads still waiting stay armed.
  const armed = new Set([...w.armed].filter((id) => ids.has(id)));
  if (o.count === undefined) return { watch: { armed } };
  if (o.count > 0) return { watch: { armed: new Set([...armed, ...ids]) } };
  const emptySince = w.emptySince ?? o.now;
  const ready = o.sleepers.filter((s) => armed.has(s.id));
  if (!ready.length) return { watch: { armed, emptySince } };
  const settledAt = emptySince + SETTLE_MS;
  if (o.now < settledAt) return { watch: { armed, emptySince }, recheckAt: settledAt };
  const wake = oldest(ready).id;
  armed.delete(wake);
  // The one woken lands in the Inbox: the rest wait for it to empty again.
  return { watch: { armed }, wake };
}

function oldest(sleepers: readonly Sleeper[]): Sleeper {
  const at = (s: Sleeper) => {
    const t = s.snoozedAt ? Date.parse(s.snoozedAt) : NaN;
    return Number.isNaN(t) ? Infinity : t;
  };
  return sleepers.reduce((a, b) => (at(b) < at(a) || (at(b) === at(a) && b.id < a.id) ? b : a));
}

// Another runner's row as the backend has it, for counting (thread-index.ts IndexRow).
export type ElsewhereRow = { waitState?: string; starredAt?: string; archivedAt?: string; snoozedUntil?: string; needsYou: boolean; unread: boolean };

// Whether another runner's row is in the Inbox. Its wait state says, as it
// does for the app (wait-state.ts WAIT_STATES); a row from a runner older
// than API 99 has none, and counts when it wants Mike and isn't put away.
export function elsewhereInInbox(r: ElsewhereRow, now: number): boolean {
  if (r.archivedAt || r.starredAt) return false;
  // A state this runner doesn't know yet is drawn in the Inbox, as the app does.
  if (r.waitState !== undefined) return (WAIT_STATES[r.waitState as WaitState]?.section ?? 'inbox') === 'inbox';
  if (r.snoozedUntil && Date.parse(r.snoozedUntil) > now) return false;
  return r.needsYou || r.unread;
}
