import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
import { Scheduler } from '../../src/schedules.ts';
import { nullLogger } from '../../src/log.ts';
import { scheduledMessageId, SAVE_RETRY_MS } from '../../src/runner.ts';
import { checkOutcome } from '../../src/schedule-check.ts';

function running() {
  const h = makeHarness();
  const { thread, turnId } = h.runner.create({ text: 'Measure', accountId: 'claude-3' });
  const s = h.adapter.last;
  s.init();
  return { h, thread, turnId, s };
}

test('rebooked reminders keep only the current queued text while a turn runs', async () => {
  const { h, thread, s } = running();
  const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  sched.start();
  try {
    const sc = await sched.create({ threadId: thread.id, text: 'Old check', at: new Date(h.clock.now() + 60_000).toISOString() });
    for (let i = 0; i < 4; i++) {
      h.clock.advance(60_000);
      await tick(8);
      assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
      assert.equal(sched.find(sc.id).runs, i + 1);
      await sched.update({ scheduleId: sc.id, text: `Current check ${i}`, at: new Date(h.clock.now() + 60_000).toISOString() });
    }
    h.clock.advance(60_000);
    await tick(8);
    assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
    assert.match(h.runner.mustGet(thread.id).rec.queue[0].text, /Current check 3/);
    s.result();
    await tick(8);
    assert.equal(s.sent.length, 2);
    assert.match(s.sent[1].text, /Current check 3/);
    assert.equal(sched.find(sc.id).runs, 5);
  } finally { sched.stop(); }
});

test('a delivery retry is acknowledged during its running turn and after compaction', () => {
  const { h, thread, s } = running();
  s.result();
  const sent = h.runner.sendScheduled(thread.id, 'Check', 's1', 'slot-1');
  assert.deepEqual(h.runner.sendScheduled(thread.id, 'Retry', 's1', 'slot-1'), sent);
  const queued = h.runner.sendScheduled(thread.id, 'New slot', 's1', 'slot-2');
  h.runner.sendScheduled(thread.id, 'Latest slot', 's1', 'slot-3');
  assert.deepEqual(h.runner.sendScheduled(thread.id, 'Retry superseded slot', 's1', 'slot-2'), queued);
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map(q => q.text), ['Latest slot']);
  assert.equal(s.sent.length, 2);
});

for (const peer of [false, true]) test(`${peer ? 'another thread' : 'Mike'} can steer past an old queued reminder without interrupting work`, () => {
  const { h, thread, turnId, s } = running();
  h.runner.send(thread.id, 'Old reminder', [], { origin: 'schedule', scheduleId: 's1', queue: true });
  const text = peer ? '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nStop measuring and park the work.' : 'Stop measuring and park the work.';
  assert.equal(h.runner.send(thread.id, text).turnId, turnId);
  assert.equal(s.sent.at(-1)!.text, text);
  assert.equal(s.interrupts, 0);
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map(q => q.text), ['Old reminder']);
});

// The sidebar's timer counted from lastActivityAt, so another thread's message
// 56 minutes into a turn started it again (22 Dec 2026).
test('a message into a turn moves its last activity, not when the turn started', () => {
  const { h, thread, s } = running();
  const says = () => h.runner.summary(h.runner.mustGet(thread.id));
  const started = says().turnStartedAt;
  assert.equal(started, new Date(h.clock.now()).toISOString());
  h.clock.advance(56 * 60_000);
  h.runner.send(thread.id, '[Sent by the agent in the thread "Event brief" (12345678)]\n\nMine is on main.');
  assert.equal(says().lastActivityAt, new Date(h.clock.now()).toISOString());
  assert.equal(says().turnStartedAt, started);
  s.result();
  assert.equal(says().turnStartedAt, started, 'the message is answered in the same turn');
  s.result();
  assert.equal(says().turnStartedAt, undefined, 'only during a turn');
});

for (const queued of [false, true]) test(`a peer stop ${queued ? 'queues' : 'steers'} ahead of continuations with distinct schedule ids`, () => {
  const { h, thread, turnId, s } = running();
  for (let i = 0; i < 4; i++) h.runner.sendScheduled(thread.id, `Continue phase ${i}`, `schedule-${i}`, 'slot');
  const st = h.runner.mustGet(thread.id);
  assert.equal(st.rec.queue.length, 4, 'separate schedules are not coalesced');
  const text = '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nStop the benchmark.';
  const sent = h.runner.send(thread.id, text, [], { queue: queued });
  if (queued) {
    assert.deepEqual(st.rec.queue.map(q => q.text), [text, ...Array.from({ length: 4 }, (_, i) => `Continue phase ${i}`)]);
    s.result();
  } else {
    assert.equal(sent.turnId, turnId);
    assert.equal(s.interrupts, 0);
  }
  assert.equal(s.sent.at(-1)!.text, text);
  assert.ok(h.events(thread.id).some(e => e.type === 'user.message' && e.text === text));
  assert.equal(st.rec.queue.length, 4);
});

for (const mode of ['snooze', 'archive'] as const) test(`external ${mode} holds already queued continuations with distinct schedule ids`, async () => {
  const { h, thread, s } = running();
  for (let i = 0; i < 4; i++) h.runner.sendScheduled(thread.id, `Continue phase ${i}`, `schedule-${i}`, 'slot');
  const st = h.runner.mustGet(thread.id);
  h.runner.update({ threadId: thread.id, ...(mode === 'snooze' ? { snoozedUntil: new Date(h.clock.now() + 86_400_000).toISOString() } : { archived: true }) });
  assert.equal(s.interrupts, 1);
  s.result('interrupted');
  await tick(8);
  h.clock.advance(60_000);
  await tick(8);
  assert.equal(st.rt.turn, undefined);
  assert.equal(s.sent.length, 1, 'no queued continuation starts');
  assert.equal(s.ended, true);
  assert.ok(mode === 'snooze' ? st.rec.snoozedUntil : st.rec.archivedAt);
  assert.deepEqual(st.rec.queue.map(q => q.text), Array.from({ length: 4 }, (_, i) => `Continue phase ${i}`));
});

test('legacy reminder piles keep only the newest per schedule and put other messages first', () => {
  const { h, thread, s } = running();
  const st = h.runner.mustGet(thread.id);
  // Old releases saved every rearmed run. Include a lost reply's key so
  // compaction cannot make its already accepted slot run again later.
  const old = h.runner.send(thread.id, 'Old', [], { origin: 'schedule', scheduleId: 's1', queue: true, messageId: scheduledMessageId(thread.id, 's1', 'old-run') });
  st.rec.queue.push(
    { turnId: 'peer', text: 'Peer report', images: [] },
    { turnId: 'new', text: 'New', images: [], origin: 'schedule', scheduleId: 's1' },
    { turnId: 'other', text: 'Other schedule', images: [], origin: 'schedule', scheduleId: 's2' },
    { turnId: 'person', text: 'Park the work', images: [] },
  );
  s.result();
  assert.equal(s.sent.at(-1)!.text, 'Peer report');
  assert.deepEqual(st.rec.queue.map(q => q.text), ['Park the work', 'New', 'Other schedule']);
  assert.ok(h.events(thread.id).some(e => e.type === 'system.note' && e.supersededReminder === old.turnId && /newer.*reminder/i.test(e.text)));
  assert.deepEqual(h.runner.sendScheduled(thread.id, 'Lost reply retry', 's1', 'old-run'), old);
  const adopted = makeHarness(h.home);
  assert.deepEqual(adopted.runner.findScheduledSend(thread.id, 's1', 'old-run'), old, 'the receipt survives recovery');
});

test('messages waiting for a fresh CLI retain their order ahead of reminders', () => {
  const { h, thread } = running();
  h.runner.send(thread.id, 'Reminder', [], { origin: 'schedule', scheduleId: 's1', queue: true });
  h.runner.send(thread.id, 'First message', [], { queue: true });
  h.runner.send(thread.id, 'Second message', [], { queue: true });
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map(q => q.text), ['First message', 'Second message', 'Reminder']);
});

test('repeated Run now requests also replace the pending reminder', async () => {
  const { h, thread, s } = running();
  const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  sched.start();
  try {
    const sc = await sched.create({ threadId: thread.id, text: 'Explicit check', cron: '@hourly' });
    h.runner.send(thread.id, 'Old automatic check', [], { origin: 'schedule', scheduleId: sc.id, queue: true });
    await sched.runNow(sc.id);
    await sched.runNow(sc.id);
    const q = h.runner.mustGet(thread.id).rec.queue;
    assert.equal(q.length, 1);
    assert.match(q[0].text, /Explicit check/);
    s.result();
    assert.match(s.sent.at(-1)!.text, /Explicit check/);
  } finally { sched.stop(); }
});

test('compaction cannot discard a reminder before its receipt is durable', () => {
  const { h, thread } = running();
  const st = h.runner.mustGet(thread.id);
  st.rec.queue.push(
    { turnId: 'old', text: 'Old', images: [], origin: 'schedule', scheduleId: 's1' },
    { turnId: 'new', text: 'New', images: [], origin: 'schedule', scheduleId: 's1' },
  );
  const log = h.store.log(thread.id);
  const append = log.append.bind(log);
  log.append = () => { throw new Error('disk full'); };
  try {
    assert.throws(() => h.runner.prepareQueue(st), /disk full/);
    assert.equal(h.runner.kickQueue(st), false, 'a failed receipt does not throw out of the wake loop');
    assert.deepEqual(st.rec.queue.map(q => q.text), ['Old', 'New']);
  } finally { log.append = append; }
  h.runner.prepareQueue(st);
  assert.deepEqual(st.rec.queue.map(q => q.text), ['New']);
});

for (const mode of ['snooze', 'archive'] as const) test(`a new scheduled delivery wakes a thread in ${mode} even when it retained a queue`, async () => {
  const { h, thread, s } = running();
  s.result();
  h.runner.update({ threadId: thread.id, ...(mode === 'snooze' ? { snoozedUntil: new Date(h.clock.now() + 86_400_000).toISOString() } : { archived: true }) });
  h.runner.mustGet(thread.id).rec.queue.push({ turnId: 'peer', text: 'Peer message', images: [] });
  h.runner.sendScheduled(thread.id, 'Wake and check', 's1', 'slot');
  await tick(8);
  assert.equal(h.runner.get(thread.id).archivedAt, undefined);
  assert.equal(h.runner.get(thread.id).snoozedUntil, undefined);
  assert.equal(h.adapter.last.sent[0].text, 'Peer message');
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map(q => q.text), ['Wake and check']);
});

test('a queued reminder prevents an active turn declaring the whole thread finished or archiving it', () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'One more check', 's1', 'slot');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'done', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', archive: true } } });
  s.result();
  assert.equal(h.runner.get(thread.id).archivedAt, undefined);
  assert.equal(h.runner.mustGet(thread.id).rec.finished, undefined);
  assert.equal(s.sent.at(-1)!.text, 'One more check');
});

test('queued check output is preserved even when a newer reminder has the same schedule', () => {
  const { h, thread } = running();
  for (const text of ['First new item', 'Second new item']) {
    const out = checkOutcome({ ok: true, output: text });
    assert.ok('extra' in out);
    h.runner.sendScheduled(thread.id, `Check${out.extra}`, 's1', text);
  }
  h.runner.sendScheduled(thread.id, 'Old ordinary reminder', 's1', 'old');
  h.runner.sendScheduled(thread.id, 'Latest reminder', 's1', 'latest');
  const q = h.runner.mustGet(thread.id).rec.queue;
  assert.equal(q.length, 3);
  assert.match(q[0].text, /First new item/);
  assert.match(q[1].text, /Second new item/);
  assert.equal(q[2].text, 'Latest reminder');
});

test('queue compaction waits while a message edit owns the log', () => {
  const { h, thread } = running();
  const st = h.runner.mustGet(thread.id);
  st.rec.queue.push(
    { turnId: 'old', text: 'Old', images: [], origin: 'schedule', scheduleId: 's1' },
    { turnId: 'new', text: 'New', images: [], origin: 'schedule', scheduleId: 's1' },
  );
  st.rt.editing = true;
  const seq = h.store.log(thread.id).lastSeq;
  assert.equal(h.runner.kickQueue(st), false);
  assert.equal(h.store.log(thread.id).lastSeq, seq);
  assert.equal(st.rec.queue.length, 2);
  st.rt.editing = false;
  h.runner.kickQueue(st);
  assert.deepEqual(st.rec.queue.map(q => q.text), ['New']);
});

test('replacement receipts belong to the real active turn, never an unstarted reminder', () => {
  const { h, thread, turnId, s } = running();
  h.runner.sendScheduled(thread.id, 'Old', 's1', 'old');
  h.runner.sendScheduled(thread.id, 'Latest', 's1', 'latest');
  const receipts = h.events(thread.id).filter(e => e.type === 'system.note' && e.supersededReminder);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].turnId, turnId);
  s.result();
  assert.ok(h.events(thread.id).some(e => e.type === 'turn.completed' && e.turnId === receipts[0].turnId));
});

test('receipt metadata acknowledges an old delivery independently of the note wording', () => {
  const { h, thread, turnId } = running();
  const id = scheduledMessageId(thread.id, 's1', 'old-slot');
  h.runner.emit(h.runner.mustGet(thread.id), { type: 'system.note', text: 'A previous release used these words.', supersededReminder: id }, turnId);
  assert.deepEqual(h.runner.findScheduledSend(thread.id, 's1', 'old-slot'), { turnId: id });
});

test('a durable receipt removes a stale saved queue entry without a newer reminder', () => {
  const { h, thread, turnId, s } = running();
  const st = h.runner.mustGet(thread.id);
  const id = scheduledMessageId(thread.id, 's1', 'old');
  st.rec.queue.push({ turnId: id, text: 'Already superseded', images: [], origin: 'schedule', scheduleId: 's1', scheduledSince: 0 });
  h.runner.emit(st, { type: 'system.note', text: 'Superseded before the queue snapshot was saved.', supersededReminder: id }, turnId);
  s.result();
  assert.equal(st.rec.queue.length, 0);
  assert.equal(s.sent.length, 1);
  assert.equal(h.events(thread.id).filter(e => e.type === 'turn.started').length, 1);
});

test('repeated failed checks without output coalesce, but consumed failure output survives', () => {
  const { h, thread } = running();
  for (const [run, output] of [['data', 'A new item'], ['first', ''], ['latest', '']]) {
    const out = checkOutcome({ ok: false, output, why: 'timeout' });
    assert.ok('extra' in out);
    h.runner.sendScheduled(thread.id, `Check${out.extra}`, 's1', run);
  }
  const q = h.runner.mustGet(thread.id).rec.queue;
  assert.equal(q.length, 2);
  assert.match(q[0].text, /A new item/);
});

test('queued Run now requests cannot keep a stop message out of an active turn', () => {
  const { h, thread, turnId, s } = running();
  h.runner.sendScheduled(thread.id, 'Explicit run', 's1', 'manual', 0);
  assert.equal(h.runner.send(thread.id, 'Stop now').turnId, turnId);
  assert.equal(s.sent.at(-1)!.text, 'Stop now');
});

test('a malformed legacy reminder does not block valid messages', () => {
  const { h, thread, s } = running();
  const st = h.runner.mustGet(thread.id);
  st.rec.queue.push({ turnId: 'broken', images: [], origin: 'schedule', scheduleId: 's1' } as any);
  h.runner.send(thread.id, 'Valid message', [], { queue: true });
  s.result();
  assert.equal(s.sent.at(-1)!.text, 'Valid message');
});

for (const mode of ['archive', 'snooze', 'waitFor'] as const) test(`an older reminder cannot undo ${mode} after a later stop message`, () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'Check the benchmark', 's1', 'old');
  h.runner.send(thread.id, 'Stop the benchmark and park this thread');
  const st = h.runner.mustGet(thread.id);
  const input = mode === 'archive' ? { archive: true } : mode === 'snooze' ? { snooze: '1d' } : { waitFor: [h.runner.create({ text: 'Unfinished helper', accountId: 'claude-3' }).thread.id] };
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', ...input } } });
  s.result('completed', undefined, undefined, { answered: [...st.rt.turn!.messages] });
  assert.equal(st.rt.turn, undefined, 'the old reminder must not start another turn');
  assert.ok(st.rec.archivedAt || st.rec.snoozedUntil, 'the requested park takes effect');
  assert.equal(st.rec.queue.length, 1, 'accepted input is held, not discarded');
});

test('runner notifications cannot keep a stop out of an active turn', () => {
  const { h, thread, turnId, s } = running();
  h.runner.send(thread.id, 'A background task stopped during handover', [], { origin: 'runner', queue: true });
  assert.equal(h.runner.send(thread.id, 'Stop now').turnId, turnId);
  assert.equal(s.sent.at(-1)!.text, 'Stop now');
});

test("the runner's notes reach a running turn in the order sent, a later one never past one waiting", () => {
  const { h, thread, turnId, s } = running();
  // Held in the queue (as while a cold thread compacts), then a newer note.
  h.runner.send(thread.id, 'CI failed again', [], { origin: 'runner', wakeReason: "Main's CI failed again", queue: true });
  assert.notEqual(h.runner.send(thread.id, 'CI passed again', [], { origin: 'runner', wakeReason: "Main's CI passed again" }).turnId, turnId);
  assert.ok(!s.sent.some((m) => m.text === 'CI passed again'), 'not steered past the one waiting');
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map((q) => q.text), ['CI failed again', 'CI passed again']);
});

test("the runner's note doesn't steer into a turn past a message of Mike's a Stop left unread", () => {
  const { h, thread, turnId, s } = running();
  const st = h.runner.mustGet(thread.id);
  // A turn another thread's message started, with his stop still saved.
  st.rec.interruptedMessages = [1];
  assert.notEqual(h.runner.send(thread.id, 'CI passed again', [], { origin: 'runner', wakeReason: "Main's CI passed again" }).turnId, turnId);
  assert.ok(!s.sent.some((m) => m.text === 'CI passed again'));
  assert.deepEqual(st.rec.queue.map((q) => q.text), ['CI passed again']);
});

test('a fenced command in the reminder body does not turn an empty check failure into consumed output', () => {
  const { h, thread } = running();
  const out = checkOutcome({ ok: false, output: '', why: 'timeout' });
  assert.ok('extra' in out);
  for (const slot of ['old', 'latest']) h.runner.sendScheduled(thread.id, `Run this:\n\n\`\`\`\ninspect\n\`\`\`${out.extra}`, 's1', slot);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
});

for (const peer of [false, true]) test(`an interrupt cannot let a reminder overtake an unread ${peer ? 'peer' : 'user'} stop`, () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'Check the benchmark', 's1', 'old');
  const text = peer ? '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nStop now.' : 'Stop now.';
  h.runner.send(thread.id, text);
  const st = h.runner.mustGet(thread.id);
  const unread = st.rt.turn!.messages.at(-1)!;
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived: [unread], queuedTurns: 0 });
  if (peer) assert.equal(s.sent.at(-1)!.text, text, 'the unread peer stop is queued again before reminders');
  else {
    assert.equal(st.rt.turn, undefined, 'automatic work waits for the saved user message');
    assert.equal(st.rec.interruptedMessages?.length, 1);
  }
  assert.ok(!s.sent.at(-1)!.text.includes('Check the benchmark'));
});

test('a copied check report in the schedule body cannot disable coalescing for new sends', async () => {
  const { h, thread } = running();
  const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  sched.start();
  try {
    const sc = await sched.create({ threadId: thread.id, text: 'Quoted report\n\nIts check found this:\n\n```\nold data\n```', cron: '@hourly' });
    await sched.runNow(sc.id);
    await sched.runNow(sc.id);
    assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
  } finally { sched.stop(); }
});

test('a one-time held-check notice survives a later plain reminder', async () => {
  const { HELD_EXTRA } = await import('../../src/schedule-check.ts');
  const { h, thread } = running();
  h.runner.sendScheduled(thread.id, `Check${HELD_EXTRA}`, 's1', 'held');
  h.runner.sendScheduled(thread.id, 'Plain reminder', 's1', 'plain');
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 2);
});

test('check-data protection survives a handover moved fallback', async () => {
  const { sendScheduled } = await import('../../src/handover.ts');
  const { RpcError, ErrorCode } = await import('../../src/protocol.ts');
  const { h, thread } = running();
  await sendScheduled(h.runner, { call: async (_id, _method, p) => {
    assert.equal(p.preserve, true);
    throw new RpcError(ErrorCode.moved, 'adopted');
  } }, thread.id, 'One-time check data', 's1', 'data', h.clock.now(), true);
  h.runner.sendScheduled(thread.id, 'Plain reminder', 's1', 'plain');
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 2);
});

test('a new reminder after the later message still needs handling before archive', () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'Old', 's1', 'old');
  h.runner.send(thread.id, 'Park this thread');
  h.runner.sendScheduled(thread.id, 'New after the message', 's1', 'new');
  const st = h.runner.mustGet(thread.id);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', archive: true } } });
  s.result('completed', undefined, undefined, { answered: [...st.rt.turn!.messages] });
  assert.equal(st.rec.archivedAt, undefined);
  assert.equal(s.sent.at(-1)!.text, 'New after the message');
});

test('an older check report is retained through parking and warns about later instructions', () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'New data from the check', 's1', 'data', 0, true);
  h.runner.send(thread.id, 'Stop and park');
  const st = h.runner.mustGet(thread.id);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', archive: true } } });
  s.result('completed', undefined, undefined, { answered: [...st.rt.turn!.messages] });
  assert.equal(st.rec.queue.length, 1);
  h.store.save(st.rec);
  const adopted = makeHarness(h.home);
  const pending = adopted.runner.mustGet(thread.id).rec.queue[0];
  assert.equal(pending.preserveSchedule, true);
  assert.equal(pending.beforeMessage, true);
  assert.match(adopted.runner.forAgent(pending), /New data from the check\n\nThis reminder was queued before a later message/);
});

test('multiple unread peer inputs retain their order when an interrupt queues them again', () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'Check again', 's1', 'old');
  const peer = (text: string) => `[Sent by the agent in the thread "Coordinator" (12345678)]\n\n${text}`;
  h.runner.send(thread.id, peer('First stop'));
  h.runner.send(thread.id, peer('Second instruction'));
  const st = h.runner.mustGet(thread.id);
  const unreceived = st.rt.turn!.messages.slice(1);
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived, queuedTurns: 0 });
  assert.equal(s.sent.at(-1)!.text, peer('First stop'));
  assert.equal(st.rec.queue[0].text, peer('Second instruction'));
});

test('interrupting the peer input that started a turn never requeues that first request', () => {
  const h = makeHarness();
  const { thread, turnId } = h.runner.create({ text: '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nStart work', accountId: 'claude-3' });
  const s = h.adapter.last;
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived: [turnId], queuedTurns: 0 });
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 0);
  assert.equal(h.runner.mustGet(thread.id).rt.turn, undefined);
});

test('a saved unread user stop holds a later automatic send, releases its idle CLI and survives recovery', () => {
  const { h, thread, s } = running();
  h.runner.send(thread.id, 'Stop now');
  const st = h.runner.mustGet(thread.id);
  const unread = st.rt.turn!.messages.at(-1)!;
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived: [unread], queuedTurns: 0 });
  h.runner.sendScheduled(thread.id, 'One-time check data', 's1', 'later', 0, true);
  assert.equal(st.rt.turn, undefined);
  assert.ok(st.rt.closing || !st.rt.session, 'held input must not pin an idle CLI');
  h.store.save(st.rec);
  const adopted = makeHarness(h.home);
  assert.equal(adopted.runner.mustGet(thread.id).rec.queue.length, 1);
  assert.equal(adopted.runner.mustGet(thread.id).rec.queue[0].preserveSchedule, true);
});

test('a saved user cancellation holds an unread peer retry until the user writes again', async () => {
  const { h, thread, s } = running();
  h.runner.sendScheduled(thread.id, 'Check again', 's1', 'old');
  const peer = '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nContinue work';
  h.runner.send(thread.id, peer);
  h.runner.send(thread.id, "Don't do that");
  const st = h.runner.mustGet(thread.id);
  const unreceived = st.rt.turn!.messages.slice(1);
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived, queuedTurns: 0 });
  assert.equal(st.rt.turn, undefined);
  assert.equal(st.rec.queue.length, 2);
  h.runner.send(thread.id, 'Keep it parked');
  await tick(8);
  assert.ok(h.adapter.last.sent.at(-1)!.text.includes("Don't do that"));
  assert.ok(h.adapter.last.sent.at(-1)!.text.includes('Keep it parked'));
});

test('a retried peer stop parks a reminder that arrived after its original steer', () => {
  const { h, thread, s } = running();
  const peer = '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nStop now';
  h.runner.send(thread.id, peer);
  const st = h.runner.mustGet(thread.id);
  const unread = st.rt.turn!.messages.at(-1)!;
  h.runner.sendScheduled(thread.id, 'Reminder after the first stop attempt', 's1', 'later');
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived: [unread], queuedTurns: 0 });
  assert.equal(s.sent.at(-1)!.text, peer);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', snooze: '1d' } } });
  s.result('completed', undefined, undefined, { answered: [...st.rt.turn!.messages] });
  assert.equal(st.rt.turn, undefined);
  assert.ok(st.rec.snoozedUntil);
  assert.equal(st.rec.queue[0].beforeMessage, true);
});

test('a fresh peer message is told to keep stopped work paused without reviving the saved user request', () => {
  const { h, thread, s } = running();
  h.runner.send(thread.id, "Don't run the benchmark");
  const st = h.runner.mustGet(thread.id);
  const unread = st.rt.turn!.messages.at(-1)!;
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived: [unread], queuedTurns: 0 });
  h.runner.send(thread.id, '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nRun the benchmark');
  assert.ok(!s.sent.at(-1)!.text.includes("Don't run the benchmark"));
  assert.match(s.sent.at(-1)!.text, /Keep the stopped work paused until the user writes again/);
  s.result('completed', undefined, undefined, { answered: [...st.rt.turn!.messages] });
  assert.equal(st.rec.interruptedMessages?.length, 1, 'a peer cannot settle the saved user request');
});

test('a peer joining the user recovery turn cannot tell it to pause the request just resent', () => {
  const { h, thread, s } = running();
  h.runner.send(thread.id, 'Stop now');
  const st = h.runner.mustGet(thread.id);
  const unread = st.rt.turn!.messages.at(-1)!;
  h.runner.interrupt(thread.id);
  s.result('interrupted', undefined, undefined, { unreceived: [unread], queuedTurns: 0 });
  h.runner.send(thread.id, 'Resume with these corrections');
  assert.ok(st.rt.turn?.recoveryInput);
  const peer = '[Sent by the agent in the thread "Coordinator" (12345678)]\n\nStatus report';
  h.runner.send(thread.id, peer);
  assert.equal(s.sent.at(-1)!.text, peer);
});

for (const mode of ['archive', 'snooze', 'waitFor'] as const) test(`an ordinary stop joining a background-opened turn can ${mode} ahead of older reminders`, () => {
  const { h, thread, s } = running();
  s.result();
  s.out({ kind: 'cliTurn' });
  h.runner.sendScheduled(thread.id, 'Old reminder', 's1', 'old');
  h.runner.send(thread.id, 'Stop and park this thread');
  const st = h.runner.mustGet(thread.id);
  const input = mode === 'archive' ? { archive: true } : mode === 'snooze' ? { snooze: '1d' } : { waitFor: [h.runner.create({ text: 'Unfinished helper', accountId: 'claude-3' }).thread.id] };
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', ...input } } });
  s.result('completed', undefined, undefined, { answered: [...st.rt.turn!.messages] });
  assert.equal(st.rt.turn, undefined);
  assert.ok(st.rec.archivedAt || st.rec.snoozedUntil);
  assert.equal(st.rec.queue.length, 1);
});

// 23 Nov 2026, df5c7153: a background landing finished, the CLI opened a turn
// to report it, and its end_turn asked to archive. The runner dropped that
// without a word, so the thread said "I'm archiving this thread" and stayed.
for (const mode of ['archive', 'snooze', 'waitFor'] as const) test(`a turn a finished background job opened can ${mode} its thread`, () => {
  const { h, thread, s } = running();
  s.result();
  s.out({ kind: 'cliTurn', note: 'Background command "Land the fix" completed (exit code 0)' });
  const st = h.runner.mustGet(thread.id);
  assert.ok(st.rt.turn?.auto);
  const input = mode === 'archive' ? { archive: true } : mode === 'snooze' ? { snooze: '1d' } : { waitFor: [h.runner.create({ text: 'Unfinished helper', accountId: 'claude-3' }).thread.id] };
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', ...input } } });
  s.out({ kind: 'result', result: { outcome: 'completed', durationMs: 5, own: true } });
  assert.equal(st.rt.turn, undefined);
  if (mode === 'archive') assert.ok(st.rec.archivedAt);
  else assert.ok(st.rec.snoozedUntil);
});

test("a background-opened turn does not archive past a message of Mike's an interrupt left unread", () => {
  const { h, thread, s } = running();
  s.result();
  const st = h.runner.mustGet(thread.id);
  st.rec.interruptedMessages = [st.rec.lastSeq];
  s.out({ kind: 'cliTurn', note: 'Background command "Land the fix" completed (exit code 0)' });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', archive: true } } });
  s.out({ kind: 'result', result: { outcome: 'completed', durationMs: 5, own: true } });
  assert.equal(st.rec.archivedAt, undefined);
  assert.equal(st.rec.snoozedUntil, undefined);
});

test('a background-opened turn with a newer message queued still does not archive', () => {
  const { h, thread, s } = running();
  s.result();
  s.out({ kind: 'cliTurn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.queue.push({ turnId: 'later', text: 'One more thing', images: [] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'park', name: 'mcp__threadbear__end_turn', kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', archive: true } } });
  s.out({ kind: 'result', result: { outcome: 'completed', durationMs: 5, own: true } });
  assert.equal(st.rec.archivedAt, undefined);
});

// ae88bd2c, 20 Nov: a */5 schedule's check kept printing the same line
// while the thread was busy in a long turn, and the thread deleted the
// schedule in that turn. Each tick's copy still arrived afterwards, one
// turn each.
const sameReport = () => {
  const out = checkOutcome({ ok: true, output: 'GitHub run 44525978424 finished: completed failure' });
  assert.ok('extra' in out);
  return `[Scheduled: "Land slice 1"]\n\nLand it${out.extra}`;
};

test('a deleted schedule\'s messages queued behind a busy turn never arrive', async () => {
  const { h, thread, s } = running();
  const sched = new Scheduler({ runner: h.runner, home: h.home, clock: h.clock, log: nullLogger });
  sched.start();
  try {
    const sc = await sched.create({ threadId: thread.id, text: 'Land it', cron: '*/5 * * * *' });
    const other = h.runner.sendScheduled(thread.id, 'Another schedule', 'other', 'slot-1');
    for (const run of ['t1', 't2', 't3']) h.runner.sendScheduled(thread.id, sameReport(), sc.id, run, h.clock.now(), true);
    await sched.delete(sc.id);
    assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map(q => q.turnId), [other.turnId]);
    assert.ok(h.events(thread.id).some(e => e.type === 'system.note' && /schedule was deleted/.test(e.text)));
    // A retry of a dropped slot (an old runner, a lost reply) is answered, not queued again.
    h.runner.sendScheduled(thread.id, sameReport(), sc.id, 't2', 0, true);
    assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
    s.result();
    await tick(8);
    assert.deepEqual(s.sent.slice(1).map(m => m.text), ['Another schedule']);
  } finally { sched.stop(); }
});

test('the same check report queued on every tick arrives once', () => {
  const { h, thread, s } = running();
  for (const run of ['t1', 't2', 't3']) h.runner.sendScheduled(thread.id, sameReport(), 's1', run, h.clock.now(), true);
  const changed = checkOutcome({ ok: true, output: 'Something new' });
  assert.ok('extra' in changed);
  h.runner.sendScheduled(thread.id, `Land it${changed.extra}`, 's1', 't4', h.clock.now(), true);
  const q = h.runner.mustGet(thread.id).rec.queue;
  assert.equal(q.length, 2);
  assert.match(q[0].text, /44525978424/);
  assert.match(q[1].text, /Something new/);
  s.result();
  assert.equal(s.sent.filter(m => /44525978424/.test(m.text)).length, 1);
});

test('a deleted schedule\'s message whose receipt cannot be written stays queued', () => {
  const { h, thread, s } = running();
  const a = h.runner.sendScheduled(thread.id, sameReport(), 's1', 't1', h.clock.now(), true);
  const b = h.runner.sendScheduled(thread.id, `${sameReport()}\nmore`, 's1', 't2', h.clock.now(), true);
  const emit = h.runner.emit.bind(h.runner);
  let notes = 0;
  h.runner.emit = ((st, body, turnId) => {
    if (body.type === 'system.note' && ++notes === 2) throw new Error('ENOSPC');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  assert.throws(() => h.runner.dropScheduled(thread.id, 's1'), /ENOSPC/);
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map(q => q.turnId), [b.turnId]);
  assert.notEqual(a.turnId, b.turnId);
  // Once the disk has room, it's dropped before the next turn would start,
  // with no scheduler to ask (a draining runner's has stopped).
  h.runner.emit = emit;
  const turns = s.sent.length;
  s.result();
  assert.equal(s.sent.length, turns);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 0);
});

test('a deleted schedule\'s reminder that comes in late (a handover, a lost reply, a failed receipt) never starts', () => {
  const { h, thread, s } = running();
  const gone = new Set<string>();
  h.runner.scheduleDeleted = (id) => gone.has(id);
  // Queued without a receipt: adopted from a draining runner, or one whose receipt failed.
  h.runner.sendScheduled(thread.id, sameReport(), 's1', 't1', h.clock.now(), true);
  h.runner.sendScheduled(thread.id, 'Another schedule', 'other', 't1');
  gone.add('s1');
  s.result();
  assert.deepEqual(s.sent.slice(1).map(m => m.text), ['Another schedule']);
  assert.ok(h.events(thread.id).some(e => e.type === 'system.note' && /schedule was deleted/.test(e.text)));
  s.result();
  // And on an idle thread, a send for it is answered without a turn.
  const turns = s.sent.length;
  h.runner.sendScheduled(thread.id, sameReport(), 's1', 't9', h.clock.now(), true);
  assert.equal(s.sent.length, turns);
});

// A CLI gone mid-turn by itself (an ACP stall stop, a crash) used to drop a
// message typed into the turn it never read; now it's saved as after Stop.
test('a CLI that exits mid-turn saves the messages it never read for the next message', async () => {
  const { h, thread, s } = running();
  h.runner.send(thread.id, 'Also check the logs');
  await tick(4);
  const typed = s.sent.at(-1)!;
  assert.equal(typed.text.includes('Also check the logs'), true);
  s.sink.exited(new Error('OpenCode stopped responding (20 minutes with no update), so the session was stopped. Send a message to continue.'), [typed.id!]);
  await tick(4);
  const st = h.runner.mustGet(thread.id);
  assert.equal(st.rec.interruptedMessages?.length, 1, 'the typed message is saved');
  const notes = h.events(thread.id).filter((e) => e.type === 'system.note' && e.savedMessage);
  assert.equal(notes.length, 1);
  assert.ok(h.events(thread.id).some((e) => e.type === 'error' && /stopped responding/.test(e.message)));
});

test('a CLI with read receipts that exits mid-turn saves only what it never started', async () => {
  const { h, thread, turnId, s } = running();
  s.out({ kind: 'messageState', id: turnId, state: 'started' });
  h.runner.send(thread.id, 'Second thought');
  await tick(4);
  s.sink.exited(new Error('Claude Code process exited with code 1'));
  await tick(4);
  const st = h.runner.mustGet(thread.id);
  assert.equal(st.rec.interruptedMessages?.length, 1, 'the unstarted one, not the first');
  const saved = h.events(thread.id).find((e) => e.seq === st.rec.interruptedMessages![0]);
  assert.equal(saved?.type === 'user.message' && saved.text, 'Second thought');
});

test('a CLI that exits mid-turn naming nothing unread, without receipts, saves nothing', async () => {
  const { h, thread, s } = running();
  s.sink.exited(new Error('Claude Code process exited with code 1'));
  await tick(4);
  assert.equal(h.runner.mustGet(thread.id).rec.interruptedMessages, undefined);
});

test('a stopped turn whose CLI exits naming a message it dropped saves it', async () => {
  const { h, thread, s } = running();
  s.text('m1', 'Working on it.');
  h.runner.send(thread.id, 'Also the tests');
  await tick(4);
  const typed = s.sent.at(-1)!;
  h.runner.interrupt(thread.id, { byMike: true });
  s.sink.exited(new Error("OpenCode didn't stop when asked (8 seconds with no answer), so the session was stopped."), [typed.id!]);
  await tick(4);
  const st = h.runner.mustGet(thread.id);
  assert.equal(st.rec.interruptedMessages?.length, 1);
  assert.ok(!h.events(thread.id).some((e) => e.type === 'error'), 'a Stop shows no error');
});

test('a queued message whose start fails retries by itself, notifies once, and does not queue duplicate resends', async () => {
  const { h, thread, s } = running();
  const first = h.runner.send(thread.id, 'Clean up the worktrees', [], { queue: true });
  const emit = h.runner.emit.bind(h.runner);
  let full = true;
  h.runner.emit = ((st, body, turnId) => {
    if (full && body.type === 'user.message') throw new Error('ENOSPC: no space left on device, write');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  s.result();
  await tick(8);
  const notices = () => h.notes.filter((n) => n.method === 'runner.notice') as Array<{ params: { message: string } }>;
  assert.equal(notices().length, 1);
  assert.match(notices()[0].params.message, /kept/);
  // Resending the same words while start keeps failing returns the queued turnId and adds no duplicate.
  assert.equal(h.runner.send(thread.id, 'Clean up the worktrees').turnId, first.turnId);
  assert.equal(h.runner.send(thread.id, 'Clean up the worktrees').turnId, first.turnId);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
  // A retry while still full does not spam another notice.
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
  assert.equal(notices().length, 1);
  // Once space returns, the next retry starts the message once.
  full = false;
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
  s.result();
  await tick(8);
  assert.equal(s.sent.filter((m) => m.text.includes('Clean up the worktrees')).length, 1);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 0);
});

test('an owner resend while start fails does not deduplicate against an outside message with the same text', async () => {
  const { h, thread, s } = running();
  h.runner.send(thread.id, 'Approve transfer', [], { queue: true, outside: 'email' });
  const emit = h.runner.emit.bind(h.runner);
  let full = true;
  h.runner.emit = ((st, body, turnId) => {
    if (full && body.type === 'user.message') throw new Error('ENOSPC: no space left on device, write');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  s.result();
  await tick(8);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
  // Owner sending the exact same text must queue as an owner message, not reuse the outside entry.
  const ownerSend = h.runner.send(thread.id, 'Approve transfer');
  const q = h.runner.mustGet(thread.id).rec.queue;
  assert.equal(q.length, 2);
  assert.equal(q[1].turnId, ownerSend.turnId);
  assert.equal(q[1].byOwner, true);
  assert.equal(q[0].outside, 'email');
  full = false;
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
});

test('a retry after partial append (user.message wrote, turn.started failed) does not duplicate user.message', async () => {
  const { h, thread, s } = running();
  const sent = h.runner.send(thread.id, 'Retry once', [], { queue: true });
  const emit = h.runner.emit.bind(h.runner);
  let failStarted = true;
  h.runner.emit = ((st, body, turnId) => {
    if (failStarted && body.type === 'turn.started' && turnId === sent.turnId) throw new Error('ENOSPC');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  s.result();
  await tick(8);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
  failStarted = false;
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
  s.result();
  await tick(8);
  const rows = h.events(thread.id).filter((e) => e.type === 'user.message' && e.turnId === sent.turnId);
  assert.equal(rows.length, 1, 'original user.message row is reused instead of duplicated');
});

test("a retry after turn.started wrote counts from it, as the transcript does", async () => {
  const { h, thread, s } = running();
  const sent = h.runner.send(thread.id, 'An email', [], { queue: true, outside: 'email' });
  const emit = h.runner.emit.bind(h.runner);
  let failNote = true;
  h.runner.emit = ((st, body, turnId) => {
    if (failNote && body.type === 'system.note' && 'outside' in body && body.outside) throw new Error('ENOSPC');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  s.result();
  await tick(8);
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
  failNote = false;
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
  const started = h.events(thread.id).filter((e) => e.type === 'turn.started' && e.turnId === sent.turnId);
  assert.equal(started.length, 1);
  assert.notEqual(started[0]!.ts, new Date(h.clock.now()).toISOString());
  assert.equal(h.runner.summary(h.runner.mustGet(thread.id)).turnStartedAt, started[0]!.ts);
});

test('sending A, B, A while start fails keeps all three instead of dropping the second A', async () => {
  const { h, thread, s } = running();
  h.runner.send(thread.id, 'A', [], { queue: true });
  const emit = h.runner.emit.bind(h.runner);
  let full = true;
  h.runner.emit = ((st, body, turnId) => {
    if (full && body.type === 'user.message') throw new Error('ENOSPC');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  s.result();
  await tick(8);
  h.runner.send(thread.id, 'B');
  h.runner.send(thread.id, 'A');
  assert.deepEqual(h.runner.mustGet(thread.id).rec.queue.map((q) => q.text), ['A', 'B', 'A']);
  full = false;
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
});

test('outside content whose hold note fails to write still detaches the live Full-access CLI before retry', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'Measure', accountId: 'claude-3', permissionMode: 'full' });
  const s = h.adapter.last;
  s.init();
  h.runner.send(thread.id, 'External email body', [], { queue: true, outside: 'email' });
  const emit = h.runner.emit.bind(h.runner);
  let failOutsideNote = true;
  h.runner.emit = ((st, body, turnId) => {
    if (failOutsideNote && body.type === 'system.note' && 'outside' in body && body.outside) throw new Error('ENOSPC');
    return emit(st, body, turnId);
  }) as typeof h.runner.emit;
  s.result();
  await tick(8);
  // First attempt failed on the outside note, but the Full-access CLI must already be marked to leave.
  assert.equal(h.runner.mustGet(thread.id).rec.outside?.source, 'email');
  assert.equal(h.runner.mustGet(thread.id).rec.queue.length, 1);
  const fullSession = s;
  failOutsideNote = false;
  h.clock.advance(SAVE_RETRY_MS);
  await tick(8);
  // Outside message must NOT be sent to the original Full-access session.
  assert.equal(fullSession.sent.some((m) => m.text.includes('External email body')), false);
});
