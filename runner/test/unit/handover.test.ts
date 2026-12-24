// Handovers (docs/protocol.md): a draining runner lets go of idle threads
// at once, keeps busy ones until nothing would be cut short, and a new
// runner on the same data dir adopts each one it hands over.
import fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { openCardEvents, phoneCommands, primaryRemote, runnerAlive, takeOver, ThreadRouter, type PeerClient } from '../../src/handover.ts';
import { handoverResumes, Restarter, restartPath, type RestartFile } from '../../src/restart.ts';
import type { PersistedEvent } from '../../src/protocol.ts';
import { FakeAccounts, FakeAdapter, makeHarness, testConfig, tick, type Harness } from '../helpers/fakes.ts';
import { Runner, SAVE_RETRY_MS, type Notification, type ThreadActivity } from '../../src/runner.ts';
import { MailWatch } from '../../src/mail-watch.ts';
import { ThreadStore } from '../../src/store.ts';
import { privateThread } from '../../src/archive-search.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { patiently } from '../helpers/patience.ts';
import { RpcClientError } from '../../src/client.ts';
import { CARRY_ON_MOVING, ErrorCode, RpcError } from '../../src/protocol.ts';

const MIN = 60_000;

function create(h: Harness, text = 'Fix the tests') {
  return h.runner.create({ text, accountId: 'claude-3' });
}

// A second runner on the same data dir, as the new release would be.
function primary(h: Harness, skip: string[], clock = new FakeClock()) {
  const adapter = new FakeAdapter();
  const notes: Notification[] = [];
  const runner = new Runner({
    config: testConfig(h.home),
    store: new ThreadStore(h.home),
    adapters: { claude: adapter, codex: new FakeAdapter('codex') },
    accounts: new FakeAccounts(),
    clock,
    log: nullLogger,
    defer: (fn) => fn(),
    copyTranscript: () => false,
  });
  runner.onNotification((n) => notes.push(n));
  runner.start({ skip: new Set(skip) });
  return { runner, adapter, notes, clock };
}

function threadFile(h: Harness, id: string): string {
  return path.join(h.home, 'threads', id, 'thread.json');
}

test('a draining runner lets idle threads go at once and keeps a busy one until its turn ends', async () => {
  const h = makeHarness();
  const idle = create(h, 'idle one').thread;
  const s1 = h.adapter.last;
  s1.init();
  s1.result('completed');
  const busy = create(h, 'busy one').thread;
  const s2 = h.adapter.last;
  s2.init();
  const handed: string[] = [];
  await h.runner.beginDrain([busy.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  // The idle CLI exited and the runner no longer has the thread.
  assert.equal(s1.ended, true);
  assert.equal(h.runner.has(idle.id), false);
  assert.deepEqual(h.runner.keeping(), [busy.id]);
  assert.deepEqual(handed, []);
  // New threads belong on the new runner.
  assert.throws(() => create(h, 'new'), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.busy);

  // The new runner loads the idle thread but not the busy one.
  const b = primary(h, [busy.id]);
  assert.deepEqual(b.runner.threadIds(), [idle.id]);

  s2.text('m1:0', 'done');
  s2.result('completed');
  await tick();
  assert.equal(s2.ended, true);
  assert.deepEqual(handed, [busy.id]);
  assert.deepEqual(h.runner.keeping(), []);
  const adopted = b.runner.adopt(busy.id)!;
  assert.equal(adopted.status, 'idle');
  assert.equal(adopted.lastSeq, h.store.log(busy.id).lastSeq);
  // It carries on there: the next message resumes the same session.
  b.runner.send(busy.id, 'and then');
  assert.equal(b.adapter.last.opts.resume, true);
  assert.equal(b.adapter.last.opts.sessionId, s2.opts.sessionId);
});

// The old runner still answers the app on the runner's port for a few
// seconds after letting the idle threads go, until its drain port is up.
// Mike picked an effort then and saw "Thread not found" (7 Nov): the app
// tries again on the new runner on these words (AppModel.turnedAwayByRestart).
test('a thread a draining runner has let go is "handing over", not "not found", until the new runner has it', async () => {
  const h = makeHarness();
  const idle = create(h, 'idle one').thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await h.runner.beginDrain([], { onHandedOver: () => {}, backgroundMs: 30 * MIN });
  assert.equal(h.runner.has(idle.id), false);
  const handingOver = (e: unknown) => e instanceof RpcError && e.code === ErrorCode.busy && e.message.startsWith('The runner is handing over to a new one');
  assert.throws(() => h.runner.update({ threadId: idle.id, effort: 'high' }), handingOver);
  assert.throws(() => h.runner.get(idle.id), handingOver);
  assert.throws(() => h.runner.send(idle.id, 'hello'), handingOver);
  // Without a drain, a thread that isn't there is still not found.
  const fresh = makeHarness();
  assert.throws(() => fresh.runner.get(idle.id), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
});

test('a thread put back to its wait as the old runner went: the new one, already watching, finishes that and wakes it with the kept email', async () => {
  const said = 'until Priya sends the files';
  const email = { id: 's:2', source: 'Slack', from: 'Priya', text: 'Here are the files.' };
  for (const crashed of [false, true]) {
    const h = makeHarness();
    const { id } = create(h).thread;
    h.adapter.last.init();
    h.adapter.last.result('completed');
    const b = primary(h, [id]);
    // The new runner's own watcher, as main.ts has it.
    const w = new MailWatch({
      home: h.home,
      userHome: h.home,
      clock: b.clock,
      log: nullLogger,
      looks: () => true,
      settings: () => ({ command: 'fetch' }),
      run: async () => '[]',
      generate: async () => ({ ok: true, model: 'x', value: JSON.stringify({ emails: [{ id: email.id, wake: [id.slice(0, 8)] }] }) }),
      host: {
        mailThreads: () => b.runner.mailThreads(),
        wakeForMail: (...a) => b.runner.wakeForMail(...a),
        holdMail: (...a) => b.runner.holdMail(...a),
        passMail: (...a) => b.runner.passMail(...a),
        mailToSortAgain: () => b.runner.mailToSortAgain(),
        settleMailAgain: (...a) => b.runner.settleMailAgain(...a),
        send: () => false,
        start: () => 'x',
        open: () => false,
      },
    });
    w.start();
    assert.equal((await w.look())?.woke, 0, 'nothing of the old one yet');
    // As the old runner leaves it, saved.
    h.runner.update({ threadId: id, snoozedUntil: new Date(h.clock.now() + 60 * MIN).toISOString() });
    Object.assign(h.runner.threads.get(id)!.rec, {
      wakeWhen: { said, person: 'Priya to send the files', by: 'agent' },
      wakeCeiling: { said, ceiling: 'full' },
      mailAgain: [email],
      ...(crashed ? { putBack: { id: 'm1', from: 'Priya', app: 'Slack', said, note: 'Back to waiting for Priya to send the files.', read: true } } : {}),
    });
    h.runner.markDirty(h.runner.threads.get(id)!);
    h.runner.flush();
    assert.equal(b.runner.adopt(id, { crashed })?.wakeWhen?.said, said);
    const { rec } = b.runner.threads.get(id)!;
    assert.deepEqual([rec.putBack, rec.mailAgain, Boolean(rec.agentNotice)], [undefined, [email], crashed]);
    const lines = b.notes.filter((n) => n.method === 'thread.event' && n.params.event.type === 'system.note' && n.params.event.text.startsWith('Back to'));
    assert.equal(lines.length, crashed ? 1 : 0);
    assert.equal((await w.look())?.woke, 1);
    await tick();
    assert.deepEqual([rec.mailAgain, rec.heldMail, rec.snoozedUntil], [undefined, undefined, undefined]);
    assert.ok(b.adapter.last.sent.at(-1)!.text.includes(email.text));
    w.stop();
  }
});

test('a message queued during the turn moves across with the thread and starts on the new runner', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  const b = primary(h, [t.id]);
  // Queued (as a schedule's message is) rather than steered into the turn.
  const queued = h.runner.send(t.id, 'next thing', [], { queue: true });
  s.result('completed');
  await tick();
  assert.deepEqual(handed, [t.id]);
  // Nothing more started on the old runner.
  assert.equal(h.adapter.sessions.length, 1);
  b.runner.adopt(t.id);
  assert.deepEqual(b.adapter.last.sent, [{ id: queued.turnId, text: 'next thing', images: [] }]);
  assert.equal(b.runner.get(t.id).status, 'starting');
});

// A thread waiting on another for something in particular (end_turn's waitFor
// `until`) that ends its turn on the draining runner, while the one it waits
// on is already on the new runner and says it has before the waiter comes
// across: that thread's look came without the wait, so coming across asks
// for one (Gemini's review, 3 Dec 2026). Without it, it slept to its time.
test('a waiter that comes across after the thread it waits on said it has asks for a look at that thread', async () => {
  const h = makeHarness();
  const target = create(h, 'Measure the Convex I/O saving').thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  const waiter = create(h, 'Write the plan once the I/O numbers are in').thread;
  const s = h.adapter.last;
  s.init();
  const handed: string[] = [];
  await h.runner.beginDrain([waiter.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  const b = primary(h, [waiter.id]);
  const looks: ThreadActivity[] = [];
  b.runner.onThreadActivity((a) => {
    if (a.kind === 'waited-on') looks.push(a);
  });
  const until = 'it reports the I/O saving';
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [{ thread: target.id, until }] } } });
  s.text('m1', 'Waiting on it.');
  s.result('completed');
  await tick();
  assert.deepEqual(handed, [waiter.id]);
  // Over on the new runner, the thread it waits on reports.
  b.runner.send(target.id, 'measure it');
  b.adapter.last.text('t1', 'Saved 4.1 MB.');
  b.adapter.last.result('completed');
  looks.length = 0;
  b.runner.adopt(waiter.id);
  assert.equal(b.runner.get(waiter.id).waitingOn?.[0]?.until, until, 'still waiting as it comes across');
  assert.deepEqual(looks, [{ kind: 'waited-on', threadId: target.id }]);
  assert.equal(b.runner.waitMet(waiter.id, target.id, 'It posted the saving', until), true);
});

// And the other way round: the thread waited on reports on the draining
// runner, whose librarian has stopped, and comes across to the waiter.
test('a thread that comes across after saying what one here waits for asks for a look at itself', async () => {
  const h = makeHarness();
  const target = create(h, 'Measure the Convex I/O saving').thread;
  const t = h.adapter.last;
  t.init();
  const handed: string[] = [];
  await h.runner.beginDrain([target.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  const b = primary(h, [target.id]);
  const looks: ThreadActivity[] = [];
  b.runner.onThreadActivity((a) => {
    if (a.kind === 'waited-on') looks.push(a);
  });
  const waiter = b.runner.create({ text: 'Write the plan once the I/O numbers are in', accountId: 'claude-3' }).thread;
  const w = b.adapter.last;
  w.init();
  const until = 'it reports the I/O saving';
  w.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [{ thread: target.id, until }] } } });
  w.text('m1', 'Waiting on it.');
  w.result('completed');
  await tick();
  assert.equal(b.runner.get(waiter.id).waitingOn?.[0]?.until, until, 'waiting on it over there');
  t.text('t1', 'Saved 4.1 MB.');
  t.result('completed');
  await tick();
  assert.deepEqual(handed, [target.id]);
  looks.length = 0;
  b.runner.adopt(target.id);
  assert.deepEqual(looks, [{ kind: 'waited-on', threadId: target.id }]);
});

// Resumes for threads a draining runner still has (restart.ts, "deferred").
// The primary keeps them in run/deferred-resumes.json, as restart.json is
// retired when the primary starts and a later restart would lose them.
const ROLLBACK_NOTE = 'Release B kept crashing at startup, so the runner went back to A.';

async function deferredResume(requestedRelease: string | null = 'B') {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  const old = new Restarter({
    runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, version: 'A', release: 'A',
    restart: () => assert.fail('expected a handover'), canHandOver: () => true, handOver: () => {},
  });
  const request = old.request({ release: requestedRelease ?? undefined, resume: { threadId: t.id, text: 'Check the update' } });
  assert.deepEqual(request.handover?.keeps, [t.id]);
  const kept = new Set([t.id]);
  await h.runner.beginDrain(kept, { onHandedOver: (id) => kept.delete(id) });

  function start(release: string, rolledBack = false) {
    const p = primary(h, [...kept], new FakeClock(h.clock.now()));
    const restarter = new Restarter({
      runner: p.runner, home: h.home, clock: h.clock, log: nullLogger, version: release, release,
      ...(rolledBack ? { rolledBack: ROLLBACK_NOTE, rolledBackFrom: 'B' } : {}),
      restart: () => {}, elsewhere: (id) => kept.has(id),
    });
    return { ...p, restarter };
  }
  function boot(release: string, rolledBack = false) {
    const next = start(release, rolledBack);
    next.restarter.resumeAfterRestart();
    return next;
  }
  return { h, t, s, kept, start, boot };
}

const deferredFile = (h: Harness) => path.join(h.home, 'run', 'deferred-resumes.json');

// A release from before the deferred file reads restart.done.json and knows
// nothing of it.
function hideDeferredResumes(h: Harness) {
  const file = deferredFile(h);
  const saved = fs.readFileSync(file);
  fs.unlinkSync(file);
  return { file, restore: () => fs.writeFileSync(file, saved) };
}

for (const { name, proven, userFirst, acrossBeforeBoot, rollback } of [
  { name: 'a restart after the primary is marked good', proven: true },
  { name: 'a restart after the primary is marked good and yields to a queued user message', proven: true, userFirst: true },
  { name: 'a crash before the primary is marked good', proven: false },
  { name: 'another release starting after the thread moves across', proven: true, acrossBeforeBoot: true },
  { name: 'a rollback while the old runner still has it', proven: false, rollback: true },
]) test(`a kept thread's resume survives ${name}`, async () => {
  const { h, t, s, kept, boot } = await deferredResume();
  const first = boot('B');
  assert.equal(first.runner.has(t.id), false);
  assert.equal(first.adapter.sessions.length, 0);
  if (proven) {
    first.restarter.proven();
    // The 15 minutes count from adoption, even if the old turn ran longer.
    h.clock.advance(16 * MIN);
  }
  if (acrossBeforeBoot) {
    first.restarter.request({ release: 'C' });
    s.result('completed');
    await tick();
    assert.equal(kept.size, 0);
    h.clock.advance(MIN);
  }

  const secondRelease = acrossBeforeBoot ? 'C' : rollback ? 'A' : 'B';
  const second = boot(secondRelease, rollback);
  if (!acrossBeforeBoot) {
    assert.equal(second.runner.has(t.id), false);
    assert.equal(second.adapter.sessions.length, 0);
    if (userFirst) h.runner.send(t.id, 'Please stop here', [], { queue: true });
    s.result('completed');
    await tick();
    assert.equal(kept.size, 0);
    assert.ok(second.runner.adopt(t.id));
    second.restarter.resumeAdopted(t.id);
  }
  const expected = userFirst ? 'Please stop here' : 'Check the update';
  assert.equal(second.adapter.sessions.length, 1);
  assert.equal(second.adapter.last.sent.length, 1);
  assert.ok(second.adapter.last.sent[0].text.endsWith(expected));
  if (acrossBeforeBoot) assert.match(second.adapter.last.sent[0].text, /Release B isn't running \(this is C\)/);
  if (rollback) assert.ok(second.adapter.last.sent[0].text.includes(ROLLBACK_NOTE));

  // A repeated notification and another startup don't send it again.
  second.restarter.resumeAdopted(t.id);
  const third = boot(secondRelease);
  assert.equal(third.adapter.sessions.length, 0);
  const events = third.runner.events(t.id).events;
  const messages = events.filter((e) => e.type === 'user.message');
  assert.deepEqual(messages.map((e) => e.origin), [undefined, userFirst ? undefined : 'runner']);
  const notes = events.filter((e) => e.type === 'system.note').map((e) => e.text).filter((s) => s.startsWith('Runner restarted'));
  assert.equal(notes.length, 1);
  if (userFirst) assert.match(notes[0], /Not carrying on by itself: a message was sent to this thread/);
});

for (const alreadyDeferred of [false, true]) test(`a thread arriving before the primary listens gets its ${alreadyDeferred ? 'deferred' : 'new'} resume, counted from its arrival`, async () => {
  const { h, t, s, kept, start, boot } = await deferredResume();
  if (alreadyDeferred) boot('B').restarter.proven();
  h.clock.advance(40 * MIN);
  const next = start('B');
  next.runner.holdWaits = true;
  const handover = handoverResumes(next.runner, () => next.restarter, h.clock);
  assert.equal(next.runner.has(t.id), false);

  h.clock.advance(MIN);
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(handover.adopt(t.id));
  assert.equal(next.adapter.sessions.length, 0, 'the primary has yet to listen');

  handover.ready();
  assert.deepEqual(next.adapter.last?.sent.map((m) => m.text), ['Check the update']);
  next.restarter.resumeAdopted(t.id);
  assert.equal(next.adapter.last.sent.length, 1);
});

for (const downtime of [1, 15]) test(`startup checks the age of a deferred resume after a ${downtime}-minute shutdown from the old runner's last activity`, async () => {
  const { h, t, kept, boot } = await deferredResume();
  boot('B').restarter.proven();
  h.clock.advance(30 * MIN);
  await h.runner.shutdown();
  kept.clear();
  h.clock.advance(downtime * MIN);

  const next = boot('B');
  if (downtime === 1) {
    assert.equal(next.adapter.last.sent[0].text, 'Check the update');
  } else {
    assert.equal(next.adapter.sessions.length, 0);
    const note = next.runner.events(t.id).events.at(-1);
    assert.equal(note?.type, 'system.note');
    assert.match(note.text, /Not carrying on by itself: the request is more than 15 minutes old/);
  }
});

for (const { name, delay, parked } of [
  { name: 'within the 15 minutes', delay: MIN },
  { name: 'two days later', delay: 2 * 24 * 60 * MIN },
  { name: 'while archived', delay: MIN, parked: 'archive' },
  { name: 'while snoozed', delay: MIN, parked: 'snooze' },
]) test(`a deferred resume an older rollback already sent is discarded quietly ${name}`, async () => {
  const { h, t, kept, boot } = await deferredResume();
  boot('B');
  await h.runner.shutdown();
  kept.clear();

  const { file, restore } = hideDeferredResumes(h);
  const older = boot('A', true);
  assert.equal(older.adapter.last.sent[0].text, `Note from the runner: ${ROLLBACK_NOTE} Release B isn't running (this is A), so the change it carries isn't live. Check tb logs before going on. Your message for after the restart follows.\n\nCheck the update`);
  older.adapter.last.init();
  older.adapter.last.result('completed');
  if (parked === 'archive') older.runner.update({ threadId: t.id, archived: true });
  if (parked === 'snooze') older.runner.update({ threadId: t.id, snoozedUntil: new Date(h.clock.now() + 60 * MIN).toISOString() });
  restore();

  h.clock.advance(delay);
  const next = boot('D');
  assert.equal(next.adapter.sessions.length, 0);
  const events = next.runner.events(t.id).events;
  assert.equal(events.filter((e) => e.type === 'user.message' && e.origin === 'runner').length, 1);
  assert.equal(events.filter((e) => e.type === 'system.note' && e.text.startsWith('Runner restarted')).length, 1, 'only the older runner wrote a restart note');
  assert.equal(fs.existsSync(file), false);
});

test('another automatic message with the same text does not stand in for a deferred resume', async () => {
  const { h, t, kept, boot } = await deferredResume();
  boot('B').restarter.proven();
  await h.runner.shutdown();
  kept.clear();

  const older = primary(h, []);
  older.runner.send(t.id, 'Check the update', [], { origin: 'runner', wakeReason: 'The app restarted' });
  older.adapter.last.init();
  older.adapter.last.result('completed');
  h.clock.advance(MIN);

  const next = boot('B');
  assert.equal(next.adapter.last.sent[0].text, 'Check the update');
});

for (const automatic of [false, true]) test(`crash recovery tells unsent ${automatic ? 'automatic' : 'user'} input from the queue apart before a resume`, async () => {
  const { h, t, kept, boot } = await deferredResume();
  boot('B').restarter.proven();
  h.runner.send(t.id, 'Stop here', [], { queue: true, ...(automatic ? { origin: 'runner' } : {}) });
  h.runner.flush();
  // The old runner dies before it can send the queued message.
  kept.clear();
  h.clock.advance(MIN);
  const next = boot('B');
  const events = next.runner.events(t.id).events;
  assert.ok(events.some((e) => e.type === 'system.note' && e.queuedUserInput === !automatic && e.text.includes('Stop here')));
  if (automatic) assert.equal(next.adapter.last.sent[0].text, 'Check the update');
  else {
    // Nor does it carry on by itself over the words it never sent.
    next.runner.carryOnStopped(t.id);
    assert.equal(next.adapter.sessions.length, 0);
    assert.ok(events.some((e) => e.type === 'system.note' && e.text.includes('a message was sent to this thread after the restart was asked for')));
  }
});

test('a resume an older rollback queued behind saved user input stays queued only once', async () => {
  const { h, t, kept, boot } = await deferredResume();
  boot('B');
  await h.runner.shutdown();
  kept.clear();
  const { file, restore } = hideDeferredResumes(h);
  const recordFile = threadFile(h, t.id);
  const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  const input = h.runner.events(t.id).events.find((e) => e.type === 'user.message')!;
  fs.writeFileSync(recordFile, JSON.stringify({ ...rec, interruptedMessages: [input.seq] }));
  const older = boot('A', true);
  assert.equal(older.adapter.sessions.length, 0);
  assert.equal(older.runner.queuedMessages(t.id).length, 1);
  restore();
  h.clock.advance(MIN);

  const next = boot('D');
  assert.deepEqual(next.runner.queuedMessages(t.id), older.runner.queuedMessages(t.id));
  assert.equal(next.adapter.sessions.length, 0);
  assert.equal(fs.existsSync(file), false);
});

test('a rollback updates a queued resume rather than queueing a second one', async () => {
  const { h, t, kept, boot } = await deferredResume();
  await h.runner.shutdown();
  kept.clear();
  const file = threadFile(h, t.id);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const input = h.runner.events(t.id).events.find((e) => e.type === 'user.message')!;
  fs.writeFileSync(file, JSON.stringify({ ...rec, interruptedMessages: [input.seq] }));

  const first = boot('B');
  const [queued] = first.runner.queuedMessages(t.id);
  assert.equal(queued.text, 'Check the update');
  const rollback = boot('A', true);
  const resumed = rollback.runner.queuedMessages(t.id);
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].turnId, queued.turnId);
  assert.ok(resumed[0].text.includes(ROLLBACK_NOTE));
});

test('a failed deferred save leaves ready resumes free to go and is tried again', async (context) => {
  const { h, t, s, kept, boot } = await deferredResume();
  const before = primary(h, [...kept]);
  const ready = before.runner.create({ text: 'Ready', accountId: 'claude-3' }).thread;
  before.adapter.last.init();
  before.adapter.last.result('completed');
  const requestFile = restartPath(h.home);
  const request: RestartFile = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  request.resumes.push({ threadId: ready.id, text: 'Resume now', requestedAt: request.requestedAt });
  fs.writeFileSync(requestFile, JSON.stringify(request));
  const file = deferredFile(h);
  const rename = fs.renameSync;
  const locked = context.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === file) throw Object.assign(new Error('file is locked'), { code: 'EBUSY' });
    return rename(...args);
  });

  const first = boot('B');
  assert.equal(first.adapter.last.sent[0].text, 'Resume now');
  assert.equal(fs.existsSync(requestFile), false);
  assert.equal(fs.existsSync(file), false);
  h.clock.advance(1_000);
  locked.mock.restore();
  h.clock.advance(2_000);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].threadId, t.id);
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(first.runner.adopt(t.id));
  first.restarter.resumeAdopted(t.id);
  assert.equal(first.adapter.last.sent[0].text, 'Check the update');
});

test('a failed deferred cleanup still resumes once and is tried again', async (context) => {
  const { h, t, s, kept, boot } = await deferredResume();
  const next = boot('B');
  next.restarter.proven();
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(next.runner.adopt(t.id));
  const file = deferredFile(h);
  const remove = fs.rmSync;
  const locked = context.mock.method(fs, 'rmSync', (...args: Parameters<typeof fs.rmSync>) => {
    if (args[0] === file) throw new Error('file is locked');
    return remove(...args);
  });
  next.restarter.resumeAdopted(t.id);
  next.restarter.resumeAdopted(t.id);
  assert.deepEqual(next.adapter.last.sent.map((m) => m.text), ['Check the update']);
  assert.ok(fs.existsSync(file));
  h.clock.advance(1_000);
  assert.ok(fs.existsSync(file), 'the first retry still hit the lock');
  locked.mock.restore();
  h.clock.advance(2_000);
  assert.equal(fs.existsSync(file), false);
  assert.equal(boot('B').adapter.sessions.length, 0);
});

// Once it hands over in turn, the next primary owns the file: a draining
// runner writing what it last knew would undo that one's changes.
test('a runner that has begun restarting leaves the deferred file to the next one', async () => {
  const { h, t, boot } = await deferredResume();
  const first = boot('B');
  const saved = fs.readFileSync(deferredFile(h), 'utf8');
  first.restarter.request({ release: 'C' });
  first.runner.publish({ method: 'thread.deleted', params: { threadId: t.id } });
  assert.equal(fs.readFileSync(deferredFile(h), 'utf8'), saved);
});

test("a deleted thread's deferred resume is dropped", async () => {
  const { h, t, boot } = await deferredResume();
  const first = boot('B');
  assert.ok(fs.existsSync(deferredFile(h)));
  first.runner.publish({ method: 'thread.deleted', params: { threadId: t.id } });
  assert.equal(fs.existsSync(deferredFile(h)), false);
});

for (const archived of [false, true]) test(`a deferred resume an older rollback declined ${archived ? 'while archived' : 'after a user message'} is discarded quietly`, async () => {
  const { h, t, kept, boot } = await deferredResume('planned-release');
  boot('B');
  await h.runner.shutdown();
  kept.clear();

  const { file, restore } = hideDeferredResumes(h);
  const before = primary(h, []);
  if (archived) {
    before.runner.update({ threadId: t.id, archived: true });
  } else {
    before.runner.send(t.id, 'Please stop here');
    before.adapter.last.init();
    before.adapter.last.result('completed');
  }
  const older = boot('A', true);
  assert.equal(older.adapter.sessions.length, 0);
  const note = older.runner.events(t.id).events.at(-1);
  assert.equal(note?.type, 'system.note');
  assert.match(note.text, /Not carrying on by itself/);
  if (archived) older.runner.update({ threadId: t.id, archived: false });
  restore();

  h.clock.advance(MIN);
  const next = boot('D');
  assert.equal(next.adapter.sessions.length, 0);
  const notes = next.runner.events(t.id).events.filter((e) => e.type === 'system.note' && e.text.startsWith('Runner restarted'));
  assert.deepEqual(notes, [note]);
  assert.equal(fs.existsSync(file), false);
});

test("a deferred resume's age counts from the old runner's last event when it died mid-turn", async () => {
  const { h, s, kept, boot } = await deferredResume();
  boot('B').restarter.proven();
  h.clock.advance(20 * MIN);
  s.text('m1:0', 'still working');
  h.runner.flush();
  // The old runner dies: no shutdown to record its last activity.
  kept.clear();
  h.clock.advance(MIN);
  const next = boot('B');
  assert.equal(next.adapter.last.sent[0].text, 'Check the update');
});

test('a thread that comes across once a restart has begun leaves its resume to the next runner', async () => {
  const { h, t, s, kept, boot } = await deferredResume();
  const first = boot('B');
  first.restarter.request({ release: 'C' });
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(first.runner.adopt(t.id));
  first.restarter.resumeAdopted(t.id);
  assert.equal(first.adapter.sessions.length, 0);
  await first.runner.shutdown();
  h.clock.advance(MIN);
  const next = boot('C');
  assert.match(next.adapter.last.sent[0].text, /\n\nCheck the update$/);
  const notes = next.runner.events(t.id).events.filter((e) => e.type === 'system.note' && e.text.startsWith('Runner restarted'));
  assert.equal(notes.length, 1);
});

test('an unreadable deferred file is left alone rather than written over', async (context) => {
  const { h, t, kept, boot } = await deferredResume();
  boot('B').restarter.proven();
  const file = deferredFile(h);
  const saved = fs.readFileSync(file, 'utf8');
  // Another restart with a resume for another kept thread, which would be saved.
  const at = new Date(h.clock.now()).toISOString();
  kept.add('other');
  fs.writeFileSync(restartPath(h.home), JSON.stringify({ when: 'idle', requestedAt: at, fromVersion: 'B', resumes: [{ threadId: 'other', text: 'Other', requestedAt: at }] }));
  const read = fs.readFileSync;
  const locked = context.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error('file is busy'), { code: 'EBUSY' });
    return read(...args);
  });
  const next = boot('B');
  next.runner.publish({ method: 'thread.deleted', params: { threadId: t.id } });
  locked.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

test("a rollback's notice isn't repeated when the thread comes across on a later release", async () => {
  const { t, s, kept, boot } = await deferredResume();
  boot('B');
  boot('A', true);
  const next = boot('C');
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(next.runner.adopt(t.id));
  next.restarter.resumeAdopted(t.id);
  const sent = next.adapter.last.sent[0].text;
  assert.ok(!sent.includes(ROLLBACK_NOTE));
  assert.match(sent, /Release B isn't running \(this is C\)/);
});

for (const again of [false, true]) test(`a rollback's replay of a deferred resume is only a replay on the start that rolled back${again ? ', not on a later rollback' : ''}`, async (context) => {
  const { h, t, s, kept, boot } = await deferredResume();
  boot('B');
  const rollback = boot('A', true);
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(rollback.runner.adopt(t.id));
  // The file can't be updated after the resume goes.
  const file = deferredFile(h);
  const remove = fs.rmSync;
  context.mock.method(fs, 'rmSync', (...args: Parameters<typeof fs.rmSync>) => {
    if (args[0] === file) throw new Error('file is locked');
    return remove(...args);
  });
  rollback.restarter.resumeAdopted(t.id);
  assert.ok(rollback.adapter.last.sent[0].text.includes(ROLLBACK_NOTE));
  rollback.restarter.stopping();
  context.mock.restoreAll();
  h.clock.advance(MIN);
  const next = boot('A', again);
  assert.equal(next.adapter.sessions.length, 0);
  const events = next.runner.events(t.id).events;
  assert.equal(events.filter((e) => e.type === 'user.message' && e.origin === 'runner').length, 1);
  assert.equal(events.filter((e) => e.type === 'system.note' && e.text.startsWith('Runner restarted')).length, 1);
});

test('a deferred file unreadable at startup is read again before it is next written', async (context) => {
  const { h, t, s, kept, boot } = await deferredResume();
  boot('B').restarter.proven();
  const file = deferredFile(h);
  const at = new Date(h.clock.now()).toISOString();
  kept.add('other');
  fs.writeFileSync(restartPath(h.home), JSON.stringify({ when: 'idle', requestedAt: at, fromVersion: 'B', resumes: [{ threadId: 'other', text: 'Other', requestedAt: at }] }));
  const read = fs.readFileSync;
  const locked = context.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error('file is busy'), { code: 'EBUSY' });
    return read(...args);
  });
  const next = boot('B');
  s.result('completed');
  await tick();
  assert.ok(next.runner.adopt(t.id));
  next.restarter.resumeAdopted(t.id);
  assert.equal(next.adapter.sessions.length, 0, 'not known here yet');
  locked.mock.restore();
  h.clock.advance(1_000);
  // Both the one it read and the one it added are kept, and the one whose
  // thread came across meanwhile goes.
  assert.equal(next.adapter.last.sent[0].text, 'Check the update');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((r: { threadId: string }) => r.threadId), ['other']);
});

test('a thread that comes across while the deferred file is unreadable gets its resume once it can be read, counted from its arrival', async (context) => {
  const { h, t, s, boot } = await deferredResume();
  boot('B').restarter.proven();
  const file = deferredFile(h);
  const read = fs.readFileSync;
  const locked = context.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error('file is busy'), { code: 'EBUSY' });
    return read(...args);
  });
  h.clock.advance(40 * MIN);
  const next = boot('B');
  s.result('completed');
  await tick();
  assert.ok(next.runner.adopt(t.id));
  next.restarter.resumeAdopted(t.id);
  assert.equal(next.adapter.sessions.length, 0);
  locked.mock.restore();
  h.clock.advance(1_000);
  assert.equal(next.adapter.last.sent[0].text, 'Check the update');
  assert.equal(fs.existsSync(file), false);
});

test('a thread that comes across while a handover is starting still gets its resume, once', async () => {
  const { h, t, s, kept, boot } = await deferredResume();
  const first = boot('B');
  // Something else is busy on first, so the next restart hands over.
  const busy = first.runner.create({ text: 'Busy', accountId: 'claude-3' }).thread;
  first.adapter.last.init();
  const handOvers: string[][] = [];
  const restarter = new Restarter({
    runner: first.runner, home: h.home, clock: h.clock, log: nullLogger, version: 'B', release: 'B',
    restart: () => assert.fail('expected a handover'), canHandOver: () => true, handOver: (keeps) => handOvers.push(keeps), elsewhere: (id) => kept.has(id),
  });
  restarter.resumeAfterRestart();
  assert.deepEqual(restarter.request({ release: 'C' }).handover?.keeps, [busy.id]);
  s.result('completed');
  await tick();
  assert.ok(first.runner.adopt(t.id));
  restarter.resumeAdopted(t.id);
  assert.equal(first.adapter.last.sent[0].text, 'Check the update');
  // The next runner finds it still in the file, and knows it went.
  h.clock.advance(MIN);
  const next = boot('C');
  assert.equal(next.adapter.sessions.filter((x) => x.sent.some((m) => m.text.endsWith('Check the update'))).length, 0);
});

test('rollback details survive another start before a deferred resume with no release asked for', async () => {
  const { t, s, kept, boot } = await deferredResume(null);
  boot('B');
  assert.equal(boot('A', true).adapter.sessions.length, 0);
  const next = boot('A');
  s.result('completed');
  await tick();
  assert.equal(kept.size, 0);
  assert.ok(next.runner.adopt(t.id));
  next.restarter.resumeAdopted(t.id);
  assert.ok(next.adapter.last.sent[0].text.includes(ROLLBACK_NOTE));
  assert.ok(next.runner.events(t.id).events.some((e) => e.type === 'system.note' && e.text.includes(ROLLBACK_NOTE)));
});

test('a message to a thread that background work is holding starts at once on the old runner', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  // Background work keeps it after the turn.
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'npm test' }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  assert.deepEqual(handed, []);
  // Waiting for the work to end could take half an hour, with Alex's answer
  // unread and his card still open.
  h.runner.send(t.id, 'how did it go?');
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].text, 'how did it go?');
  assert.equal(h.runner.get(t.id).status, 'running');
  // It still moves across once the turn and the work are over.
  s.result('completed');
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(20_000); // past the wake grace
  await tick();
  assert.deepEqual(handed, [t.id]);
  const b = primary(h, [t.id]);
  b.runner.adopt(t.id);
  b.runner.send(t.id, 'and then');
  assert.equal(b.adapter.last.opts.resume, true);
  assert.equal(b.adapter.last.opts.sessionId, s.opts.sessionId);
});

test('a message queued during the turn starts on the old runner if background work outlives the turn', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'npm test' }] });
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  h.runner.send(t.id, 'next thing', [], { queue: true });
  s.result('completed');
  await tick();
  assert.deepEqual(handed, []);
  assert.equal(s.sent.at(-1)?.text, 'next thing');
});

test('a message to a thread on its way across waits for the new runner', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'npm run dev' }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN, checkMs: MIN });
  // The limit passes: the runner starts letting go of it, which stops the
  // work. Starting a turn now would be on a CLI that's leaving.
  h.clock.advance(30 * MIN);
  h.runner.send(t.id, 'how did it go?');
  assert.equal(s.sent.length, 1);
  await tick();
  assert.deepEqual(handed, [t.id]);
  const b = primary(h, [t.id]);
  b.runner.adopt(t.id);
  assert.equal(b.adapter.last.sent[0].text, 'how did it go?');
});

test('background work holds a kept thread for backgroundMs after its turn, then is stopped with a note', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'npm run dev' }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN, checkMs: MIN });
  h.clock.advance(29 * MIN);
  await tick();
  assert.deepEqual(handed, []);
  assert.equal(s.ended, false);
  h.clock.advance(MIN);
  await tick();
  assert.deepEqual(handed, [t.id]);
  assert.equal(s.endedHard, true);
  const notes = h.events(t.id).filter((e) => e.type === 'system.note').map((e) => e.text);
  assert.ok(notes.some((n) => /Stopped background work.*npm run dev/.test(n)), notes.join('\n'));
});

// A kept thread whose background work has just been stopped at the limit,
// and the new runner, which hasn't loaded it yet.
async function stoppedAtTheLimit(h: Harness, description = 'Wait for the scan') {
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN, checkMs: MIN });
  h.clock.advance(30 * MIN);
  await tick();
  assert.deepEqual(handed, [t.id]);
  return { t, b: primary(h, [t.id]) };
}

test('a thread whose background work a handover stopped is woken once on the new runner', async () => {
  const h = makeHarness();
  const { t, b } = await stoppedAtTheLimit(h);
  b.runner.adopt(t.id);
  const sent = b.adapter.last.sent;
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /stopped this background job/);
  assert.match(sent[0].text, /Wait for the scan/);
  const message = b.runner.events(t.id, {}).events.filter((e) => e.type === 'user.message').at(-1) as any;
  assert.equal(message.origin, 'runner');
  // Told, so a later start or look doesn't say it again.
  b.adapter.last.init();
  b.adapter.last.result('completed');
  await tick();
  b.runner.tellStoppedWork();
  assert.equal(b.adapter.last.sent.length, 1);
});

test('a thread put away after its background work stopped is left alone', async () => {
  const h = makeHarness();
  const { t, b } = await stoppedAtTheLimit(h);
  const rec = JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8'));
  rec.archivedAt = new Date(h.clock.now()).toISOString();
  fs.writeFileSync(threadFile(h, t.id), JSON.stringify(rec));
  b.runner.adopt(t.id);
  assert.equal(b.adapter.sessions.length, 0);
  assert.ok(b.runner.get(t.id).archivedAt, 'still archived');
});

test('a stopped wait started again wakes the thread at most three times until someone writes', async () => {
  const h = makeHarness();
  const { t, b } = await stoppedAtTheLimit(h);
  const stopAgainOn = async (r: ReturnType<typeof primary>) => {
    r.runner.adopt(t.id);
    const texts = r.adapter.sessions.flatMap((s: any) => s.sent.map((m: any) => m.text as string));
    const s = r.adapter.last;
    if (!texts.length) return { texts, next: undefined };
    s.init();
    s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Wait for the scan' }] });
    s.result('completed');
    await r.runner.shutdown();
    return { texts, next: primary(h, [t.id]) };
  };
  const first = await stopAgainOn(b);
  assert.equal(first.texts.length, 1);
  assert.doesNotMatch(first.texts[0], /won't wake/);
  const second = await stopAgainOn(first.next!);
  assert.equal(second.texts.length, 1);
  const third = await stopAgainOn(second.next!);
  assert.equal(third.texts.length, 1);
  assert.match(third.texts[0], /won't wake this thread for this again/);
  const last = third.next!;
  last.runner.adopt(t.id);
  assert.equal(last.adapter.sessions.length, 0, 'not a fourth time');
  const notes = last.runner.events(t.id, {}).events.filter((e) => e.type === 'system.note').map((e) => (e as any).text as string);
  assert.match(notes.at(-1)!, /Not waking this thread/);
  // Someone writing starts the count again (sendTo clears it).
  last.runner.send(t.id, 'carry on');
  await last.runner.shutdown();
  assert.equal(JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8')).stoppedWorkWakes, undefined);
});

test('a thread whose background work a plain restart stopped is told once the next runner is up', async () => {
  const h = makeHarness();
  create(h);
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Wait for the scan' }] });
  s.result('completed');
  await h.runner.shutdown();
  const b = primary(h, []);
  assert.equal(b.adapter.sessions.length, 0, 'not before it is listening');
  b.runner.tellStoppedWork();
  assert.match(b.adapter.last.sent[0].text, /Wait for the scan/);
});

test('a runner away for more than a day leaves a note rather than waking the thread', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Wait for the scan' }] });
  s.result('completed');
  await h.runner.shutdown();
  const rec = JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8'));
  rec.stoppedWork.at = new Date(Date.parse(rec.stoppedWork.at) - 25 * 60 * MIN).toISOString();
  fs.writeFileSync(threadFile(h, t.id), JSON.stringify(rec));
  const b = primary(h, []);
  b.runner.tellStoppedWork();
  assert.equal(b.adapter.sessions.length, 0);
  const notes = b.runner.events(t.id, {}).events.filter((e) => e.type === 'system.note').map((e) => (e as any).text as string);
  assert.match(notes.at(-1)!, /Not waking this thread.*more than a day/);
});

test('by default a background wait is held for 4 hours after its last turn, so an update does not cut it off', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'Wait for the scan' }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), checkMs: MIN });
  h.clock.advance(239 * MIN);
  await tick();
  assert.deepEqual(handed, []);
  assert.equal(s.ended, false);
  h.clock.advance(MIN);
  await tick();
  assert.deepEqual(handed, [t.id]);
});

test('a thread kept in use goes across once it has been on the old runner 12 hours and gone quiet for 30 minutes', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'npm run dev' }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), checkMs: MIN });
  // Someone keeps using it, so the 4 hours never pass.
  for (const hours of [3, 3, 3, 2.75]) {
    h.clock.advance(hours * 60 * MIN);
    await tick();
    h.runner.send(t.id, 'one more thing');
    s.result('completed');
    await tick();
  }
  // 11 hours 45 in. Twelve hours pass, but it was only just used.
  h.clock.advance(29 * MIN);
  await tick();
  assert.deepEqual(handed, []);
  h.clock.advance(MIN);
  await tick();
  assert.deepEqual(handed, [t.id]);
});

test('an approval holds a kept thread until it is answered', async () => {
  const h = makeHarness();
  const t = h.runner.create({ text: 'edit it', accountId: 'claude-3', permissionMode: 'ask' }).thread;
  const s = h.adapter.last;
  s.init();
  const decision = s.sink.requestApproval({ toolUseId: 'tu1', name: 'Bash', title: 'rm -rf build', input: { command: 'rm -rf build' }, canAlwaysAllow: true, signal: new AbortController().signal });
  const approvalId = (h.events(t.id).find((e) => e.type === 'approval.requested') as any).approvalId;
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  h.runner.respondApproval({ threadId: t.id, approvalId, decision: 'allow' });
  assert.equal((await decision).decision, 'allow');
  assert.deepEqual(handed, []);
  s.result('completed');
  await tick();
  assert.deepEqual(handed, [t.id]);
});

test('a card nobody answers lapses after cardMs on a draining runner: the turn stops, the thread goes across and is told to ask again', async () => {
  const h = makeHarness();
  const t = h.runner.create({ text: 'look at the logs', accountId: 'claude-3', permissionMode: 'ask' }).thread;
  const s = h.adapter.last;
  s.init();
  s.text('a1', 'Listing the logs.');
  const decision = s.sink.requestApproval({ toolUseId: 'tu1', name: 'Bash', title: 'ls -la logs', input: { command: 'ls -la logs' }, canAlwaysAllow: true, signal: new AbortController().signal });
  const approvalId = h.events(t.id).find((e) => e.type === 'approval.requested').approvalId as string;
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), checkMs: MIN });
  const b = primary(h, [t.id]);
  h.clock.advance(29 * MIN);
  await tick();
  assert.deepEqual(handed, [], 'still answerable under the limit');
  h.clock.advance(2 * MIN);
  await tick();
  const answer = await decision;
  assert.equal(answer.decision, 'expired');
  assert.ok(h.events(t.id).some((e) => e.type === 'approval.resolved' && e.approvalId === approvalId && e.decision === 'expired'));
  assert.ok(h.events(t.id).some((e) => e.type === 'system.note' && /lapsed/.test(e.text) && /ls -la logs/.test(e.text)));
  // Mike's late answer is refused, not acted on: the old runner has let go
  // (the stopped turn ended at once here), and the new one has no such card.
  assert.deepEqual(handed, [t.id]);
  assert.throws(() => h.runner.respondApproval({ threadId: t.id, approvalId, decision: 'allow' }), /handing over/);
  assert.equal(h.adapter.sessions.length, 1, 'nothing more started on the old runner');
  b.runner.adopt(t.id);
  const sent = b.adapter.last.sent;
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /lapsed unanswered[\s\S]*ls -la logs[\s\S]*ask again/);
  assert.throws(() => b.runner.respondApproval({ threadId: t.id, approvalId, decision: 'allow' }), /no longer pending/);
});

test("a subagent's card nobody answers lapses too, and frees a thread held by nothing else", async () => {
  const h = makeHarness();
  const t = h.runner.create({ text: 'look around', accountId: 'claude-3', permissionMode: 'ask' }).thread;
  const s = h.adapter.last;
  s.init();
  s.text('a1', 'Starting a helper.');
  s.out({ kind: 'tasks', tasks: [{ id: 'g1', type: 'local_agent', kind: 'agent', description: 'Explore' }] });
  s.result('completed');
  await tick();
  // The subagent's card, with no turn of the agent's open.
  const decision = s.sink.requestApproval({ name: 'Bash', title: 'cat notes', input: { command: 'cat notes' }, canAlwaysAllow: false, signal: new AbortController().signal });
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), checkMs: MIN, agentMs: 60 * MIN });
  h.clock.advance(31 * MIN);
  await tick();
  assert.equal((await decision).decision, 'expired');
  s.out({ kind: 'tasks', tasks: [] });
  await tick();
  h.clock.advance(MIN);
  await tick();
  assert.deepEqual(handed, [t.id]);
});

test('a thread left by a draining runner that died is adopted as after a crash', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  h.runner.flush();
  // The old runner is gone mid-turn; thread.json still says running.
  const b = primary(h, [t.id]);
  const adopted = b.runner.adopt(t.id, { crashed: true })!;
  assert.equal(adopted.status, 'stopped');
  const last = b.notes.filter((n) => n.method === 'thread.event').map((n: any) => n.params.event).at(-1);
  assert.equal(last.type, 'turn.completed');
  assert.equal(last.outcome, 'interrupted');
});

test('a kept thread hibernated until the runner restarts wakes when it comes across', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  h.runner.update({ threadId: t.id, snoozedUntil: 'restart' });
  s.result('interrupted');
  await tick();
  assert.deepEqual(handed, [t.id]);
  const b = primary(h, [t.id]);
  const adopted = b.runner.adopt(t.id)!;
  assert.equal(adopted.snoozedUntil, undefined);
  assert.equal(adopted.snoozedUntilRestart, undefined);
});

test('Peers: a draining runner\'s threads are marked onOldRunner, its usage readings come here, and changes are told', async () => {
  const h = makeHarness();
  const home = h.home;
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(home, { pid: 424242, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  let notify: (m: string, p: any) => void = () => {};
  const client = {
    call: async (method: string) => {
      if (method === 'drain.hello') return { threads: ['t-old'], version: 'old' };
      if (method === 'threads.list') return { threads: [{ id: 't-old', title: 'Old', status: 'running', lastActivityAt: '2026-01-01T00:00:00Z' }] };
      return {};
    },
    onNotification: (fn: (m: string, p: any) => void) => ((notify = fn), () => {}),
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  };
  const published: any[] = [];
  const readings: string[] = [];
  let changes = 0;
  const peers = new Peers({
    home,
    token: 't',
    log: nullLogger,
    runner: { adopt: () => undefined, publish: (n) => published.push(n), waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => client as any,
    alive: () => true,
    usage: (accountId) => readings.push(accountId),
    onChange: () => changes++,
  });
  assert.deepEqual([...(await peers.connectAll())], ['t-old']);
  assert.equal(changes, 1);
  assert.equal(peers.find('t-old')!.onOldRunner, true);
  notify('thread.updated', { thread: { id: 't-old', title: 'Old', status: 'idle', lastActivityAt: '2026-01-01T00:01:00Z' } });
  assert.equal(published.at(-1).params.thread.onOldRunner, true);
  notify('drain.usage', { accountId: 'claude-3', reading: { windows: [] } });
  assert.deepEqual(readings, ['claude-3']);
  notify('drain.handedOver', { threadId: 't-old' });
  assert.equal(changes, 2);
  assert.deepEqual(peers.status()[0].threads, []);
});

test('subagents hold a kept thread until they finish (up to agentMs); shells only for backgroundMs', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  const s = h.adapter.last;
  s.init();
  s.out({ kind: 'tasks', tasks: [{ id: 'a1', type: 'local_agent', kind: 'agent', description: 'Build the worktree feature' }] });
  s.result('completed');
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN, agentMs: 240 * MIN, checkMs: MIN });
  // Past the shells' limit, the subagent still holds it.
  h.clock.advance(60 * MIN);
  await tick();
  assert.deepEqual(handed, []);
  assert.equal(s.ended, false);
  // It finishes; the thread goes across without anything being stopped.
  s.out({ kind: 'tasks', tasks: [] });
  h.clock.advance(20_000);
  await tick();
  h.clock.advance(MIN);
  await tick();
  assert.deepEqual(handed, [t.id]);
  assert.equal(s.endedHard, false);
});

test('Peers: once closed (this runner is draining), a thread coming across is not taken in here', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 434343, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  let notify: (m: string, p: any) => void = () => {};
  const client = {
    call: async (method: string) => (method === 'drain.hello' ? { threads: ['t-old'] } : method === 'threads.list' ? { threads: [{ id: 't-old', title: 'Old', lastActivityAt: '' }] } : {}),
    onNotification: (fn: (m: string, p: any) => void) => ((notify = fn), () => {}),
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  };
  const adopted: string[] = [];
  const peers = new Peers({ home: h.home, token: 't', log: nullLogger, runner: { adopt: (id) => (adopted.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} }, sweep: async () => {}, connect: async () => client as any, alive: () => true });
  await peers.connectAll();
  peers.startAdopting();
  peers.close();
  notify('drain.handedOver', { threadId: 't-old' });
  assert.deepEqual(adopted, []);
});

test("the phone's commands to a thread on neither runner yet say it's still moving, not that it isn't there", async () => {
  const h = makeHarness();
  const here = create(h).thread;
  const moving = new RpcError(ErrorCode.busy, 'That thread is still moving');
  const host = phoneCommands(h.runner, { owns: () => false, call: async () => assert.fail('no runner has it'), notHereYet: () => moving });
  const said = async (f: () => unknown) => assert.rejects(async () => f(), (e) => e === moving);
  await said(() => host.send('away', 'hello', [], { origin: 'phone' }));
  await said(() => host.respondApproval({ threadId: 'away', approvalId: 'a1', decision: 'allow' }));
  await said(() => host.update({ threadId: 'away', archived: true }));
  await said(() => host.startFollowUp!({ threadId: 'away', index: 0, text: 'Ship it', origin: 'phone' } as never));
  await host.update({ threadId: here.id, title: 'Named' });
  assert.equal(h.runner.get(here.id).title, 'Named', 'one here is reached whatever the list says');
});

test("the phone's commands reach a thread a draining runner still has", async () => {
  // 28 Oct: the phone's markSeen for a thread finishing its turn on the
  // old runner went to the primary's own runner and failed, again and
  // again, with "Thread not found".
  const { phoneCommands } = await import('../../src/handover.ts');
  const h = makeHarness();
  const idle = create(h, 'idle one').thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  const busy = create(h, 'busy one').thread;
  h.adapter.last.init();
  await h.runner.beginDrain([busy.id], { onHandedOver: () => {}, backgroundMs: 30 * MIN });
  const b = primary(h, [busy.id]);
  const sent: [string, Record<string, unknown>][] = [];
  let moved = false;
  const remote = {
    owns: (id: string) => id === busy.id,
    call: async (_id: string, method: string, params: Record<string, unknown>) => {
      if (moved) {
        // The handover's notification lands first, then the answer.
        b.runner.adopt(busy.id);
        throw new RpcError(ErrorCode.moved, 'moved');
      }
      sent.push([method, params]);
      return {};
    },
  };
  const host = phoneCommands(b.runner, remote);
  await host.send(busy.id, 'from my phone', [], { origin: 'phone' });
  await host.markSeen(busy.id);
  await host.update({ threadId: busy.id, archived: true });
  await host.respondApproval({ threadId: busy.id, approvalId: 'a1', decision: 'allow' });
  await host.share(busy.id, { access: 'link' });
  await host.listReviews!(busy.id);
  await host.getReview!(busy.id, 'review-id');
  await host.respondReview!(busy.id, 'review-id', 2, { pickedId: 'A', notes: {} });
  assert.deepEqual(sent.map(([m]) => m), ['threads.send', 'threads.markSeen', 'threads.update', 'approvals.respond', 'threads.share', 'reviews.list', 'reviews.get', 'reviews.respond']);
  assert.deepEqual(sent[7][1], { threadId: busy.id, reviewId: 'review-id', revision: 2, draft: { pickedId: 'A', notes: {} } });
  assert.deepEqual(sent[0][1], { threadId: busy.id, text: 'from my phone', origin: 'phone' });
  assert.ok((sent[1][1].seq as number) >= Number.MAX_SAFE_INTEGER, 'seen up to whatever it has');
  // The main Mac's tool note keeps why it woke the thread (reviews, 13 Dec 2026).
  await host.send(busy.id, 'CI is red', [], { origin: 'runner', wakeReason: 'CI failed', ceiling: 'ask' });
  assert.deepEqual(sent.pop()![1], { threadId: busy.id, text: 'CI is red', origin: 'runner', wakeReason: 'CI failed', ceiling: 'ask' });
  // A done-card follow-up started in a new thread from the phone (API 166):
  // refused until the thread has moved, nothing sent to the draining runner.
  await assert.rejects(host.startFollowUp!({ threadId: busy.id, index: 1, text: 'Ship it', origin: 'phone' }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.busy && e.message === CARRY_ON_MOVING);
  assert.equal(sent.length, 8);
  // The primary's own threads are done here.
  await host.update({ threadId: idle.id, title: 'Renamed' });
  assert.equal(b.runner.get(idle.id).title, 'Renamed');
  assert.equal(sent.length, 8);
  // Handed over just as the command went: done here instead.
  moved = true;
  await host.update({ threadId: busy.id, title: 'Came across' });
  assert.equal(b.runner.get(busy.id).title, 'Came across');
});

test('a handed-over thread from before `asked` learns it from its log', () => {
  const h = makeHarness();
  const t = create(h, 'busy one').thread;
  h.runner.flush();
  const rec = JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8'));
  delete rec.asked;
  fs.writeFileSync(threadFile(h, t.id), JSON.stringify(rec));
  const b = primary(h, [t.id]);
  assert.equal(b.runner.adopt(t.id)?.asked, 'busy one');
});

test('Peers use the same connector with or without the drain auth marker', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 454545, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  writeDrainInfo(h.home, { pid: 464646, port: 2, version: 'new', since: new Date().toISOString(), threads: ['t-new'], auth: 'challenge' });
  const attempts: [number, string][] = [];
  const client = (threads: string[]) => ({
    call: async (method: string) => (method === 'drain.hello' ? { threads } : method === 'threads.list' ? { threads: threads.map((id) => ({ id, title: id, lastActivityAt: '' })) } : {}),
    onNotification: () => () => {},
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  });
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, sweep: async () => {}, alive: () => true,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    connect: async (port, token) => {
      attempts.push([port, token]);
      return client(port === 1 ? ['t-old'] : ['t-new']) as unknown as PeerClient;
    },
  });
  await peers.connectAll();
  peers.startAdopting();
  assert.deepEqual(attempts, [[1, 't'], [2, 't']]);
  peers.close();
});

test('connectDrain authenticates a drain server and rejects a primary', async (t) => {
  const { connectDrain } = await import('../../src/handover.ts');
  const { RpcServer } = await import('../../src/rpc.ts');
  const h = makeHarness();
  const opts = { host: '127.0.0.1', port: 0, token: 'tok', runner: h.runner, log: nullLogger };
  const drain = new RpcServer({ ...opts, onlyOwn: true });
  const drainPort = (await drain.listen()).port;
  t.after(() => drain.close());
  const primary = new RpcServer(opts);
  const primaryPort = (await primary.listen()).port;
  t.after(() => primary.close());
  const client = await connectDrain(drainPort, 'tok');
  try {
    assert.equal((await client.call('hello', { client: 't', version: '1' })).protocol, 1);
    await assert.rejects(connectDrain(primaryPort, 'tok'));
  } finally {
    client.close();
  }
});

test('lsof is looked for only where a Mac and Linux keep it', async () => {
  const { lsofPath } = await import('../../src/handover.ts');
  assert.equal(lsofPath((f) => f === '/usr/sbin/lsof'), '/usr/sbin/lsof');
  assert.equal(lsofPath((f) => f === '/usr/bin/lsof'), '/usr/bin/lsof');
  assert.equal(lsofPath(() => false), '/usr/sbin/lsof', 'neither: fails as a missing tool, and the check refuses');
});

// THREADBEAR-2V: a busy draining runner's auth timed out during startup.
// It was still alive, but connectAll swept its active CLI process groups.
for (const failure of ['connect', 'hello', 'list', 'subscribe']) test(`Peers: startup retries a live draining runner after ${failure} fails`, async () => {
  const h = makeHarness();
  const { writeDrainInfo, listDrainInfos, Peers } = await import('../../src/handover.ts');
  const pid = 424260;
  writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  let attempts = 0;
  let closed = 0;
  const swept: number[] = [];
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async (p) => void swept.push(p),
    connect: async () => {
      const first = ++attempts === 1;
      if (first && failure === 'connect') throw new Error('The runner did not prove itself in time.');
      return {
        call: async (method: string) => {
          if (first && method === ({ hello: 'drain.hello', list: 'threads.list', subscribe: 'threads.subscribe' } as Record<string, string>)[failure]) throw new Error('no answer');
          return method === 'drain.hello' ? { threads: ['t-old'] } : method === 'threads.list' ? { threads: [{ id: 't-old', title: 'Old', lastActivityAt: '' }] } : {};
        },
        onNotification: () => () => {},
        waitClosed: () => new Promise<void>(() => {}),
        close: () => { closed++; },
      } as unknown as PeerClient;
    },
  });
  try {
    assert.deepEqual([...(await peers.connectAll())], ['t-old']);
    assert.equal(attempts, 2);
    assert.equal(closed, failure === 'connect' ? 0 : 1, 'failed setup closes its client');
    assert.equal(peers.owns('t-old'), true);
    assert.deepEqual(swept, [], 'a connection failure does not mean the process is dead');
    assert.equal(listDrainInfos(h.home).length, 1, 'its ownership file stays until the runner exits');
  } finally {
    peers.close();
  }
});

for (const alive of [true, false]) test(`Peers: a failed startup connection ${alive ? 'preserves a live runner' : 'recovers a dead runner'}`, async () => {
  const h = makeHarness();
  const { writeDrainInfo, listDrainInfos, Peers } = await import('../../src/handover.ts');
  const pid = 424261;
  writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  const swept: number[] = [];
  let failed = false;
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, connectWaitMs: 0,
    alive: () => !failed || alive, identified: () => true,
    runner: { adopt: () => { assert.fail('startup must not adopt before Runner.start'); }, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async (p) => void swept.push(p),
    connect: async () => { failed = true; throw new Error('no answer'); },
  });
  if (alive) await assert.rejects(peers.connectAll(), /still alive.*untouched/);
  else assert.deepEqual([...(await peers.connectAll())], []);
  assert.equal(failed, true);
  assert.deepEqual(swept, alive ? [] : [pid]);
  assert.equal(listDrainInfos(h.home).length, alive ? 1 : 0);
  peers.close();
});

// THREADBEAR-2V, the reviews of its fix: what Sentry hears, the deadline,
// a reused pid on Windows, and threads coming across while startup waits.
function recordingLog() {
  const lines: { level: string; msg: string }[] = [];
  const at = (level: string) => (msg: string) => void lines.push({ level, msg });
  return { lines, log: { info: at('info'), warn: at('warn'), error: at('error'), debug: () => {} } };
}

function fakePeer(opts: { hello?: () => Promise<unknown>; threads?: string[]; notify?: (fn: (m: string, p: unknown) => void) => void } = {}) {
  let closed = 0;
  const threads = opts.threads ?? ['t-old'];
  const client = {
    call: async (method: string) => {
      if (method === 'drain.hello') return opts.hello ? opts.hello() : { threads };
      if (method === 'threads.list') return { threads: threads.map((id) => ({ id, title: id, lastActivityAt: '' })) };
      return {};
    },
    onNotification: (fn: (m: string, p: unknown) => void) => (opts.notify?.(fn), () => {}),
    waitClosed: () => new Promise<never>(() => {}),
    close: () => void closed++,
  };
  return { client, closed: () => closed };
}

test('Peers: a retry that then works reports nothing to Sentry; giving up reports the last failure once, as an error', async () => {
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  for (const works of [true, false]) {
    const h = makeHarness();
    writeDrainInfo(h.home, { pid: 424262, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
    const { lines, log } = recordingLog();
    let attempts = 0;
    const peers = new Peers({
      home: h.home, token: 't', log, alive: () => true, identified: () => true, connectWaitMs: works ? 30_000 : 450, attemptMs: 50,
      runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
      sweep: async () => {},
      connect: async () => {
        if (++attempts < 3 || !works) throw new Error("The runner didn't prove itself in time.");
        return fakePeer().client as unknown as PeerClient;
      },
    });
    if (works) await peers.connectAll();
    else await assert.rejects(peers.connectAll(), /still alive/);
    peers.close();
    const errors = lines.filter((l) => l.level === 'error' || l.level === 'warn').map((l) => l.msg);
    assert.deepEqual(errors, works ? [] : ['could not reach a draining runner'], works ? 'recovered by a retry' : 'gave up');
    assert.ok(lines.some((l) => l.level === 'info' && /trying again/.test(l.msg)));
  }
});

test('Peers: the startup deadline covers a setup call that never answers, and closes its client', async () => {
  const h = makeHarness();
  const { writeDrainInfo, listDrainInfos, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424263, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  const stuck = fakePeer({ hello: () => new Promise(() => {}) });
  const swept: number[] = [];
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true, connectWaitMs: 100, attemptMs: 50,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async (p) => void swept.push(p),
    connect: async () => stuck.client as unknown as PeerClient,
  });
  const started = Date.now();
  await assert.rejects(peers.connectAll(), /still alive/);
  assert.ok(Date.now() - started < 2_000, 'gave up near the deadline, not never');
  assert.ok(stuck.closed() >= 1, 'the stuck attempt was closed');
  assert.deepEqual(swept, []);
  assert.equal(listDrainInfos(h.home).length, 1);
});

test('Peers: a connect that never finishes is bounded too, and closed if it finishes late', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424264, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  const late = fakePeer();
  let finish: (c: unknown) => void = () => {};
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true, connectWaitMs: 50, attemptMs: 50,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: () => new Promise<PeerClient>((r) => { finish = r as (c: unknown) => void; }),
  });
  await assert.rejects(peers.connectAll(), /still alive/);
  finish(late.client);
  for (let i = 0; i < 100 && late.closed() === 0; i++) await tick();
  assert.equal(late.closed(), 1);
});

test("Peers: on Windows, where a pid can't be told from any node's, a failed connection is tried once, as before retries", async () => {
  // A pid some other node reused would otherwise hold startup every time.
  const h = makeHarness();
  const { writeDrainInfo, listDrainInfos, Peers } = await import('../../src/handover.ts');
  const pid = 424265;
  writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  const swept: number[] = [];
  let attempts = 0;
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => false,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async (p) => void swept.push(p),
    connect: async () => { attempts++; throw new Error('connect ECONNREFUSED 127.0.0.1:1'); },
  });
  assert.deepEqual([...(await peers.connectAll())], []);
  assert.equal(attempts, 1);
  assert.deepEqual(swept, [pid]);
  assert.equal(listDrainInfos(h.home).length, 0);
  peers.close();
});

test('Peers: a draining runner that finishes and goes while startup connects is no fault for Sentry', async () => {
  // THREADBEAR-2V's other events: ECONNRESET from a runner closing its
  // server on the way out, before it removed its drain file.
  const h = makeHarness();
  const { writeDrainInfo, removeDrainInfo, Peers } = await import('../../src/handover.ts');
  const pid = 424269;
  writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: [] });
  const { lines, log } = recordingLog();
  let exited = false;
  const peers = new Peers({
    home: h.home, token: 't', log, alive: () => !exited, identified: () => true,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => {
      removeDrainInfo(h.home, pid);
      exited = true;
      throw new Error('Error (ECONNRESET)');
    },
  });
  assert.deepEqual([...(await peers.connectAll())], []);
  assert.deepEqual(lines.filter((l) => l.level !== 'info'), []);
  peers.close();
});

test('Peers: a draining runner that went cleanly before startup reached it is no fault either', async () => {
  const h = makeHarness();
  const { writeDrainInfo, removeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424273, port: 1, version: 'old', since: new Date().toISOString(), threads: [] });
  writeDrainInfo(h.home, { pid: 424274, port: 2, version: 'old', since: new Date().toISOString(), threads: [] });
  const { lines, log } = recordingLog();
  const peers = new Peers({
    home: h.home, token: 't', log, identified: () => true,
    // The second finishes and goes while the first is being connected to.
    alive: (pid) => pid === 424273 || fs.existsSync(path.join(h.home, 'run', `drain-${pid}.json`)),
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => {
      removeDrainInfo(h.home, 424274);
      return fakePeer({ threads: [] }).client as unknown as PeerClient;
    },
  });
  await peers.connectAll();
  assert.deepEqual(lines.filter((l) => l.level !== 'info'), []);
  peers.close();
});

test('Peers: a runner that goes while startup waits on another, and startup then gives up, has nothing taken in', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424270, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-a'] });
  writeDrainInfo(h.home, { pid: 424271, port: 2, version: 'old', since: new Date().toISOString(), threads: ['t-b'] });
  let closeA: () => void = () => {};
  const a = fakePeer({ threads: ['t-a'] });
  const clientA = { ...a.client, waitClosed: () => new Promise<void>((r) => { closeA = r; }) };
  const adopted: string[] = [];
  let goneA = false;
  let releaseSweep: () => void = () => {};
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, identified: () => true, connectWaitMs: 200, attemptMs: 50, goneWaitMs: 0,
    alive: (pid) => pid !== 424270 || !goneA,
    runner: { adopt: (id) => (adopted.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} },
    // A's clean-up is still going when startup gives up.
    sweep: (pid) => (pid === 424270 ? new Promise<void>((r) => { releaseSweep = r; }) : Promise.resolve()),
    connect: async (port) => {
      if (port === 1) return clientA as unknown as PeerClient;
      if (!goneA) { goneA = true; closeA(); }
      throw new Error('no answer');
    },
  });
  await assert.rejects(peers.connectAll(), /still alive/);
  releaseSweep();
  for (let i = 0; i < 20; i++) await tick();
  peers.startAdopting();
  assert.deepEqual(adopted, []);
});

test('Peers: a thread handed over during the setup of the attempt that works is kept for adopt, not loaded by start', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424272, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-1', 't-2'] });
  let notify: (m: string, p: unknown) => void = () => {};
  const base = fakePeer({ threads: ['t-1', 't-2'], notify: (fn) => { notify = fn; } });
  const client = { ...base.client, call: async (m: string) => {
    if (m === 'threads.subscribe') notify('drain.handedOver', { threadId: 't-1' });
    return base.client.call(m);
  } };
  const adopted: string[] = [];
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true,
    runner: { adopt: (id) => (adopted.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => client as unknown as PeerClient,
  });
  const kept = await peers.connectAll();
  assert.deepEqual([...kept].sort(), ['t-1', 't-2']);
  assert.deepEqual(adopted, []);
  peers.startAdopting();
  assert.deepEqual(adopted, ['t-1']);
  peers.close();
});

test('Peers: a thread handed over while startup waits on another runner is taken in only once startup goes ahead', async () => {
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  for (const reached of [true, false]) {
    const h = makeHarness();
    writeDrainInfo(h.home, { pid: 424266, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-a'] });
    writeDrainInfo(h.home, { pid: 424267, port: 2, version: 'old', since: new Date().toISOString(), threads: ['t-b'] });
    let notifyA: (m: string, p: unknown) => void = () => {};
    const a = fakePeer({ threads: ['t-a'], notify: (fn) => { notifyA = fn; } });
    const adopted: string[] = [];
    let triesB = 0;
    const peers = new Peers({
      home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true, connectWaitMs: reached ? 30_000 : 300, attemptMs: 50,
      runner: { adopt: (id) => (adopted.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} },
      sweep: async () => {},
      connect: async (port) => {
        if (port === 1) return a.client as unknown as PeerClient;
        // A hands its thread over while B is still being tried.
        if (++triesB === 1) notifyA('drain.handedOver', { threadId: 't-a' });
        if (!reached || triesB < 3) throw new Error('no answer');
        return fakePeer({ threads: ['t-b'] }).client as unknown as PeerClient;
      },
    });
    if (reached) {
      const kept = await peers.connectAll();
      assert.deepEqual(adopted, [], 'not before Runner.start');
      assert.ok(kept.has('t-a'), 'kept, so start leaves it to adopt');
      peers.startAdopting();
      assert.deepEqual(adopted, ['t-a'], 'taken in once startup goes ahead');
    } else {
      await assert.rejects(peers.connectAll(), /still alive/);
      assert.deepEqual(adopted, [], 'not started in a runner that is giving up');
      assert.ok(a.closed() >= 1, 'the runner it did reach is let go');
    }
    peers.close();
  }
});

test("Peers: a thread handed over to a failed attempt isn't taken in from it", async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424268, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old', 't-gone'] });
  const adopted: string[] = [];
  let attempts = 0;
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true,
    runner: { adopt: (id) => (adopted.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => {
      if (++attempts > 1) return fakePeer({ threads: ['t-old'] }).client as unknown as PeerClient;
      let notify: (m: string, p: unknown) => void = () => {};
      const first = fakePeer({ threads: ['t-old', 't-gone'], notify: (fn) => { notify = fn; } });
      return { ...first.client, call: async (m: string) => {
        if (m === 'threads.subscribe') { notify('drain.handedOver', { threadId: 't-gone' }); throw new Error('no answer'); }
        return first.client.call(m);
      } } as unknown as PeerClient;
    },
  });
  assert.deepEqual([...(await peers.connectAll())], ['t-old']);
  peers.startAdopting();
  assert.deepEqual(adopted, [], 't-gone is on disk, for Runner.start to load');
  assert.deepEqual(peers.arrivingIds(), [], 'nor waited for');
  peers.close();
});

// From the cross-lab review of the sync fixes (Codex, 7 Nov 2026): a draining
// runner whose socket closes is let go of before its threads are taken in, so
// for a few seconds they were on no runner, and the mirror's prune or its
// missing-row check could take their rows and messages for stale.
test('Peers: the threads of a draining runner that went are arriving until they are taken in', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 424243, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-old'] });
  let closed!: () => void;
  const client = {
    call: async (method: string) => (method === 'drain.hello' ? { threads: ['t-old'] } : method === 'threads.list' ? { threads: [{ id: 't-old', title: 'Old', lastActivityAt: '' }] } : {}),
    onNotification: () => () => {},
    waitClosed: () => new Promise<void>((r) => (closed = r)),
    close: () => {},
  };
  const adopted: string[] = [];
  let seenWhileWaiting: boolean | undefined;
  let alive = true;
  let gone = false;
  // What the old runner didn't get to say is looked for at once, not once they're taken in.
  const lost: string[][] = [];
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, sweep: async () => {}, goneWaitMs: 400,
    onLost: () => lost.push([...peers.arrivingIds(), ...adopted]),
    alive: () => {
      if (gone && alive) seenWhileWaiting ??= peers.isArriving('t-old') && !peers.owns('t-old');
      return alive;
    },
    runner: { adopt: (id) => (adopted.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} },
    connect: async () => client as any,
  });
  await peers.connectAll();
  peers.startAdopting();
  assert.equal(peers.owns('t-old'), true);
  gone = true;
  closed();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(seenWhileWaiting, true, 'between the socket closing and being taken in');
  assert.deepEqual(lost, [['t-old']]);
  assert.deepEqual(peers.arrivingIds(), ['t-old']);
  alive = false;
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(adopted, ['t-old']);
  assert.equal(peers.isArriving('t-old'), false);
});

test("Peers: a thread handed over that can't be taken in stays arriving, before Runner.start too, and the others come across", async () => {
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  for (const early of [true, false]) {
    const h = makeHarness();
    writeDrainInfo(h.home, { pid: 424270, port: 1, version: 'old', since: new Date().toISOString(), threads: ['bad', 'good', 'stays'] });
    let say!: (m: string, p: unknown) => void;
    const adopted: string[] = [];
    const { lines, log } = recordingLog();
    const peers = new Peers({
      home: h.home, token: 't', log, alive: () => true, identified: () => true, sweep: async () => {},
      runner: {
        adopt: (id) => {
          if (id === 'bad') throw new Error('too many open files');
          adopted.push(id);
          return undefined;
        },
        publish: () => {}, waitedOnDeleted: () => {},
      },
      connect: async () => fakePeer({ threads: ['bad', 'good', 'stays'], notify: (fn) => (say = fn) }).client as unknown as PeerClient,
    });
    await peers.connectAll();
    if (!early) peers.startAdopting();
    for (const threadId of ['bad', 'good']) say('drain.handedOver', { threadId });
    if (early) {
      assert.deepEqual(peers.arrivingIds(), ['bad', 'good'], 'on a list till taken in');
      peers.startAdopting();
    }
    assert.deepEqual([adopted, peers.arrivingIds(), peers.owns('bad'), peers.owns('stays')], [['good'], ['bad'], false, true]);
    assert.deepEqual(lines.filter((l) => l.level === 'warn').map((l) => l.msg), ['could not take in a thread a draining runner handed over; trying again']);
    peers.close();
  }
});

// thread.json's reads failing with `code`, `times` of them (each thread's own count), as with too many files open.
function failingReads(ids: string[], times: number, code = 'EMFILE') {
  const real = fs.readFileSync;
  const left = new Map(ids.map((id) => [id, times]));
  return mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const id = ids.find((x) => String(file).endsWith(path.join(x, 'thread.json')));
    if (id && left.get(id)! > 0) {
      left.set(id, left.get(id)! - 1);
      throw Object.assign(new Error(`${code}: ${String(file)}`), { code });
    }
    return (real as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync);
}
const isPrivate = (rec: Parameters<typeof privateThread>[0]) => privateThread(rec, () => false, (d) => d);

test("adopt and start: a record that can't be read just now is tried again, then left as it is, never rebuilt over", async () => {
  const h = makeHarness();
  const made = ['one', 'two'].map((w) => create(h, w).thread);
  h.adapter.last.init();
  const [bad, fine] = made.map((t) => t.id) as [string, string];
  await h.runner.beginDrain([], { onHandedOver: () => {}, backgroundMs: 0 });
  const file = threadFile(h, bad);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), wasPrivate: true, withheldSeqs: [1], cwd: h.home }));
  const text = fs.readFileSync(file, 'utf8');
  const kept = () => {
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('unreadable')), []);
  };
  for (const code of ['EMFILE', 'EACCES', 'EIO']) {
    const m = failingReads([bad], Infinity, code);
    try {
      const b = primary(h, [bad]);
      assert.deepEqual(b.runner.unread, [], 'one another runner has is not its own to wait for');
      assert.throws(() => b.runner.adopt(bad), new RegExp(code));
      assert.equal(b.runner.has(bad), false);
      const c = primary(h, []);
      assert.deepEqual([c.runner.has(bad), c.runner.has(fine), c.runner.unread], [false, true, [bad]]);
    } finally {
      m.mock.restore();
    }
    kept();
  }
  // Readable by start's last try, or by the next time adopt is asked (it
  // reads once: Peers tries again, and a wait here would stop the runner): loaded as it is.
  for (const how of ['adopt', 'start']) {
    // (start reads every record too, so adopt's reads fail only after it.)
    const early = how === 'adopt' ? primary(h, [bad]) : undefined;
    const m = failingReads([bad], early ? 1 : 3);
    try {
      const b = early ?? primary(h, []);
      if (early) {
        assert.throws(() => early.runner.adopt(bad), /EMFILE/);
        early.runner.adopt(bad);
      }
      const rec = b.runner.threads.get(bad)!.rec;
      assert.deepEqual([rec.wasPrivate, rec.withheldSeqs, rec.cwd, b.runner.unread], [true, [1], h.home, []], how);
    } finally {
      m.mock.restore();
    }
  }
});

test('a record missing or corrupt is rebuilt, and as nothing left says whether it was private, taken for private', async () => {
  for (const how of ['missing', 'corrupt', 'adopt'] as const) {
    const h = makeHarness();
    const { id } = create(h, 'from who knows where').thread;
    h.adapter.last.init();
    await h.runner.beginDrain([], { onHandedOver: () => {}, backgroundMs: 0 });
    assert.equal(isPrivate(h.store.load(id)!), false);
    if (how === 'missing') fs.rmSync(threadFile(h, id));
    else fs.writeFileSync(threadFile(h, id), '{"id":');
    const b = primary(h, how === 'adopt' ? [id] : []);
    if (how === 'adopt') b.runner.adopt(id);
    assert.equal(isPrivate(b.runner.threads.get(id)!.rec), true, how);
    assert.equal(isPrivate(new ThreadStore(h.home).load(id)!), true, `${how}, and saved so`);
  }
});

test("Peers: a thread that couldn't be taken in is tried again a few times, then left on the list; one that's here all the same comes off it", async () => {
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  const h = makeHarness();
  const ids = ['later', 'never', 'loaded', 'gone'];
  writeDrainInfo(h.home, { pid: 424271, port: 1, version: 'old', since: new Date().toISOString(), threads: ids });
  let say!: (m: string, p: unknown) => void;
  const tries: string[] = [];
  const { lines, log } = recordingLog();
  const here = new Set<string>();
  const peers = new Peers({
    home: h.home, token: 't', log, alive: () => true, identified: () => true, sweep: async () => {}, takeInWaitsMs: [5, 10, 15],
    runner: {
      adopt: (id, o) => {
        tries.push(`${id}${o?.crashed ? ' crashed' : ''}`);
        const n = tries.filter((t) => t.startsWith(id)).length;
        // Its folder went between the two: adopt says so by giving nothing.
        if ((id === 'later' && n === 3) || (id === 'gone' && n === 2) || (id === 'unread' && n === 2)) return undefined;
        if (id === 'loaded') here.add(id);
        throw new Error('too many open files');
      },
      has: (id) => here.has(id), publish: () => {}, waitedOnDeleted: () => {},
    },
    connect: async () => fakePeer({ threads: ids, notify: (fn) => (say = fn) }).client as unknown as PeerClient,
  });
  await peers.connectAll();
  peers.startAdopting();
  peers.keepArriving(['unread']);
  assert.deepEqual([tries, peers.isArriving('unread')], [[], true], 'read again only after a wait');
  for (const threadId of ids) say('drain.handedOver', { threadId });
  assert.deepEqual(peers.arrivingIds(), ['unread', 'later', 'never', 'gone']);
  // Whoever writes to one is told to wait, never that it isn't there.
  assert.deepEqual([peers.notHereYet('never')?.code, peers.arrivingSoon('never')], [ErrorCode.busy, true]);
  assert.match(peers.notHereYet('never')!.message, /^The runner is handing over to a new one/);
  await patiently(() => lines.some((l) => l.level === 'error' && l.msg.startsWith('could not')));
  assert.deepEqual(peers.arrivingIds(), ['never']);
  // Out of tries: it says so rather than wait for ever.
  assert.deepEqual([peers.notHereYet('never')?.code, peers.arrivingSoon('never')], [ErrorCode.other, false]);
  assert.match(peers.notHereYet('never')!.message, /couldn't be opened.*restarting/);
  assert.deepEqual(peers.stuckIds(), ['never']);
  assert.deepEqual([peers.notHereYet('later'), peers.arrivingSoon('later')], [undefined, false]);
  const count = (t: string) => tries.filter((x) => x === t).length;
  assert.deepEqual([count('later'), count('never'), count('loaded'), count('gone'), count('unread crashed')], [3, 4, 1, 2, 2]);
  assert.deepEqual(lines.filter((l) => l.level === 'error').map((l) => l.msg), ['took in a thread, but not everything after it worked', 'could not take in a thread a draining runner handed over']);
  peers.close();
});

test('Peers: many threads that cannot be read are tried again one at a time, with a turn for everything else between them', async () => {
  const { Peers } = await import('../../src/handover.ts');
  const ids = Array.from({ length: 20 }, (_, i) => `t${i}`);
  const order: string[] = [];
  const peers = new Peers({
    home: makeHarness().home, token: 't', log: nullLogger, sweep: async () => {}, takeInWaitsMs: [5, 5],
    runner: {
      adopt: (id) => {
        order.push(id);
        setImmediate(() => order.push('turn'));
        throw new Error('EIO');
      },
      publish: () => {}, waitedOnDeleted: () => {},
    },
  });
  peers.keepArriving(ids);
  await patiently(() => !ids.some((id) => peers.arrivingSoon(id)));
  assert.deepEqual(order.filter((x) => x !== 'turn').sort(), [...ids, ...ids].sort());
  assert.ok(!order.some((x, i) => x !== 'turn' && i > 0 && order[i - 1] !== 'turn'), order.join(' '));
  peers.close();
});

test('Peers: a thread this runner takes in no more, as it hands over itself, is still on its way', async () => {
  const { Peers } = await import('../../src/handover.ts');
  let asked = 0;
  const peers = new Peers({ home: makeHarness().home, token: 't', log: nullLogger, sweep: async () => {}, takeInWaitsMs: [5], runner: { adopt: () => (asked++, false), publish: () => {}, waitedOnDeleted: () => {} } });
  peers.keepArriving(['x']);
  await patiently(() => asked > 0);
  assert.deepEqual([asked, peers.isArriving('x'), peers.arrivingSoon('x')], [1, true, true]);
  peers.close();
});

test('Peers: closed, it tries no thread again', async (t) => {
  const { Peers } = await import('../../src/handover.ts');
  const tries: string[] = [];
  const peers = new Peers({ home: makeHarness().home, token: 't', log: nullLogger, sweep: async () => {}, takeInWaitsMs: [5], runner: { adopt: (id) => (tries.push(id), undefined), publish: () => {}, waitedOnDeleted: () => {} } });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  peers.keepArriving(['x']);
  peers.close();
  t.mock.timers.tick(1_000);
  assert.deepEqual(tries, []);
});

test('takeOver: only a thread that did not load throws; once it is here every other step runs, whichever fail', () => {
  const here = new Set<string>();
  const ran: string[] = [];
  const { lines, log } = recordingLog();
  const boom = (what: string) => () => {
    ran.push(what);
    throw new Error(what);
  };
  const go = (adopt: () => undefined) =>
    takeOver('t', { runner: { has: (id) => here.has(id), get: (id) => ({ id }) as never }, log, before: ['forget', boom('forget')], adopt, after: [['reviews', boom('reviews')], ['waits', () => ran.push('waits')], ['restarts', boom('restarts')]] });
  assert.throws(() => go(boom('load') as () => undefined), /load/);
  assert.deepEqual(ran, ['forget', 'load']);
  ran.length = 0;
  const t = go(() => {
    here.add('t');
    return boom('carry on')() as undefined;
  });
  assert.equal(t?.id, 't');
  assert.deepEqual(ran, ['forget', 'carry on', 'reviews', 'waits', 'restarts']);
  assert.equal(lines.filter((l) => l.level === 'error').length, 5);
});

test('Peers: records that could not be read at start are on its list of threads not here yet', async () => {
  const { Peers } = await import('../../src/handover.ts');
  const peers = new Peers({ home: makeHarness().home, token: 't', log: nullLogger, sweep: async () => {}, runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} } });
  peers.keepArriving(['x']);
  assert.deepEqual([peers.arrivingIds(), peers.isArriving('x')], [['x'], true]);
  peers.close();
});

test('adopt: a thread whose folder is there but gives nothing to read is refused, not taken for gone; one whose folder went is gone', async () => {
  const h = makeHarness();
  const id = '55555555-eeee-4000-8000-000000000001';
  assert.equal(h.runner.adopt(id), undefined);
  fs.mkdirSync(path.join(h.home, 'threads', id), { recursive: true });
  fs.writeFileSync(path.join(h.home, 'threads', id, 'thread.json'), '{"id":');
  assert.throws(() => h.runner.adopt(id), /can't be read/);
  assert.equal(h.runner.threads.has(id), false);
});

test("Peers: a thread that can't be taken in stays arriving, and one being handed over itself stops nothing", async () => {
  const h = makeHarness();
  const { writeDrainInfo, removeDrainInfo, Peers } = await import('../../src/handover.ts');
  const make = (pid: number, threads: string[], adopt: (id: string) => void, staysUp = false) => {
    writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads });
    let closed!: () => void;
    let gone = false;
    const swept: number[] = [];
    const peers = new Peers({
      home: h.home, token: 't', log: nullLogger, goneWaitMs: staysUp ? 400 : 50, alive: () => staysUp || !gone,
      sweep: async (p) => void swept.push(p),
      runner: { adopt: (id) => (adopt(id), undefined), publish: () => {}, waitedOnDeleted: () => {} },
      connect: async () => ({
        call: async (method: string) => (method === 'drain.hello' ? { threads } : method === 'threads.list' ? { threads: threads.map((id) => ({ id, title: id, lastActivityAt: '' })) } : {}),
        onNotification: () => () => {},
        waitClosed: () => new Promise<void>((r) => (closed = r)),
        close: () => {},
      }) as any,
    });
    return { peers, close: () => ((gone = true), closed()), swept };
  };
  const adopted: string[] = [];
  const a = make(424250, ['bad', 'good'], (id) => {
    if (id === 'bad') throw new Error('disk full');
    adopted.push(id);
  });
  await a.peers.connectAll();
  a.peers.startAdopting();
  a.close();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(adopted, ['good'], 'the rest are still taken in');
  assert.deepEqual(a.peers.arrivingIds(), ['bad']);
  removeDrainInfo(h.home, 424250);

  // Handing over itself while it waits: the draining runner isn't stopped from here.
  const took: string[] = [];
  const b = make(424251, ['t'], (id) => took.push(id), true);
  await b.peers.connectAll();
  b.peers.startAdopting();
  b.close();
  await new Promise((r) => setTimeout(r, 100));
  b.peers.close();
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(b.swept, []);
  assert.deepEqual(took, []);
});

// docs/protocol/needs-you.md, "Who stopped it": his Stop on the phone says so; an agent's
// interrupt_thread, which goes through the router, doesn't.
test("only the phone's Stop counts as Alex's, not an agent's interrupt_thread", async () => {
  const h = makeHarness();
  const ask = () => {
    const { thread } = h.runner.create({ text: 'go', cwd: h.cfg.defaults.cwd, accountId: 'claude-3', permissionMode: 'ask' });
    const s = h.adapter.last;
    s.init();
    s.result();
    return { id: thread.id, answer: s.sink.requestApproval({ name: 'Write', title: 'Write a', input: {}, canAlwaysAllow: false, signal: new AbortController().signal }) };
  };
  const phone = ask();
  await phoneCommands(h.runner).interrupt!(phone.id);
  assert.equal((await phone.answer).stopped, true);
  const agent = ask();
  await new ThreadRouter(h.runner, () => undefined).interrupt(agent.id);
  assert.equal((await agent.answer).stopped, undefined);
});

// THREADBEAR-9: flush took the thread out of `dirty` before saving, so a
// failed save stayed lost until something else changed the thread, and a
// draining runner's last save could be lost for good.
function failSaves(h: Harness, times: number) {
  const realSave = h.store.save.bind(h.store);
  let left = times;
  h.store.save = (rec) => {
    if (left-- > 0) throw new Error('ENOENT: temp file went');
    realSave(rec);
  };
}

test('a thread whose save failed is saved again by itself', () => {
  const errors: string[] = [];
  const h = makeHarness(undefined, {}, { log: { ...nullLogger, error: (m: string) => errors.push(m) } });
  const t = create(h).thread;
  h.adapter.last.init();
  h.runner.flush();

  failSaves(h, 3);
  h.runner.update({ threadId: t.id, title: 'Renamed' });
  assert.notEqual(JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8')).title, 'Renamed');
  // Said once, not on every try: it goes to Sentry.
  assert.deepEqual(errors, ['could not save thread']);

  const updates = () => h.notes.filter((n) => n.method === 'thread.updated' && (n as any).params.thread.id === t.id).map((n) => (n as any).params.thread.title);
  const seen = updates().length;
  // A retry with nothing new tells nobody; a change while it fails still does.
  h.clock.advance(SAVE_RETRY_MS);
  assert.equal(updates().length, seen);
  h.runner.update({ threadId: t.id, title: 'Renamed again' });
  assert.deepEqual(updates().slice(seen), ['Renamed again']);
  h.clock.advance(SAVE_RETRY_MS);
  assert.equal(JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8')).title, 'Renamed again');
  assert.deepEqual(errors, ['could not save thread']);
  // Saved, so nothing is left waiting to try again.
  const before = h.clock.pending();
  h.clock.advance(SAVE_RETRY_MS);
  assert.equal(h.clock.pending(), before);
});

test("a retried save doesn't bring back a thread deleted in the meantime", () => {
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  h.runner.flush();

  failSaves(h, 1);
  h.runner.update({ threadId: t.id, title: 'Renamed' });
  h.runner.delete(t.id);
  h.clock.advance(SAVE_RETRY_MS);

  assert.equal(fs.existsSync(path.join(h.home, 'threads', t.id)), false);
});

test("a retried save doesn't overwrite a thread that has gone to the new runner", async () => {
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  h.runner.flush();

  failSaves(h, 1);
  h.runner.update({ threadId: t.id, title: 'Renamed' });
  await h.runner.beginDrain([], { onHandedOver: () => {} });
  await tick();
  assert.equal(h.runner.has(t.id), false);
  // Letting it go saved it, with what the failed save was carrying.
  assert.equal(JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8')).title, 'Renamed');

  // The new runner has moved it on since.
  const file = threadFile(h, t.id);
  const newer = { ...JSON.parse(fs.readFileSync(file, 'utf8')), title: 'From the new runner' };
  fs.writeFileSync(file, JSON.stringify(newer));
  h.clock.advance(SAVE_RETRY_MS);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).title, 'From the new runner');
});

test('a save that fails while the runner stops leaves no timer behind', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  h.runner.flush();

  let tries = 0;
  h.store.save = () => {
    tries++;
    throw new Error('disk full');
  };
  h.runner.update({ threadId: t.id, title: 'Renamed' });
  await h.runner.shutdown();
  const after = tries;
  h.clock.advance(SAVE_RETRY_MS * 3);
  assert.equal(tries, after, 'no save is tried after the runner stopped');
  assert.equal(h.runner.saveRetryTimer, undefined);
  assert.notEqual(JSON.parse(fs.readFileSync(threadFile(h, t.id), 'utf8')).title, 'Renamed');
});

test('a kept thread whose wake time in words is still being worked out stays until it is', async () => {
  // Codex's review: it crossed with wakeWhen.pending, so the new runner woke
  // it and this runner's answer went nowhere.
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  const rec = (h.runner as any).threads.get(t.id).rec;
  rec.wakeWhen = { said: 'tomorrow', pending: true };
  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), backgroundMs: 30 * MIN });
  (h.runner as any).checkHandovers();
  await tick();
  assert.deepEqual(handed, []);
  assert.deepEqual(h.runner.keeping(), [t.id]);
  rec.wakeWhen = { said: 'tomorrow' };
  (h.runner as any).checkHandovers();
  await tick();
  assert.deepEqual(handed, [t.id]);
});

test('an idle thread hibernating in words is kept by a drain that was not asked to keep it', async () => {
  // Codex's second round: a restart keeps only busy threads, and beginDrain let this one go at once.
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  (h.runner as any).threads.get(t.id).rec.wakeWhen = { said: 'tomorrow', pending: true };
  await h.runner.beginDrain([], { onHandedOver: () => {}, backgroundMs: 30 * MIN });
  assert.deepEqual(h.runner.keeping(), [t.id]);
});

// 8 Nov: a thread finishing its turn on a draining runner couldn't
// send_message the cloud runner's thread its brief named, as a draining
// runner's tools left other runners' threads out.
test('primaryRemote: a draining runner reaches other runners\' threads through the primary', async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const rows = { runners: [{ id: 'cloud', name: 'Cloud box', online: true, lastSeenAt: '' }], threads: [{ threadId: 'ba5bb5ec-1', runnerId: 'cloud', title: 'Rust port' }] };
  const link = {
    call: async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      calls.push([method, params]);
      return (method === 'remoteThreads.list' ? rows : { queued: false }) as T;
    },
  };
  const remote = primaryRemote(link);
  const listed = await remote.list();
  assert.equal(listed.threads[0].threadId, 'ba5bb5ec-1');
  assert.deepEqual(calls[0], ['remoteThreads.list', { forTools: true }], 'the primary waits for the rows, as for its own tools');
  await remote.call('ba5bb5ec-1', 'threads.send', { text: 'hi' });
  assert.deepEqual(calls.at(-1), ['threads.send', { threadId: 'ba5bb5ec-1', text: 'hi' }]);
});

test('openCardEvents: the requests nothing has answered, in order', () => {
  const ts = '2026-11-13T00:00:00.000Z';
  const events = [
    { type: 'approval.requested', seq: 1, ts, approvalId: 'a', name: 'Bash', title: 'x', input: {}, options: ['allow'] },
    { type: 'approval.resolved', seq: 2, ts, approvalId: 'a', decision: 'allow' },
    { type: 'secret.requested', seq: 3, ts, approvalId: 's', label: 'Key', reason: 'why' },
    { type: 'assistant.text', seq: 4, ts, itemId: 'i', text: 'hi' },
    { type: 'approval.requested', seq: 5, ts, approvalId: 'b', name: 'threadbear.start_thread', title: 'Start?', input: {}, options: ['allow', 'deny'] },
  ] as never as PersistedEvent[];
  assert.deepEqual(openCardEvents(events).map((e) => e.seq), [3, 5]);
});

test("Peers.openCards, from a release before drain.openCards: each draining thread's unanswered cards, with its summary", async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 434343, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-wait', 't-busy'] });
  const ts = '2026-11-13T00:00:00.000Z';
  const logs: Record<string, unknown[]> = {
    't-wait': [
      { type: 'approval.requested', seq: 7, ts, approvalId: 'start-1', name: 'threadbear.start_thread', title: 'Start a thread on main?', input: {}, options: ['allow', 'deny'] },
    ],
    't-busy': [
      { type: 'approval.requested', seq: 3, ts, approvalId: 'a', name: 'Bash', title: 'x', input: {}, options: ['allow'] },
      { type: 'approval.resolved', seq: 4, ts, approvalId: 'a', decision: 'allow' },
    ],
  };
  const client = {
    call: async (method: string, p: any) => {
      if (method === 'drain.hello') return { threads: ['t-wait', 't-busy'], version: 'old' };
      if (method === 'drain.openCards') throw new RpcClientError(ErrorCode.methodNotFound, 'Unknown method drain.openCards');
      if (method === 'threads.list') return { threads: ['t-wait', 't-busy'].map((id) => ({ id, title: id, status: 'waiting', lastActivityAt: ts })) };
      if (method === 'threads.events') return { events: ((logs[p.threadId] ?? []) as { seq: number }[]).filter((e) => p.beforeSeq === undefined || e.seq < p.beforeSeq) };
      return {};
    },
    onNotification: () => () => {},
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  };
  const peers = new Peers({ home: h.home, token: 't', log: nullLogger, runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} }, sweep: async () => {}, connect: async () => client as any, alive: () => true });
  await peers.connectAll();
  peers.startAdopting();
  const found = await peers.openCards();
  // Every thread read, so a row still showing an answered card is written again.
  assert.deepEqual(found.map((f) => [f.thread.id, f.thread.onOldRunner, f.events.map((e) => (e as { approvalId: string }).approvalId)]), [['t-wait', true, ['start-1']], ['t-busy', true, []]]);
});

test('Peers.openCards, from a release before drain.openCards: reads the whole log a page at a time, and gives up on a runner that stops answering', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 454545, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-long', 't-hung'] });
  const ts = '2026-11-13T00:00:00.000Z';
  // A sub-agent's question at seq 2, with 30 events of other work after it.
  const long = Array.from({ length: 32 }, (_, i) => (i === 1 ? { type: 'question.requested', seq: 2, ts, approvalId: 'old-q', questions: [] } : { type: 'assistant.text', seq: i + 1, ts, itemId: `i${i}`, text: 'x' }));
  const pages: unknown[] = [];
  const client = {
    call: async (method: string, p: any) => {
      if (method === 'drain.hello') return { threads: ['t-long', 't-hung'], version: 'old' };
      if (method === 'drain.openCards') throw new RpcClientError(ErrorCode.methodNotFound, 'Unknown method drain.openCards');
      if (method === 'threads.list') return { threads: ['t-long', 't-hung'].map((id) => ({ id, title: id, status: 'waiting', lastActivityAt: ts })) };
      if (method === 'threads.events' && p.threadId === 't-hung') return new Promise(() => {});
      if (method === 'threads.events') {
        pages.push(p.beforeSeq);
        const to = (p.beforeSeq ?? 33) - 1;
        return { events: long.filter((e) => e.seq <= to && e.seq > to - p.limit) };
      }
      return {};
    },
    onNotification: () => () => {},
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  };
  const peers = new Peers({ home: h.home, token: 't', log: nullLogger, runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} }, sweep: async () => {}, connect: async () => client as any, alive: () => true });
  await peers.connectAll();
  peers.startAdopting();
  const started = Date.now();
  const found = await peers.openCards({ page: 10, deadlineMs: 300 });
  assert.ok(Date.now() - started < 2_000);
  assert.deepEqual(pages, [undefined, 23, 13, 3]);
  // The hung one isn't there: its row stays as it was.
  assert.deepEqual(found.map((f) => [f.thread.id, f.events.map((e) => e.seq)]), [['t-long', [2]]]);
});

// THREADBEAR-1Z: read here a thread at a time on one shared deadline, the
// first slow answer took it all, and no thread on either draining runner was
// read. Each runner now sends a thread's open cards (drain.openCards), every
// thread at once, and no log crosses the connection.
test("Peers.openCards: each thread's open cards from its draining runner, all at once, a slow one costing only its own", async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  const since = new Date().toISOString();
  writeDrainInfo(h.home, { pid: 474747, port: 1, version: 'older', since, threads: ['t-gone'] });
  writeDrainInfo(h.home, { pid: 484848, port: 2, version: 'old', since, threads: ['t-hung', 't-a', 't-b'] });
  const ts = '2026-11-13T00:00:00.000Z';
  const asked: string[] = [];
  const clientFor = (port: number, threads: string[]) => ({
    call: async (method: string, p: any) => {
      if (method === 'drain.hello') return { threads, version: 'old' };
      if (method === 'threads.list') return { threads: threads.map((id) => ({ id, title: id, status: 'waiting', lastActivityAt: ts })) };
      if (method !== 'threads.subscribe') asked.push(`${method} ${p.threadId}`);
      // The first runner has stopped answering, and so has one thread on the second.
      if (method === 'drain.openCards' && (port === 1 || p.threadId === 't-hung')) return new Promise(() => {});
      if (method === 'drain.openCards') return { events: p.threadId === 't-a' ? [{ type: 'question.requested', seq: 9, ts, approvalId: 'q-a', questions: [] }] : [] };
      return {};
    },
    onNotification: () => () => {},
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  });
  const connect = async (port: number) => clientFor(port, port === 1 ? ['t-gone'] : ['t-hung', 't-a', 't-b']) as unknown as PeerClient;
  const peers = new Peers({ home: h.home, token: 't', log: nullLogger, runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} }, sweep: async () => {}, connect, alive: () => true });
  await peers.connectAll();
  peers.startAdopting();
  const found = await peers.openCards({ deadlineMs: 300 });
  assert.deepEqual(found.map((f) => [f.thread.id, f.thread.onOldRunner, f.events.map((e) => (e as { approvalId: string }).approvalId)]), [['t-a', true, ['q-a']], ['t-b', true, []]]);
  assert.deepEqual(asked.sort(), ['drain.openCards t-a', 'drain.openCards t-b', 'drain.openCards t-gone', 'drain.openCards t-hung']);
});

test('Runner.openCards: the cards nothing has answered on a kept thread, a chunk of log at a time', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'Clean up', accountId: 'claude-3', permissionMode: 'ask' });
  const s = h.adapter.last;
  s.init();
  const ac = new AbortController();
  // One answered, its request and answer in different chunks, then one open.
  const first = s.sink.requestApproval({ toolUseId: 'tu0', name: 'Bash', title: 'ls', input: { command: 'ls' }, canAlwaysAllow: true, signal: ac.signal });
  const req = h.events(thread.id).find((e) => e.type === 'approval.requested');
  s.text('x1', 'looking');
  h.runner.respondApproval({ threadId: thread.id, approvalId: req.approvalId, decision: 'allow' });
  await first;
  void s.sink.requestApproval({ toolUseId: 'tu1', name: 'Bash', title: 'rm -rf build', input: { command: 'rm -rf build' }, canAlwaysAllow: true, signal: ac.signal });
  const idle = h.runner.create({ text: 'Other', accountId: 'claude-3' }).thread;
  h.adapter.last.init();
  const moved = (e: unknown) => e instanceof RpcError && e.code === ErrorCode.moved;
  // Not draining: nothing kept to ask about.
  await assert.rejects(h.runner.openCards(thread.id), moved);
  await h.runner.beginDrain([thread.id, idle.id], { onHandedOver: () => {}, backgroundMs: 30 * MIN });
  const show = (events: PersistedEvent[]) => events.map((e) => [e.type, (e as { title?: string }).title]);
  assert.deepEqual(show(await h.runner.openCards(thread.id, { chunk: 2 })), [['approval.requested', 'rm -rf build']]);
  // Past its time it stops reading: the primary has stopped waiting.
  await assert.rejects(h.runner.openCards(thread.id, { chunk: 1, scanMs: -1 }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.busy);
  assert.deepEqual(show(await h.runner.openCards(thread.id)), [['approval.requested', 'rm -rf build']]);
  assert.deepEqual(await h.runner.openCards(idle.id), []);
  await assert.rejects(h.runner.openCards('t-not-here'), moved);
  ac.abort();
});

test('Peers.openCards, from a release before drain.openCards: each summary as it is once every log is read', async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  writeDrainInfo(h.home, { pid: 464646, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-a', 't-b'] });
  const ts = '2026-11-13T00:00:00.000Z';
  let notify: (m: string, p: any) => void = () => {};
  const client = {
    call: async (method: string, p: any) => {
      if (method === 'drain.hello') return { threads: ['t-a', 't-b'], version: 'old' };
      if (method === 'drain.openCards') throw new RpcClientError(ErrorCode.methodNotFound, 'Unknown method drain.openCards');
      if (method === 'threads.list') return { threads: ['t-a', 't-b'].map((id) => ({ id, title: id, status: 'idle', lastActivityAt: ts })) };
      if (method === 'threads.events' && p.threadId === 't-b') {
        // While t-b is read, t-a (read already) asks and says it waits.
        notify('thread.updated', { thread: { id: 't-a', title: 't-a', status: 'waiting', lastActivityAt: ts } });
      }
      if (method === 'threads.events') return { events: [] };
      return {};
    },
    onNotification: (fn: (m: string, p: any) => void) => ((notify = fn), () => {}),
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  };
  const peers = new Peers({ home: h.home, token: 't', log: nullLogger, runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} }, sweep: async () => {}, connect: async () => client as any, alive: () => true });
  await peers.connectAll();
  peers.startAdopting();
  const found = await peers.openCards();
  assert.deepEqual(found.map((f) => [f.thread.id, f.thread.status]), [['t-a', 'waiting'], ['t-b', 'idle']]);
});

// Daybreak 122 (13 Nov 2026): a release from that morning answered
// drain.openCards with every kept thread's cards, { threads: [...] }, and
// took no threadId. Read as the new shape it was events: undefined, which
// threw in seedCards: that runner's cards and every one after it were lost.
test("Peers.openCards: a draining runner from the morning of 13 Nov, answering every thread at once, between two of today's", async () => {
  const h = makeHarness();
  const { writeDrainInfo, Peers } = await import('../../src/handover.ts');
  const since = new Date().toISOString();
  writeDrainInfo(h.home, { pid: 515151, port: 1, version: 'new', since, threads: ['n1'] });
  writeDrainInfo(h.home, { pid: 525252, port: 2, version: 'morning', since, threads: ['m1', 'm2', 'm3'] });
  writeDrainInfo(h.home, { pid: 535353, port: 3, version: 'new', since, threads: ['n2', 'odd'] });
  const ts = '2026-11-13T00:00:00.000Z';
  const card = (approvalId: string, seq: number) => ({ type: 'question.requested', seq, ts, approvalId, questions: [] });
  const threadsOf: Record<number, string[]> = { 1: ['n1'], 2: ['m1', 'm2', 'm3'], 3: ['n2', 'odd'] };
  const clientFor = (port: number) => ({
    call: async (method: string, p: any) => {
      const threads = threadsOf[port]!;
      if (method === 'drain.hello') return { threads, version: 'x' };
      if (method === 'threads.list') return { threads: threads.map((id) => ({ id, title: id, status: 'waiting', lastActivityAt: ts })) };
      if (method === 'drain.openCards') {
        // The morning's: params ignored, every thread's cards (m3 had none).
        if (port === 2) return { threads: [{ threadId: 'm1', events: [card('q-m1', 4)] }, { threadId: 'm2', events: [card('q-m2', 7), { junk: true }] }] };
        if (p.threadId === 'odd') return { something: 'else' };
        return { events: [card(`q-${p.threadId}`, 3)] };
      }
      return {};
    },
    onNotification: () => () => {},
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  });
  const connect = async (port: number) => clientFor(port) as unknown as PeerClient;
  const peers = new Peers({ home: h.home, token: 't', log: nullLogger, runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} }, sweep: async () => {}, connect, alive: () => true });
  await peers.connectAll();
  peers.startAdopting();
  const found = await peers.openCards({ deadlineMs: 1000 });
  const ids = (f: (typeof found)[number]) => f.events.map((e) => (e as { approvalId: string }).approvalId);
  assert.deepEqual(found.map((f) => [f.thread.id, ids(f)]).sort(), [['m1', ['q-m1']], ['m2', ['q-m2']], ['n1', ['q-n1']], ['n2', ['q-n2']]]);
  // And seeding them doesn't stop at one it can't read.
  const { openCardsAnswer } = await import('../../src/handover.ts');
  assert.equal(openCardsAnswer({ threads: [] }, 'm3'), undefined);
  assert.equal(openCardsAnswer(null, 'x'), undefined);
  assert.equal(openCardsAnswer({ events: 'no' }, 'x'), undefined);
});

// Windows' processInfo has only the program's name, never main.ts: a
// draining runner there was always taken for gone and left running (18 Nov).
test('runnerAlive knows a runner on Windows by its program alone', () => {
  const info = (command: string) => ({ pgid: 1, lstart: '1', command });
  assert.equal(runnerAlive(1, info('node'), true), true);
  assert.equal(runnerAlive(1, info('node.exe'), true), true);
  assert.equal(runnerAlive(1, info('claude'), true), false);
  assert.equal(runnerAlive(1, null, true), false);
  assert.equal(runnerAlive(1, info('node /x/releases/r/src/main.ts'), false), true);
  assert.equal(runnerAlive(1, info('node'), false), false);
});


test('Start it on a draining runner only wins while the live request is open', async () => {
  for (const approved of [false, true]) {
    const h = makeHarness();
    const t = create(h).thread;
    h.adapter.last.init();
    const approvalId = 'request-1';
    const card = h.runner.requestCard(t.id, {
      approvalId, title: 'Start a thread on another runner?', input: {}, minutes: 60,
      check: async () => ({ status: 'started', runnerId: 'elsewhere', runnerName: 'Mac', threadId: 'new' }),
    });
    const handed: string[] = [];
    await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), checkMs: MIN });
    const b = primary(h, [t.id]);
    const commands = phoneCommands(b.runner, {
      owns: (id) => h.runner.has(id),
      call: async (id, method, params) => {
        assert.equal(method, 'drain.confirmRequestStart');
        return h.runner.confirmRequestStart(id, String(params.approvalId), String(params.claim), params.release === true);
      },
    });
    if (approved) assert.equal(await commands.confirmRequestStart?.(t.id, approvalId, 'claim-a', false), true);
    h.clock.advance(31 * MIN);
    await tick();
    if (approved) {
      assert.deepEqual(handed, [], 'an accepted request is not unanswered');
      assert.ok(!h.events(t.id).some((e) => e.type === 'system.note' && /lapsed/.test(e.text)));
      h.clock.advance(29 * MIN);
      await tick();
      assert.equal((await card).status, 'authorized');
      assert.ok(h.events(t.id).some((e) => e.type === 'approval.resolved' && e.decision === 'allow' && /result is still pending/.test(e.message ?? '')));
    } else {
      assert.deepEqual(handed, [t.id]);
      assert.equal((await card).status, 'expired');
      b.runner.adopt(t.id);
    }
    assert.equal(await commands.confirmRequestStart?.(t.id, approvalId, 'claim-a', false), false);
  }
});


test('handing back a failed start reopens the normal decline on the asking runner', async () => {
  const h = makeHarness();
  const t = create(h).thread;
  h.adapter.last.init();
  const approvalId = 'request-1';
  const card = h.runner.requestCard(t.id, {
    approvalId, title: 'Start a thread on another runner?', input: {}, minutes: 60,
    check: async () => { throw new Error('The request is still being started.'); },
  });
  assert.equal(h.runner.confirmRequestStart(t.id, approvalId, 'claim-a', false), true);
  assert.equal(h.runner.confirmRequestStart(t.id, approvalId, 'claim-b', false), true);
  assert.equal(h.runner.confirmRequestStart(t.id, approvalId, 'claim-b', true), true);
  await assert.rejects(async () => h.runner.respondApproval({ threadId: t.id, approvalId, decision: 'deny' }), /being started/);
  assert.equal(h.runner.confirmRequestStart(t.id, approvalId, 'claim-a', true), true);
  h.runner.respondApproval({ threadId: t.id, approvalId, decision: 'deny' });
  assert.equal((await card).status, 'declined');
});

test('a draining runner that finished with its last word unread is no crash to report, one that left its drain file is', async () => {
  const { Peers, writeDrainInfo, removeDrainInfo, drainFile } = await import('../../src/handover.ts');
  type PeerClient = import('../../src/handover.ts').PeerClient;
  for (const finished of [true, false]) {
    const h = makeHarness();
    const pid = finished ? 424280 : 424281;
    writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-last'] });
    let closed!: () => void;
    let alive = true;
    const said: string[] = [];
    const adopted = Promise.withResolvers<{ crashed?: boolean } | undefined>();
    const say = (level: string) => (msg: string) => void said.push(`${level}: ${msg}`);
    const peers = new Peers({
      home: h.home, token: 't', log: { ...nullLogger, info: say('info'), warn: say('warn'), error: say('error') },
      goneWaitMs: 15, alive: () => alive, sweep: async () => {},
      runner: { adopt: (_id, opts) => (adopted.resolve(opts), undefined), publish: () => {}, waitedOnDeleted: () => {} },
      connect: async () => ({
        call: async (method: string) => (method === 'drain.hello' ? { threads: ['t-last'] } : method === 'threads.list' ? { threads: [{ id: 't-last', title: 'Last', lastActivityAt: '' }] } : {}),
        // Its drain.handedOver never arrives: the socket went with it unread.
        onNotification: () => () => {},
        waitClosed: () => new Promise<void>((r) => (closed = r)),
        close: () => {},
      }) as unknown as PeerClient,
    });
    await peers.connectAll();
    peers.startAdopting();
    // As main.ts's stop does on the way out of a runner that handed everything over.
    if (finished) removeDrainInfo(h.home, pid);
    alive = false;
    closed();
    // Taken in as before either way: that ends a turn in flight and leaves a thread at rest alone.
    assert.deepEqual(await adopted.promise, { crashed: true });
    const crash = said.filter((l) => /as after a crash/.test(l));
    const quiet = said.filter((l) => /finished before its last word was read/.test(l));
    if (finished) {
      assert.deepEqual(crash, []);
      assert.equal(quiet.length, 1);
      assert.match(quiet[0]!, /^info: /);
    } else {
      assert.equal(crash.length, 1);
      assert.match(crash[0]!, /^warn: /);
      assert.deepEqual(quiet, []);
    }
    assert.equal(fs.existsSync(drainFile(h.home, pid)), false);
    peers.close();
  }
});

test('Peers.takeIn escalates SIGTERM to SIGKILL and never adopts while the draining process still lives', async () => {
  const { Peers, writeDrainInfo, drainFile } = await import('../../src/handover.ts');
  // Case 1: ignores SIGTERM, dies on SIGKILL -> swept and adopted only after exit.
  {
    const h = makeHarness();
    const pid = 424290;
    writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-stuck'] });
    let closed!: () => void;
    let alive = true;
    const events: string[] = [];
    const done = Promise.withResolvers<void>();
    const peers = new Peers({
      home: h.home, token: 't', log: nullLogger,
      goneWaitMs: 15, killWaitMs: 25, sigkillWaitMs: 25,
      alive: () => alive,
      kill: (_p, sig) => {
        events.push(`kill:${sig}`);
        if (sig === 'SIGKILL') alive = false;
      },
      sweep: async () => void events.push('sweep'),
      runner: { adopt: (id) => (events.push(`adopt:${id}`), done.resolve(), undefined), publish: () => {}, waitedOnDeleted: () => {} },
      connect: async () => ({
        call: async (method: string) => (method === 'drain.hello' ? { threads: ['t-stuck'] } : method === 'threads.list' ? { threads: [{ id: 't-stuck', title: 'Stuck', lastActivityAt: '' }] } : {}),
        onNotification: () => () => {},
        waitClosed: () => new Promise<void>((r) => (closed = r)),
        close: () => {},
      }) as any,
    });
    await peers.connectAll();
    peers.startAdopting();
    closed();
    await done.promise;
    assert.deepEqual(events, ['kill:SIGTERM', 'kill:SIGKILL', 'sweep', 'adopt:t-stuck']);
    assert.equal(fs.existsSync(drainFile(h.home, pid)), false);
  }
  // Case 2: survives SIGKILL wait, then exits later -> stays untouched while alive, then retry sweeps and adopts once dead.
  {
    const h = makeHarness();
    const pid = 424291;
    writeDrainInfo(h.home, { pid, port: 1, version: 'old', since: new Date().toISOString(), threads: ['t-immortal'] });
    let closed!: () => void;
    let alive = true;
    const events: string[] = [];
    const waited = Promise.withResolvers<void>();
    const adopted = Promise.withResolvers<void>();
    const log = { ...nullLogger, error: (msg: string) => { if (/could not be stopped/.test(msg)) waited.resolve(); } };
    const peers = new Peers({
      home: h.home, token: 't', log,
      goneWaitMs: 15, killWaitMs: 25, sigkillWaitMs: 25, retryWaitMs: 20,
      alive: () => alive,
      kill: (_p, sig) => void events.push(`kill:${sig}`),
      sweep: async () => void events.push('sweep'),
      runner: { adopt: (id) => (events.push(`adopt:${id}`), adopted.resolve(), undefined), publish: () => {}, waitedOnDeleted: () => {} },
      connect: async () => ({
        call: async (method: string) => (method === 'drain.hello' ? { threads: ['t-immortal'] } : method === 'threads.list' ? { threads: [{ id: 't-immortal', title: 'Immortal', lastActivityAt: '' }] } : {}),
        onNotification: () => () => {},
        waitClosed: () => new Promise<void>((r) => (closed = r)),
        close: () => {},
      }) as any,
    });
    try {
      await peers.connectAll();
      peers.startAdopting();
      closed();
      await waited.promise;
      assert.deepEqual(events.slice(0, 2), ['kill:SIGTERM', 'kill:SIGKILL']);
      assert.equal(fs.existsSync(drainFile(h.home, pid)), true, 'drain file stays while the old process lives');
      assert.equal(peers.isArriving('t-immortal'), true);
      // Process finishes exiting after blocked I/O: retry cleans up and adopts.
      alive = false;
      await adopted.promise;
      assert.equal(events.includes('sweep'), true);
      assert.equal(events.includes('adopt:t-immortal'), true);
      assert.equal(fs.existsSync(drainFile(h.home, pid)), false);
      assert.equal(peers.isArriving('t-immortal'), false);
    } finally {
      peers.close();
    }
  }
});

test('a draining runner whose drain file disappears abandons kept threads without overwriting thread.json', async () => {
  const h = makeHarness();
  const busy = create(h, 'Working').thread;
  const s = h.adapter.last;
  s.init();
  let drainPresent = true;
  let abandoned = 0;
  const handed: string[] = [];
  await h.runner.beginDrain([busy.id], {
    onHandedOver: (id) => handed.push(id),
    ready: () => false,
    stillDraining: () => drainPresent,
    onAbandoned: () => abandoned++,
    checkMs: 1_000,
  });

  // Simulate another primary taking over, renaming, and archiving the thread on disk.
  const newer = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  newer.title = 'Archived on the new runner';
  newer.archivedAt = '2026-11-28T06:45:42.695Z';
  newer.archivedBy = 'quietInbox';
  fs.writeFileSync(threadFile(h, busy.id), JSON.stringify(newer, null, 1) + '\n');

  // Drain file vanishes; the next check abandons kept threads without saving.
  drainPresent = false;
  h.clock.advance(1_000);
  await tick();
  assert.equal(abandoned, 1);
  assert.deepEqual(handed, []);
  assert.equal(h.runner.has(busy.id), false);

  // Even a late CLI exit or shutdown must not overwrite the primary's thread.json.
  s.text('late', 'late output');
  s.result('completed');
  await h.runner.shutdown({ save: false });
  const onDisk = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  assert.equal(onDisk.title, 'Archived on the new runner');
  assert.equal(onDisk.archivedAt, '2026-11-28T06:45:42.695Z');
});

test('beginDrain cancels PR watch timer, keeps live patch polling summary-only until drain is lost', async () => {
  const h = makeHarness();
  const busy = create(h, 'Busy').thread;
  const s = h.adapter.last;
  s.init();
  let drainPresent = true;
  // Arm both timers before draining.
  h.runner.armLivePoll();
  assert.ok(h.runner.liveTimer, 'liveTimer armed before drain');
  h.runner.prWatch = { 'o/r#1': { url: 'https://github.com/o/r/pull/1', thread: busy.id, since: new Date().toISOString(), seen: [] } };
  h.runner.armPrWatch();
  assert.ok(h.runner.prWatchTimer, 'prWatchTimer armed before drain');

  await h.runner.beginDrain([busy.id], { onHandedOver: () => {}, ready: () => false, stillDraining: () => drainPresent });
  assert.equal(h.runner.prWatchTimer, undefined, 'prWatchTimer cancelled on drain');
  assert.ok(h.runner.liveTimer, 'liveTimer stays on for kept threads while draining');
  // Re-arming prWatch while draining is a no-op.
  h.runner.armPrWatch();
  assert.equal(h.runner.prWatchTimer, undefined);

  // Runtime-only summary updates emit thread.updated without touching thread.json.
  const sentinel = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  sentinel.title = 'External disk sentinel';
  fs.writeFileSync(threadFile(h, busy.id), JSON.stringify(sentinel, null, 1) + '\n');
  const updated: string[] = [];
  const off = h.runner.onNotification((n) => {
    if (n.method === 'thread.updated') updated.push(n.params.thread.id);
  });
  h.runner.markSummaryDirty(h.runner.threads.get(busy.id)!);
  off();
  assert.deepEqual(updated, [busy.id]);
  const after = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  assert.equal(after.title, 'External disk sentinel', 'markSummaryDirty did not overwrite thread.json');

  // Once the drain file disappears, liveTimer is cancelled and won't re-arm.
  drainPresent = false;
  assert.equal(h.runner.drainLost(), true);
  assert.equal(h.runner.liveTimer, undefined, 'liveTimer cancelled on drainLost');
  h.runner.armLivePoll();
  assert.equal(h.runner.liveTimer, undefined);
});

test('drainLost blocks writes immediately in flush, emit, and mid-letGo before the next checkHandovers tick', async () => {
  const h = makeHarness();
  const busy = create(h, 'Busy').thread;
  const s = h.adapter.last;
  s.init();
  let drainPresent = true;
  let abandoned = 0;
  const handed: string[] = [];
  await h.runner.beginDrain([busy.id], {
    onHandedOver: (id) => handed.push(id),
    ready: () => true,
    stillDraining: () => drainPresent,
    onAbandoned: () => abandoned++,
    checkMs: 60_000,
  });

  // Start letGo (turn finishes, but rt.closing holds letGo mid-flight).
  const closing = Promise.withResolvers<void>();
  const st = h.runner.threads.get(busy.id)!;
  st.rt.closing = closing.promise;
  s.result('completed');
  await tick();
  assert.equal(h.runner.draining?.going.has(busy.id), true, 'thread is mid-letGo');
  assert.ok(h.runner.draining?.timer, 'checkHandovers timer stays armed while threads are going');

  // Primary overwrites thread.json and removes the drain file before letGo finishes.
  const newer = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  newer.title = 'Primary won';
  newer.archivedAt = '2026-11-28T06:45:42.695Z';
  fs.writeFileSync(threadFile(h, busy.id), JSON.stringify(newer, null, 1) + '\n');
  const seqBefore = h.events(busy.id).length;
  drainPresent = false;

  // Immediate direct store.save, emit, or flush sees drainLost without waiting for checkMs.
  h.store.save(st.rec);
  assert.throws(() => h.runner.emit(st, { type: 'system.note', text: 'stale note' }), /deleted/);
  closing.resolve();
  await tick();
  assert.equal(abandoned, 1);
  assert.deepEqual(handed, []);
  assert.equal(h.events(busy.id).length, seqBefore, 'no stale event appended');
  const onDisk = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  assert.equal(onDisk.title, 'Primary won', 'neither direct store.save nor letGo overwrote thread.json');
  assert.equal(onDisk.archivedAt, '2026-11-28T06:45:42.695Z');
});

test('markSummaryDirty still emits thread.updated when a record save retry keeps failing', () => {
  const h = makeHarness();
  const t = create(h, 'Retry test').thread;
  const st = h.runner.threads.get(t.id)!;
  const origSave = h.store.save.bind(h.store);
  h.store.save = () => {
    throw new Error('EACCES');
  };
  const updated: string[] = [];
  const off = h.runner.onNotification((n) => {
    if (n.method === 'thread.updated' && n.params.thread.id === t.id) updated.push(t.id);
  });
  try {
    h.runner.markDirty(st);
    assert.equal(updated.length, 1, 'initial failed save still notifies');
    // Plain retry without new summary changes suppresses duplicate notification.
    h.runner.flush();
    assert.equal(updated.length, 1);
    // Fresh summary update while save is still failing must notify.
    h.runner.markSummaryDirty(st);
    assert.equal(updated.length, 2, 'fresh summaryDirty notifies despite ongoing saveRetry');
  } finally {
    off();
    h.store.save = origSave;
  }
});

test('beginDrain cancels snooze and CI timers, and adopt resumes waitingOnRuns on the primary', async () => {
  const h = makeHarness();
  const t = create(h, 'CI wait').thread;
  const s = h.adapter.last;
  s.init();
  const st = h.runner.threads.get(t.id)!;
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitForRuns: ['https://github.com/o/r/actions/runs/99'] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'ok', truncated: false, images: [] } });
  s.result('completed');
  assert.ok(st.rt.ciTimer, 'ciTimer armed before drain');
  assert.ok(h.runner.snoozeTimer, 'snoozeTimer armed before drain');

  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), ready: () => false });
  assert.equal(st.rt.ciTimer, undefined, 'ciTimer cancelled on drain');
  assert.equal(h.runner.snoozeTimer, undefined, 'snoozeTimer cancelled on drain');

  // Hand it over and verify the primary resumes CI watching on adopt.
  h.runner.draining!.ready = () => true;
  h.runner.recheckHandovers();
  await tick();
  assert.deepEqual(handed, [t.id]);
  const b = primary(h, [t.id]);
  let polled = 0;
  b.runner.ciShell = async () => {
    polled++;
    return JSON.stringify({ status: 'completed', conclusion: 'success', name: 'CI', html_url: 'https://github.com/o/r/actions/runs/99' });
  };
  b.runner.adopt(t.id);
  const adoptedSt = b.runner.threads.get(t.id)!;
  assert.ok(adoptedSt.rt.ciTimer, 'primary armed ciTimer on adopt for waitingOnRuns');
  assert.equal(polled, 0);
});

test('shutdown({ save: true }) checks drainLost() and abandons a mid-turn kept thread cleanly without throwing or writing', async () => {
  const h = makeHarness();
  const busy = create(h, 'Mid-turn').thread;
  const s = h.adapter.last;
  s.init();
  let drainPresent = true;
  await h.runner.beginDrain([busy.id], {
    onHandedOver: () => {},
    ready: () => false,
    stillDraining: () => drainPresent,
    checkMs: 60_000,
  });

  // Simulate drain-<pid>.json disappearing during stop()'s await sync.stop(),
  // after save = true was computed and before shutdown({ save: true }) runs.
  const newer = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  newer.title = 'Taken over on primary';
  newer.archivedAt = '2026-11-28T06:45:42.695Z';
  fs.writeFileSync(threadFile(h, busy.id), JSON.stringify(newer, null, 1) + '\n');
  const seqBefore = h.events(busy.id).length;
  drainPresent = false;

  await h.runner.shutdown({ save: true });
  assert.equal(h.events(busy.id).length, seqBefore, 'no turn-interrupted event appended');
  const onDisk = JSON.parse(fs.readFileSync(threadFile(h, busy.id), 'utf8'));
  assert.equal(onDisk.title, 'Taken over on primary');
  assert.equal(onDisk.archivedAt, '2026-11-28T06:45:42.695Z');
});

test('adopt resumes ordinary open CI workflow watches (without waitingOnRuns) after a handover', async () => {
  const h = makeHarness();
  const t = create(h, 'Push without waitForRuns').thread;
  const s = h.adapter.last;
  s.init();
  const st = h.runner.threads.get(t.id)!;
  st.rec.ciRuns = { watches: [{ key: 'commit:deadbeef', sha: 'deadbeef', repo: 'o/r', since: new Date(h.clock.now()).toISOString() }], runs: [], quiet: 0 };
  h.runner.markDirty(st);
  h.runner.kickCiRuns(st);
  assert.ok(st.rt.ciTimer, 'ciTimer armed before drain');

  const handed: string[] = [];
  await h.runner.beginDrain([t.id], { onHandedOver: (id) => handed.push(id), ready: () => true });
  assert.equal(st.rt.ciTimer, undefined, 'ciTimer cancelled on drain');
  s.result('completed');
  await tick();
  assert.deepEqual(handed, [t.id]);

  const b = primary(h, [t.id]);
  b.runner.adopt(t.id);
  const adoptedSt = b.runner.threads.get(t.id)!;
  assert.ok(adoptedSt.rt.ciTimer, 'primary armed ciTimer on adopt for ordinary open CI watches');
});

// Daybreak finding 224: a new thread's first message, queued when a handover
// comes, keeps its creator's ceiling on the new runner, so a raise meanwhile
// holds it there.
test("a new thread's queued first message keeps its creator's ceiling across a handover", async () => {
  const h = makeHarness();
  const maker = create(h, 'Maker').thread;
  h.adapter.last.init();
  h.runner.update({ threadId: maker.id, permissionMode: 'ask' });
  // Its folder's settings looked at first, so the message waits in the queue.
  const r = h.runner as unknown as { needsPreLook: (st: unknown) => boolean; startPreLook: (st: unknown) => void };
  r.needsPreLook = () => true;
  r.startPreLook = () => {};
  const child = h.runner.create({ text: 'Push the release tag', accountId: 'claude-3', permissionMode: 'ask', startedBy: { kind: 'thread', label: 'Agent', threadId: maker.id }, creatorMode: 'ask' }).thread;
  await h.runner.beginDrain([], { onHandedOver: () => {}, backgroundMs: 30 * MIN });
  await tick();
  const file = JSON.parse(fs.readFileSync(threadFile(h, child.id), 'utf8'));
  assert.equal(file.scheduleStartCeiling, 'ask');
  assert.equal(file.queue[0].ceiling, 'ask');
  // Raised while it went across.
  file.permissionMode = 'full';
  fs.writeFileSync(threadFile(h, child.id), JSON.stringify(file));
  const b = primary(h, [maker.id, child.id]);
  b.runner.adopt(child.id);
  await tick();
  assert.ok(!b.adapter.sessions.flatMap((s) => s.sent).some((m) => m.text.includes('Push the release tag')));
  assert.equal(b.runner.get(child.id).needsYou, true);
});
