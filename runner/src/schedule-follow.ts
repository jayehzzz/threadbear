// The scheduler wants the whole schedules table, now and whenever it changes.
// Reading it whole on every change cost about 170 KB a run on each of three
// runners, and every run of a schedule writes it. So: read it once, then only
// the rows written since (sync:schedulesSince, API 48), as the inbox does. A
// row written can commit a moment after one stamped later, so it asks from
// just past the newest row heard and, a while after hearing rows, reads once
// more from before them (since-settle.ts).
import { settleSince, SINCE_SETTLE_MS } from './since-settle.ts';

export const SCHEDULE_MARGIN_MS = 5000;

type ScheduleAnswer<R> = { rows: (R & { updatedMs?: number })[]; gone: string[]; at: number; more?: boolean };
type Subscribe = (fn: string, args: Record<string, unknown>, onUpdate: (v: unknown) => void, onError: (e: Error) => void) => () => void;

function defaultWait(run: () => void, ms: number): () => void {
  const t = setTimeout(run, ms);
  t.unref?.();
  return () => clearTimeout(t);
}

export function followSchedules<R extends { id: string }>(subscribe: Subscribe, key: unknown, onRows: (rows: R[]) => void, onError: (e: Error) => void, wait: (run: () => void, ms: number) => () => void = defaultWait): () => void {
  const held = new Map<string, R>();
  let since: number | undefined;
  let asked = 0;
  let unsub: (() => void) | undefined;
  let stopped = false;
  // When an answer last said to read it all again, by the backend's clock.
  let overAt = -Infinity;
  let cancelWait: (() => void) | undefined;
  // The newest row time heard.
  let newest = -Infinity;
  // The fresh read from before the rows heard: its first answer, taken as
  // any answer from a time is.
  const settle = settleSince(wait, SINCE_SETTLE_MS, (from, done) => {
    // Its first answer only, and none once closed (a start over closes it).
    let first = true;
    const close = subscribe(
      'sync:schedulesSince',
      { key, since: from.get('')! },
      (v) => {
        if (!first || stopped) return;
        first = false;
        done(take(v as ScheduleAnswer<R>, false));
      },
      () => {
        if (!first) return;
        first = false;
        done(false);
      },
    );
    return () => {
      first = false;
      close();
    };
  });

  const ask = () => {
    unsub?.();
    unsub = undefined;
    if (stopped) return;
    const mine = ++asked;
    const from = since;
    const stop = subscribe(
      'sync:schedulesSince',
      from === undefined ? { key, fresh: Date.now() } : { key, since: from },
      (v) => {
        // An answer to an ask that's been replaced says nothing about now.
        if (mine === asked && !stopped) take(v as ScheduleAnswer<R>, from === undefined);
      },
      onError,
    );
    if (mine === asked && !stopped) unsub = stop;
    else stop();
  };

  // Away too long, or too much changed: read it all again.
  const startOver = (a: ScheduleAnswer<R>) => {
    since = undefined;
    newest = -Infinity;
    settle.reset();
    // A burst bigger than one answer, still inside the margin, says this again
    // straight after a whole read. Only wait it out: asking from past the read
    // instead would miss a row stamped before it that commits after it.
    const again = a.at - overAt < 2 * SCHEDULE_MARGIN_MS;
    overAt = a.at;
    if (again) {
      unsub?.();
      unsub = undefined;
      asked++;
      cancelWait = wait(() => {
        cancelWait = undefined;
        ask();
      }, SCHEDULE_MARGIN_MS);
    } else ask();
  };

  // An answer, the whole table's (`all`) or from a time: merged into what's
  // held; false if it said to read it all again.
  const take = (a: ScheduleAnswer<R>, all: boolean): boolean => {
    if (a.more) {
      startOver(a);
      return false;
    }
    let changed = all;
    if (all) held.clear();
    for (const { updatedMs, ...row } of a.rows) {
      const r = row as unknown as R;
      if (JSON.stringify(held.get(r.id)) !== JSON.stringify(r)) changed = true;
      held.set(r.id, r);
      if (updatedMs !== undefined) newest = Math.max(newest, updatedMs);
    }
    for (const id of a.gone) if (held.delete(id)) changed = true;
    if (changed) onRows([...held.values()]);
    // Everything stamped a while before the whole table's read was in it.
    if (all) settle.start('', a.at - SINCE_SETTLE_MS);
    settle.heard('', newest);
    // On from just past the newest heard (from a while before the read at
    // the earliest, for a table with no recent rows). A re-run with nothing
    // new starts nothing.
    const next = Math.max(newest + 1, all ? a.at - SINCE_SETTLE_MS : (since ?? -Infinity));
    if (next !== since) {
      since = next;
      ask();
    }
    return true;
  };

  ask();
  return () => {
    stopped = true;
    cancelWait?.();
    settle.reset();
    unsub?.();
    unsub = undefined;
  };
}
