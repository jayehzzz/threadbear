import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ArtifactWatches, LEASE_MS, MAX_WATCHES, SETTLE_MS } from '../../src/artifact-watch.ts';

// Timers run by hand: `tick(ms)` fires every timer due by then.
function harness(slugs: Record<string, string | undefined> = { s1: 'a'.repeat(32) }) {
  let clock = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const subs: Array<{ slug: string; update: (v: unknown) => void; fail: (e: Error) => void; live: boolean }> = [];
  const changed: string[] = [];
  const fail = { on: false };
  const w = new ArtifactWatches({
    slug: async (source) => {
      if (fail.on) throw new Error('backend down');
      return slugs[source];
    },
    subscribe: (slug, update, fail) => {
      const sub = { slug, update, fail, live: true };
      subs.push(sub);
      return () => { sub.live = false; };
    },
    changed: (path) => changed.push(path),
    setTimer: (fn, ms) => { const id = ++nextId; timers.set(id, { at: clock + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
  });
  const tick = (ms: number) => {
    const until = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = due[1].at;
      due[1].fn();
    }
    clock = until;
  };
  const live = () => subs.filter((s) => s.live);
  return { w, subs, live, changed, tick, slugs, fail };
}

test('the first answer counts, then only a difference; a burst is one reload a second', async () => {
  const h = harness();
  assert.deepEqual(await h.w.watch('/p.html', 's1', 'v1', true), { watching: true });
  const sub = h.subs[0];
  sub.update([{ id: 't', version: 0 }]);
  assert.deepEqual(h.changed, ['/p.html']);
  h.tick(SETTLE_MS);
  sub.update([{ id: 't', version: 0 }]);
  assert.equal(h.changed.length, 1);
  sub.update([{ id: 't', version: 1 }]);
  sub.update([{ id: 't', version: 2 }]);
  sub.update([{ id: 't', version: 3 }]);
  assert.equal(h.changed.length, 2);
  h.tick(SETTLE_MS);
  assert.equal(h.changed.length, 3);
  h.tick(SETTLE_MS * 5);
  assert.equal(h.changed.length, 3);
});

test('each ask starts the subscription afresh, and what it last saw carries over', async () => {
  const h = harness();
  await h.w.watch('/p.html', 's1', 'v1', true);
  h.subs[0].update([{ v: 1 }]);
  h.tick(SETTLE_MS);
  await h.w.watch('/p.html', 's1', 'v1', true);
  assert.equal(h.live().length, 1);
  assert.equal(h.subs[0].live, false);
  // The same answer from the new one isn't news; the old one's answers are ignored.
  h.subs[1].update([{ v: 1 }]);
  h.subs[0].update([{ v: 9 }]);
  assert.equal(h.changed.length, 1);
  h.subs[1].update([{ v: 2 }]);
  assert.equal(h.changed.length, 2);
});

test('a view nobody renews lets go; the page is followed while any view asks', async () => {
  const h = harness();
  await h.w.watch('/p.html', 's1', 'a', true);
  h.tick(LEASE_MS / 2);
  await h.w.watch('/p.html', 's1', 'b', true);
  h.tick(LEASE_MS / 2 + 1);
  assert.equal(h.live().length, 1);
  // Closing one view never stops another's.
  await h.w.watch('/p.html', 's1', 'c', true);
  await h.w.watch('/p.html', 's1', 'c', false);
  assert.equal(h.live().length, 1);
  h.tick(LEASE_MS);
  assert.equal(h.live().length, 0);
  assert.equal(h.w.size, 0);
});

test('a stop sent during a start wins, and nothing to follow is not watching', async () => {
  const h = harness({ s1: 'a'.repeat(32), none: undefined });
  const starting = h.w.watch('/p.html', 's1', 'v', true);
  await h.w.watch('/p.html', 's1', 'v', false);
  assert.deepEqual(await starting, { watching: false });
  assert.equal(h.live().length, 0);
  assert.deepEqual(await h.w.watch('/q.html', 'none', 'v', true), { watching: false });
});

test('a backend hiccup keeps a running watch; a page with nothing left ends it', async () => {
  const h = harness();
  await h.w.watch('/p.html', 's1', 'v', true);
  h.fail.on = true;
  assert.deepEqual(await h.w.watch('/p.html', 's1', 'v', true), { watching: true });
  assert.equal(h.live().length, 1);
  h.fail.on = false;
  h.slugs.s1 = undefined;
  assert.deepEqual(await h.w.watch('/p.html', 's1', 'v', true), { watching: false });
  assert.equal(h.live().length, 0);
});

test('a new web copy is followed instead, a failed subscription comes back on the next ask, and there is a cap', async () => {
  const h = harness();
  await h.w.watch('/p.html', 's1', 'v', true);
  h.slugs.s1 = 'b'.repeat(32);
  await h.w.watch('/p.html', 's1', 'v', true);
  assert.equal(h.live().length, 1);
  assert.equal(h.live()[0].slug, 'b'.repeat(32));
  h.live()[0].fail(new Error('gone'));
  assert.equal(h.live().length, 0);
  await h.w.watch('/p.html', 's1', 'v', true);
  assert.equal(h.live().length, 1);
  for (let i = 0; i < MAX_WATCHES + 2; i++) {
    h.slugs[`x${i}`] = String(i).padStart(32, '0');
    await h.w.watch(`/x${i}.html`, `x${i}`, 'v', true);
  }
  assert.equal(h.w.size, MAX_WATCHES);
  assert.equal(h.live().length, MAX_WATCHES);
});

test('no way to subscribe is no watch, and an old start never answers for a newer one under the same view', async () => {
  const w = new ArtifactWatches({ slug: async () => 'a'.repeat(32), subscribe: () => undefined, changed: () => {} });
  assert.deepEqual(await w.watch('/p.html', 's1', 'v', true), { watching: false });
  assert.equal(w.size, 0);
  const h = harness();
  const first = h.w.watch('/p.html', 's1', 'v', true);
  await h.w.watch('/p.html', 's1', 'v', false);
  const second = h.w.watch('/p.html', 's1', 'v', true);
  assert.deepEqual(await first, { watching: false });
  assert.deepEqual(await second, { watching: true });
  assert.equal(h.live().length, 1);
});
