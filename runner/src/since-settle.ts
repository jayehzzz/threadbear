// Following rows written since a time (sync:schedulesSince,
// sync:threadIndexSince, sync:projectTasksSince). A row's time is Date.now()
// as its mutation started, so one that started first can commit second.
//
// A follow asks from just past the newest row it has heard, so a change is
// read once, by the ask that's live. That ask never hears a row stamped
// before it that lands late, so `ms` after hearing rows the follow reads once
// more, fresh, from `settled`, the time before which it has heard everything:
// by then anything stamped before those rows has landed. That read's answer
// is what moves `settled` on, never the wait alone: a socket that's gone
// quiet (a Mac asleep, a dead connection not yet noticed) answers only once
// it's back, from after whatever landed meanwhile. So a change costs two
// reads of its row, where asking again at once from a margin before it cost
// about three, and a burst at most three reads of each row (the live ask, and
// the two fresh reads its `ms` overlaps), where holding the ask still re-read
// the whole burst on every change. A fresh read moves `settled` only past
// rows heard when its wait began.
//
// Keys are cursors (a runner's, for threadIndexSince; one key for the
// others). `start(key, t)` after a whole read: everything stamped before `t`
// was in it. `heard(key, t)`: the newest time heard. `sweep(from, done)`
// opens the fresh read from each key's `settled` and calls `done` once with
// its first answer merged (true), or not (false: tried again after another
// wait); it returns what closes it.
export const SINCE_SETTLE_MS = 10_000;

export type SinceWait = (run: () => void, ms: number) => () => void;
export type SinceSweep = (from: Map<string, number>, done: (ok: boolean) => void) => () => void;

export type SinceSettle = {
  start(key: string, t: number): void;
  heard(key: string, t: number): void;
  forget(key: string): void;
  reset(): void;
};

export function settleSince(wait: SinceWait, ms: number, sweep: SinceSweep): SinceSettle {
  const settled = new Map<string, number>();
  const newest = new Map<string, number>();
  let cancelWait: (() => void) | undefined;
  let closeSweep: (() => void) | undefined;
  let gen = 0;
  // Heard rows at or past `settled` that no fresh read has confirmed yet.
  const unsettled = () => [...newest].filter(([key, t]) => settled.has(key) && t >= settled.get(key)!);
  const arm = () => {
    if (cancelWait || closeSweep) return;
    // Only what's heard now: a row heard during the wait hasn't had its `ms`,
    // so it waits for the next read.
    const to = new Map(unsettled().map(([key, t]) => [key, t + 1]));
    if (!to.size) return;
    cancelWait = wait(() => {
      cancelWait = undefined;
      // A whole read or a runner gone meanwhile can have moved them.
      for (const [key, t] of to) if (!settled.has(key) || t <= settled.get(key)!) to.delete(key);
      if (!to.size) return arm();
      const mine = ++gen;
      const from = new Map([...to.keys()].map((key) => [key, settled.get(key)!]));
      let finished = false;
      let close: (() => void) | undefined;
      const done = (ok: boolean) => {
        if (finished || mine !== gen) return;
        finished = true;
        closeSweep = undefined;
        close?.();
        if (ok) for (const [key, t] of to) if (settled.has(key) && t > settled.get(key)!) settled.set(key, t);
        arm();
      };
      close = sweep(from, done);
      if (finished || mine !== gen) close();
      else closeSweep = close;
    }, ms);
  };
  return {
    start(key, t) {
      settled.set(key, t);
      newest.delete(key);
    },
    heard(key, t) {
      if (!Number.isFinite(t)) return;
      if (t > (newest.get(key) ?? -Infinity)) newest.set(key, t);
      arm();
    },
    forget(key) {
      settled.delete(key);
      newest.delete(key);
    },
    reset() {
      gen++;
      cancelWait?.();
      cancelWait = undefined;
      closeSweep?.();
      closeSweep = undefined;
      settled.clear();
      newest.clear();
    },
  };
}
