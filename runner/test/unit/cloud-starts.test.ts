// A thread held here until it's on the owner's cloud runner
// (src/cloud-starts.ts; docs/protocol/cloud-start.md), with the real Runner
// holding it, and on Cloud the real intake (src/cloud-arrivals.ts) with a Runner of
// its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { CloudArrivals } from '../../src/cloud-arrivals.ts';
import { CloudStarts, newCloudStart, type CloudStartsDeps } from '../../src/cloud-starts.ts';
import type { Prepared } from '../../src/cloud-folders.ts';
import type { GitHubState } from '../../src/github-sign-in.ts';

const CODE = { code: 'ABCD-1234', url: 'https://github.com/login/device' };
const LOST = new Error("Cloud hasn't answered yet.");

/** The machine: its runner and what it has promised outlive any one Mac runner. */
function machine() {
  const h = makeHarness();
  const arrivals = new CloudArrivals({ file: path.join(h.home, 'refused.json'), has: (id) => h.runner.has(id), had: (id, m) => h.runner.hadFromMac(id, m), now: () => 1 });
  const take = (p: Parameters<CloudStartsDeps['give']>[1], { threadId: _t, note, ...own }: Parameters<CloudStartsDeps['give']>[2]) => {
    const { messageId, notOwner, outside, ceiling, origin, ...rest } = p;
    const m = { messageId, notOwner, outside, ceiling, origin, note };
    for (const k of Object.keys(m) as (keyof typeof m)[]) if (m[k] === undefined) delete m[k];
    return arrivals.take(own.id, messageId, () => h.runner.create({ ...rest, ...own, fromMac: m } as never), () => h.runner.sendFromMac(own.id, p.text, p.images, m));
  };
  /** Every message each thread there was sent, whatever it did with it. */
  const heard = () => h.runner.list().map((t) => {
    const rec = h.runner.threads.get(t.id)!.rec;
    return [...h.runner.events(t.id).events.flatMap((e) => (e.type === 'user.message' ? [e.text] : [])), ...rec.queue.map((q) => q.text)];
  });
  return { h, arrivals, take, heard };
}

type Cloud = {
  up?: boolean; gone?: boolean; prepare: () => Prepared | Promise<Prepared>; gitHub: () => GitHubState | Promise<GitHubState>; share: { state: string; message?: string };
  give: (deliver: () => Promise<void>) => Promise<void>; asked: unknown[]; m: ReturnType<typeof machine>; at: string; repo: () => void;
};
function make(home?: string, over: Partial<Cloud> = {}) {
  const h = makeHarness(home);
  const m = over.m ?? machine();
  const READY: Prepared = { state: 'ready', cwd: m.h.cfg.defaults.cwd, accountId: 'claude-3' };
  const cloud: Cloud = { up: true, prepare: () => READY, gitHub: () => ({ state: 'idle' }), share: { state: 'off' }, give: (deliver) => deliver(), asked: [], m, at: 'cloud-1', repo: () => {}, ...over };
  const gone: unknown[] = [];
  h.runner.onNotification((n) => void (n.method === 'thread.deleted' && gone.push(n.params)));
  const starts = new CloudStarts({
    threads: () => [...h.runner.threads.values()].filter((st) => st.rec.cloudStart && !st.rec.archivedAt).map((st) => st.rec),
    get: (id) => h.runner.threads.get(id)?.rec,
    save: (id, start) => h.runner.setCloudStart(id, start),
    release: (id) => h.runner.endCloudStart(id),
    remove: (id, to) => void h.runner.delete(id, to),
    cloud: async () => (cloud.gone ? undefined : { runnerId: cloud.at, ready: cloud.up! }),
    codeChanged: () => {},
    repo: async () => (cloud.repo(), { repo: { origin: 'https://github.com/me/app', subfolder: '', baseBranch: 'main' }, note: 'Stayed.' }),
    logins: (rec) => [{ provider: rec.provider, email: 'me@example.com', title: 'Mine' }],
    shareLogins: async () => cloud.share,
    prepare: async (_id, p) => (cloud.asked.push(p), cloud.prepare()),
    gitHub: async () => cloud.gitHub(),
    give: (_id, p, own) => cloud.give(() => cloud.m.take(p, own)),
    has: (_id, id, refuse) => cloud.m.arrivals.thread(id, refuse === true),
    clock: h.clock,
    log: h.runner.log,
  });
  h.runner.onCloudStart = () => starts.look();
  const start = (text = 'build it') => h.runner.create({ text, cloudStart: newCloudStart() }).thread;
  const step = (id: string) => h.runner.get(id).cloudStart;
  const wait = async (ms = 0) => {
    if (ms) h.clock.advance(ms);
    for (let i = 0; i < 12; i++) await tick();
  };
  const until = async (id: string, want: string) => {
    for (let i = 0; i < 200 && step(id)?.step !== want; i++) await wait(3000);
    assert.equal(step(id)?.step, want);
  };
  return { ...h, cloud, READY, starts, start, step, wait, until, gone };
}

test('it starts on Cloud with its repo, login and words, and the thread here says where it went', async () => {
  const s = make();
  const t = s.start();
  assert.equal(t.cloudStart?.step, 'starting');
  assert.deepEqual(checkSummary(t), []);
  const { newId } = s.runner.threads.get(t.id)!.rec.cloudStart!;
  await s.wait();
  assert.equal(s.adapter.sessions.length, 0, 'no turn here');
  assert.deepEqual(s.cloud.asked, [{ repo: { origin: 'https://github.com/me/app', subfolder: '', baseBranch: 'main' }, logins: [{ provider: 'claude', email: 'me@example.com' }] }]);
  const there = s.cloud.m.h.runner;
  assert.deepEqual([there.get(newId).accountId, there.get(newId).cwd], ['claude-3', s.READY.state === 'ready' && s.READY.cwd]);
  assert.deepEqual(s.cloud.m.heard(), [['build it']]);
  assert.ok(there.events(newId).events.some((e) => e.type === 'system.note' && e.text === 'Stayed.'));
  assert.deepEqual(s.gone, [{ threadId: t.id, movedTo: newId }]);
  assert.equal(s.runner.has(t.id), false);
});

test('it waits for Cloud to be set up, through a restart, and goes once it is', async () => {
  const s = make(undefined, { up: false });
  const t = s.start();
  await s.wait();
  assert.equal(s.step(t.id)?.step, 'setup');
  s.runner.send(t.id, 'and test it');
  s.starts.stop();
  await s.runner.shutdown();
  const again = make(s.home, { gone: true });
  again.starts.look();
  await again.wait();
  assert.equal(again.adapter.sessions.length, 0, 'still held after a restart');
  assert.equal(again.step(t.id)?.step, 'setup');
  again.cloud.gone = false;
  again.starts.look();
  await again.wait();
  assert.deepEqual(again.cloud.m.heard(), [['build it', 'and test it']]);
  assert.equal(again.runner.has(t.id), false);
});

// The reviews of 23 Dec 2026: each of these ran a message twice, or lost it.
test('every message runs on Cloud once, whichever answers are lost and wherever the Mac stops', async () => {
  for (const lose of ['before', 'after'] as const) {
    let s = make();
    const { m } = s.cloud;
    let n = 0;
    // Several are lost, before they get there or on the way back, and the Mac restarts each time.
    const give = async (deliver: () => Promise<void>) => {
      if (![0, 2, 5, 6, 10].includes(n++)) return deliver();
      if (lose === 'after') await deliver();
      throw LOST;
    };
    s.cloud.give = give;
    const t = s.start('one');
    s.runner.send(t.id, 'two');
    for (let i = 0; i < 12 && s.runner.has(t.id); i++) {
      await s.wait();
      s.starts.stop();
      await s.runner.shutdown();
      s = make(s.home, { m, give });
      if (i === 1 && s.runner.has(t.id)) s.runner.send(t.id, 'three');
      s.starts.look();
      await s.wait(3000);
    }
    assert.equal(s.runner.has(t.id), false);
    const [heard, ...more] = m.heard();
    assert.deepEqual(more, []);
    assert.deepEqual(heard!.filter((x) => x !== 'three'), ['one', 'two'], lose);
    assert.ok(heard!.filter((x) => x === 'three').length <= 1);
  }
});

test('Cloud cut off after making the thread, before its message was in, is given it again', async () => {
  const m = machine();
  const id = '3b241101-e2bb-4255-8caf-4136c566a962';
  m.h.runner.create({ text: 'x', id, fromMac: { messageId: 'first' } });
  const { rec } = m.h.runner.threads.get(id)!;
  assert.equal(m.h.runner.hadFromMac(id, 'first'), true);
  delete rec.fromMac;
  assert.equal(m.h.runner.hadFromMac(id, 'first'), true, 'its words are in the log');
  assert.equal(m.h.runner.hadFromMac(id, 'second'), false);
});

test('run here starts the turn on this Mac, and never what Cloud has or may yet get', async () => {
  const s = make(undefined, { up: false });
  const t = s.start();
  await s.wait();
  await s.starts.act(t.id, 'here');
  await s.wait();
  assert.equal(s.step(t.id), undefined);
  assert.equal(s.adapter.sessions.length, 1);
  await assert.rejects(s.starts.act(t.id, 'here'), /isn't waiting/);

  // What was asked is still on its way when they choose the Mac.
  let late: (() => Promise<void>) | undefined;
  const slow = make(undefined, { give: async (deliver) => { late = deliver; throw LOST; } });
  const u = slow.start();
  await slow.wait();
  await assert.rejects(slow.starts.act(u.id, 'here'), /starting on Cloud now/);
  await slow.until(u.id, 'failed');
  assert.match(slow.step(u.id)!.message!, /hasn't answered/);
  await slow.starts.act(u.id, 'here');
  await slow.wait();
  assert.equal(slow.adapter.sessions.length, 1);
  await assert.rejects(late!(), /runs on the Mac/);
  assert.deepEqual(slow.cloud.m.heard(), []);

  // It had it all along, and now says so though its repo has gone from here.
  const had = make(undefined, { give: async (deliver) => { await deliver(); throw LOST; } });
  const v = had.start();
  await had.until(v.id, 'failed');
  had.cloud.repo = () => { throw new Error('That folder has gone.'); };
  had.cloud.give = (deliver) => deliver();
  await assert.rejects(had.starts.act(v.id, 'here'), /goes on there/);
  await had.wait();
  assert.equal(had.runner.has(v.id), false);
  assert.equal(had.adapter.sessions.length, 0);
  assert.deepEqual(had.cloud.m.heard(), [['build it']]);
});

test('one that has since been moved or deleted on Cloud counts as started, and is not made again', async () => {
  const s = make(undefined, { give: async (deliver) => { await deliver(); throw LOST; } });
  const t = s.start();
  const { newId } = s.runner.threads.get(t.id)!.rec.cloudStart!;
  await s.until(t.id, 'failed');
  s.cloud.m.h.runner.delete(newId);
  s.cloud.give = (deliver) => deliver();
  await assert.rejects(s.starts.act(t.id, 'here'), /goes on there/);
  await s.wait();
  assert.equal(s.runner.has(t.id), false);
  assert.deepEqual([s.adapter.sessions.length, s.cloud.m.heard()], [0, []]);
  await assert.rejects(s.cloud.m.arrivals.take(newId, 'later', () => assert.fail('made'), () => assert.fail('added')), /nowhere to go/);
});

test('a run here cut off by a restart leaves it able to go to Cloud, and one taken back after it started there just goes', async () => {
  const s = make(undefined, { give: async () => { throw new Error('No room.'); } });
  const t = s.start();
  await s.until(t.id, 'failed');
  await s.cloud.m.arrivals.thread(s.runner.threads.get(t.id)!.rec.cloudStart!.newId, true);
  s.cloud.give = (deliver) => deliver();
  await s.starts.act(t.id, 'retry');
  await s.wait();
  assert.deepEqual(s.cloud.m.heard(), [['build it']]);

  const back = make(undefined, { give: async (deliver) => { await deliver(); throw LOST; } });
  const u = back.start();
  await back.until(u.id, 'failed');
  back.runner.unqueue(u.id, back.runner.threads.get(u.id)!.rec.queue[0]!.turnId);
  back.cloud.give = (deliver) => deliver();
  await back.starts.act(u.id, 'retry');
  await back.wait();
  assert.equal(back.runner.has(u.id), false);
  assert.deepEqual(back.cloud.m.heard(), [['build it']]);
});

test('its message is on disk before the app is answered', () => {
  const s = make(undefined, { up: false });
  const t = s.start();
  s.runner.send(t.id, 'more');
  const rec = JSON.parse(fs.readFileSync(path.join(s.home, 'threads', t.id, 'thread.json'), 'utf8'));
  assert.deepEqual([rec.cloudStart.step, rec.queue.map((q: { text: string }) => q.text)], ['starting', ['build it', 'more']]);
});

test('when Cloud cannot say, it stays; once that Cloud has been deleted, it can run here or start on a new one', async () => {
  const stuck = () => make(undefined, { give: async () => { throw new Error('No room.'); } });
  const s = stuck();
  const t = s.start();
  await s.until(t.id, 'failed');
  const file = path.join(s.cloud.m.h.home, 'refused.json');
  fs.mkdirSync(file);
  await assert.rejects(s.starts.act(t.id, 'here'), /can't say whether it has/);
  assert.equal(s.adapter.sessions.length, 0);
  s.cloud.up = false;
  await assert.rejects(s.starts.act(t.id, 'here'), /is being deleted/);
  s.cloud.gone = true;
  await s.starts.act(t.id, 'here');
  await s.wait();
  assert.equal(s.adapter.sessions.length, 1);

  const next = stuck();
  const u = next.start();
  await next.until(u.id, 'failed');
  const { newId } = next.runner.threads.get(u.id)!.rec.cloudStart!;
  Object.assign(next.cloud, { at: 'cloud-2', give: (deliver: () => Promise<void>) => deliver() });
  await next.starts.act(u.id, 'retry');
  await next.until(u.id, 'failed');
  assert.match(next.step(u.id)!.message!, /the Cloud you deleted, which may have started it/);
  await next.starts.act(u.id, 'retry');
  await next.wait(3000);
  assert.deepEqual(next.cloud.m.heard(), [['build it']]);
  assert.equal(next.cloud.m.h.runner.has(newId), false, 'a new thread there, under an id of its own');
});

test('what another thread wrote, or what held a message back, goes with it', async () => {
  const s = make(undefined, { up: false });
  const t = s.start();
  await s.wait();
  s.runner.update({ threadId: t.id, permissionMode: 'ask' });
  s.runner.send(t.id, 'from an agent', [], { notOwner: true, ceiling: 'ask' });
  // Raised since: it still goes no further than its sender could.
  s.runner.update({ threadId: t.id, permissionMode: 'full' });
  const got: Record<string, unknown>[] = [];
  const real = s.cloud.m.take;
  s.cloud.m.take = (p, own) => (got.push(p as never), real(p, own));
  s.cloud.up = true;
  s.starts.look();
  await s.wait();
  assert.deepEqual(got.map((p) => [p.text, p.notOwner, p.ceiling]), [['build it', undefined, undefined], ['from an agent', true, 'ask']]);
  assert.deepEqual(s.cloud.m.heard(), [['build it']], 'and is held back there, as here');
});

test('one archived waits, and goes on when it is brought back; none can be moved elsewhere', async () => {
  let prepared: ((p: Prepared) => void) | undefined;
  const s = make(undefined, { prepare: () => new Promise((r) => (prepared = r)) });
  const t = s.start();
  await s.wait();
  await assert.rejects(s.runner.describeForMove(t.id, 0), /waiting to start on Cloud/);
  s.runner.update({ threadId: t.id, archived: true });
  prepared!(s.READY);
  await s.wait(3000);
  assert.deepEqual(s.cloud.m.heard(), []);
  s.cloud.prepare = () => s.READY;
  s.runner.update({ threadId: t.id, archived: false });
  await s.wait();
  assert.deepEqual(s.cloud.m.heard(), [['build it']]);
});

test('a slow clone is asked for again, however long it takes', async () => {
  const s = make(undefined, { prepare: () => ({ state: 'working' }) });
  const t = s.start();
  for (let i = 0; i < 200; i++) await s.wait(3000);
  assert.equal(s.step(t.id)?.step, 'starting');
  s.cloud.prepare = () => s.READY;
  await s.wait(3000);
  assert.deepEqual(s.cloud.m.heard(), [['build it']]);
});

test('a repo that needs GitHub waits for the code to be entered, and one code does for every thread', async () => {
  const s = make(undefined, { prepare: () => ({ state: 'github', repo: 'me/app' }) });
  const t = s.start();
  const u = s.start('another');
  await s.wait();
  assert.deepEqual(s.step(t.id), { step: 'github', repo: 'me/app' });
  assert.equal(s.runner.get(t.id).needsYou, true);
  await assert.rejects(s.starts.act(t.id, 'retry'), /just changed/);
  s.cloud.gitHub = () => ({ state: 'waiting', ...CODE });
  await s.starts.act(t.id, 'github');
  assert.deepEqual(s.starts.code(), CODE);
  assert.doesNotMatch(JSON.stringify(s.runner.list()), /ABCD/, "never in what an agent's connection gets");
  assert.deepEqual(checkSummary(s.runner.get(t.id)), []);
  await s.wait(3000);
  s.cloud.gitHub = () => ({ state: 'failed', message: 'Too late.' });
  await s.wait(3000);
  assert.equal(s.starts.code(), undefined);
  assert.deepEqual(s.step(u.id), { step: 'github', repo: 'me/app', message: 'Too late.' });
  // Asked for again, then the one it was asked from runs here.
  s.cloud.gitHub = () => ({ state: 'waiting', ...CODE });
  await s.starts.act(t.id, 'github');
  await s.starts.act(t.id, 'here');
  s.cloud.gitHub = () => ({ state: 'signedIn', login: 'me' });
  s.cloud.prepare = () => s.READY;
  let waits = 0;
  while (s.runner.has(u.id) && waits++ < 5) await s.wait(3000);
  assert.deepEqual(s.cloud.m.heard(), [['another']]);
});

test('a code entered while the Mac was away or restarting still counts', async () => {
  const s = make(undefined, { prepare: () => ({ state: 'github', repo: 'me/app' }) });
  const t = s.start();
  await s.wait();
  s.starts.stop();
  await s.runner.shutdown();
  const again = make(s.home, { m: s.cloud.m, prepare: () => ({ state: 'github', repo: 'me/app' }), gitHub: () => ({ state: 'waiting', ...CODE }) });
  again.starts.look();
  await again.wait();
  assert.deepEqual(again.starts.code(), CODE, 'shown again');
  // Entered, and Cloud went to sleep: asking after it doesn't wake it, getting the repo does.
  const other = again.start('waiting too');
  await again.wait();
  assert.equal(again.step(other.id)?.step, 'github');
  again.cloud.gitHub = () => { throw LOST; };
  again.cloud.prepare = () => again.READY;
  for (let i = 0; i < 100 && (again.runner.has(t.id) || again.runner.has(other.id)); i++) await again.wait(3000);
  assert.deepEqual(again.cloud.m.heard().flat().sort(), ['build it', 'waiting too']);
});

test('what goes wrong says so, and Try again tries again', async () => {
  const s = make(undefined, { prepare: () => ({ state: 'noLogin' }) });
  const t = s.start();
  await s.wait();
  assert.equal(s.step(t.id)?.step, 'failed');
  assert.match(s.step(t.id)!.message!, /Cloud doesn't have Mine/);
  s.cloud.share = { state: 'failed', message: 'No token.' };
  await s.starts.act(t.id, 'retry');
  await s.wait();
  assert.match(s.step(t.id)!.message!, /couldn't be sent to Cloud. No token./);
  s.cloud.prepare = () => s.READY;
  await s.starts.act(t.id, 'retry');
  await s.wait();
  assert.equal(s.runner.has(t.id), false);
});
