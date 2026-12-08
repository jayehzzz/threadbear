// Property tests for the inbox following only what changed (inbox-merge.ts,
// driven as inbox.tsx drives it) against a model of convex/phone.ts's
// threadsAt and threadsSince.
//
// Bug family "inbox merging: rows lost, duplicated or left stale":
//   ee0b2dbdd  Convex I/O: the inbox follows only what changed (added
//              inbox-merge.ts: since a margin before the newest heard, since a
//              mutation stamped earlier can commit after one stamped later)
//   6a8da158e  Convex I/O: restarts send only what changed (the same follow
//              from a stamp, for the transcript)
//
// The model: writes and deletes stamped at t that commit at t + d, with
// d < CHANGES_MARGIN_MS. Writes to one thread commit in their stamps' order,
// as Convex's optimistic concurrency makes them: a mutation reading a row
// another commits first runs again, stamped after it. Across threads, any
// order. threadsSince answers with every committed row stamped at or after
// `since` in any view (overflow as gone), threadGone rows at or after it
// unless the thread has a row again, and `more` past SINCE_CAP, after which
// inbox.tsx loads the whole list again.
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANGES_MARGIN_MS, firstSince, mergeChanges, type Changes } from './inbox-merge.ts';
import { array, check, elementOf, frequency, int, record, type Gen } from '../../runner/test/helpers/prop.ts';

type Row = { threadId: string; view: string; lastActivityMs: number; title: string };
type Stored = Row & { updatedMs: number };
type Event = { at: number; commit: number; threadId: string; row?: Row };

// convex/phone.ts's SINCE_CAP, scaled down so `more` comes up.
const SINCE_CAP = 4;
// inbox.tsx's RELOAD_AFTER_MORE_MS.
const RELOAD_AFTER_MORE_MS = CHANGES_MARGIN_MS + 1000;

class Server {
  threads = new Map<string, Stored>();
  gone: { threadId: string; at: number }[] = [];
  done = 0;
  events: Event[];
  constructor(events: Event[]) {
    this.events = [...events].sort((a, b) => a.commit - b.commit);
  }
  // Commits everything due by `now`.
  advance(now: number): void {
    while (this.done < this.events.length && this.events[this.done]!.commit <= now) {
      const e = this.events[this.done++]!;
      if (e.row) this.threads.set(e.threadId, { ...e.row, updatedMs: e.at });
      else if (this.threads.delete(e.threadId)) this.gone.push({ threadId: e.threadId, at: e.at });
    }
  }
  threadsAt(now: number): { rows: Row[]; at: number } {
    this.advance(now);
    // Newest activity first, as by_view_activity reads it.
    return { rows: this.inbox().sort((a, b) => b.lastActivityMs - a.lastActivityMs), at: now };
  }
  threadsSince(now: number, since: number): Changes<Row> & { more?: boolean } {
    this.advance(now);
    const docs = [...this.threads.values()].filter((t) => t.updatedMs >= since);
    const goneRows = this.gone.filter((g) => g.at >= since);
    if (docs.length > SINCE_CAP || goneRows.length > SINCE_CAP) return { rows: [], gone: [], more: true };
    const here = new Set(docs.map((d) => d.threadId));
    const gone = goneRows.filter((g) => !here.has(g.threadId)).map((g) => g.threadId);
    const rows: Stored[] = [];
    for (const d of docs) {
      if (d.view === 'overflow') gone.push(d.threadId);
      else rows.push({ ...d });
    }
    return { rows, gone };
  }
  // What's true once everything has committed.
  inbox(): Row[] {
    return [...this.threads.values()].filter((t) => t.view === 'inbox').map(strip);
  }
}

const strip = ({ updatedMs: _, ...r }: Stored): Row => r;
const byId = (rows: Row[]) => [...rows].sort((a, b) => a.threadId.localeCompare(b.threadId));

// One thread's writes: each starts a moment after the one before committed.
type Write = { gap: number; delay: number; kind: number; activity: number };
const write: Gen<Write> = record({
  gap: frequency([3, int(0, 50)], [2, int(0, 8000)]),
  delay: frequency([2, elementOf(0)], [3, int(0, CHANGES_MARGIN_MS - 1)]),
  kind: int(0, 5),
  activity: int(0, 100),
});
const VIEWS = ['inbox', 'inbox', 'den', 'archive', 'overflow'];

function events(threads: { start: number; writes: Write[] }[]): Event[] {
  const out: Event[] = [];
  threads.forEach(({ start, writes }, n) => {
    const threadId = `t${n}`;
    let free = start;
    for (const [i, w] of writes.entries()) {
      const at = free + w.gap;
      const commit = at + w.delay;
      // kind 5: deleted; else a row in one of the views.
      out.push({ at, commit, threadId, ...(w.kind === 5 ? {} : { row: { threadId, view: VIEWS[w.kind]!, lastActivityMs: w.activity, title: `${threadId} #${i}` } }) });
      free = commit + 1;
    }
  });
  return out;
}

const inboxCase = record({
  threads: array(record({ start: int(0, 20_000), writes: array(write, { max: 6 }) }), { max: 8 }),
  opened: int(0, 20_000),
  polls: array(int(1, 3000), { max: 40 }),
});

test('the inbox followed by its changes ends equal to the server, asking from no later than any write still to commit', async () => {
  await check('inbox', inboxCase, ({ threads, opened, polls }) => {
    const evs = events(threads);
    const server = new Server(evs);
    const last = Math.max(0, ...evs.map((e) => e.commit));
    let now = opened;
    let rows: Row[] = [];
    let since: number | undefined;
    let lastSince = -Infinity;
    const load = () => {
      const first = server.threadsAt(now);
      rows = first.rows;
      since = firstSince(first.at);
    };
    const poll = () => {
      const changes = server.threadsSince(now, since!);
      if (changes.more) {
        now += RELOAD_AFTER_MORE_MS;
        load();
      } else {
        const next = mergeChanges(rows, since!, changes);
        assert.ok(next.since >= since!, 'an answer never moves since back');
        // The same answer again (a re-render, a resent query) is a fixed point.
        assert.deepEqual(mergeChanges(next.rows, next.since, changes), next);
        rows = next.rows;
        since = next.since;
      }
      verify(now);
    };
    const verify = (at: number) => {
      assert.ok(since! >= lastSince, `since went back from ${lastSince} to ${since}`);
      lastSince = since!;
      // The heart of it: no write still to commit is stamped before since.
      for (const e of evs) if (e.commit > at) assert.ok(e.at >= since!, `a write stamped ${e.at}, committing at ${e.commit}, is before since ${since} at ${at}`);
      const ids = rows.map((r) => r.threadId);
      assert.equal(new Set(ids).size, ids.length, 'each thread once');
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1]!.lastActivityMs >= rows[i]!.lastActivityMs, 'newest activity first');
      assert.ok(rows.every((r) => r.view === 'inbox'));
    };
    load();
    verify(now);
    for (const dt of polls) {
      now += dt;
      poll();
    }
    // Past every commit: one more answer (or a reload and one after it).
    now = Math.max(now, last) + 1;
    poll();
    if (since === firstSince(now)) poll();
    assert.deepEqual(byId(rows), byId(server.inbox()), 'what the inbox shows is what is true');
  });
});
