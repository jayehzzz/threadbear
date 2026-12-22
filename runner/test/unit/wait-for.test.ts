// end_turn's waitFor (runner/hibernation.ts, waitOn): a thread hibernates
// until the threads it names finish, then wakes with their replies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { checkSummary } from '../helpers/protocol-check.ts';
import { WAIT_FOR_DEFAULT_MS } from '../../src/runner/hibernation.ts';
import { ALREADY_ENDED } from '../../src/needs.ts';
import { AGENT_MESSAGE_PREFIX } from '../../src/protocol.ts';

const END_TURN = 'mcp__threadbear__end_turn';

function setup() {
  const h = makeHarness();
  const make = (text: string) => {
    const { thread } = h.runner.create({ text, accountId: 'claude-3' });
    const s = h.adapter.last;
    s.init();
    s.result();
    return thread.id;
  };
  const waiter = make('Write the plan once the I/O numbers are in');
  const target = make('Measure the Convex I/O saving');
  const other = make('Something else');
  // The thread's live session, or the newest one it started.
  const session = (id: string) => h.adapter.sessions.filter((s) => s.opts.threadId === id).at(-1)!;
  // A turn in a thread that ends with this end_turn, after a reply.
  const turn = (id: string, input: Record<string, unknown>, reply = 'Done.') => {
    h.runner.send(id, 'go on');
    const s = session(id);
    s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input } });
    s.text('m1', reply);
    s.result();
  };
  return { h, waiter, target, other, session, turn };
}

test('waitFor: hibernates until the thread finishes, then wakes and carries on with its reply', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target.slice(0, 8)] });
  let t = h.runner.get(waiter);
  assert.deepEqual(checkSummary(t), []);
  assert.equal(Date.parse(t.snoozedUntil!), h.clock.now() + WAIT_FOR_DEFAULT_MS);
  assert.deepEqual(t.waitingOn, [{ threadId: target, title: h.runner.get(target).title }]);
  assert.match(h.events(waiter).at(-1).text, /^Hibernating until ".+" finishes, or .+ at the latest\.$/);

  turn(target, { needs: 'nothing' }, 'Saved 4.1 MB on the restart.');
  t = h.runner.get(waiter);
  assert.equal(t.snoozedUntil, undefined);
  assert.equal(t.waitingOn, undefined);
  assert.ok(['starting', 'running'].includes(t.status), 'a new turn started in the waiting thread');
  const msg = h.events(waiter).filter((e) => e.type === 'user.message').at(-1);
  assert.equal(msg.origin, 'runner');
  const sent = msg.text as string;
  assert.match(sent, /Saved 4\.1 MB on the restart\./);
  assert.match(sent, /Carry on from here/);
  assert.ok(h.events(waiter).some((e) => e.type === 'system.note' && /^Woke up.*: ".+" finished\.$/.test(e.text)));
});

test('waitFor: a target that ends needing Alex, or hibernates itself, has not finished', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  turn(target, { needs: 'you', asks: [{ question: 'Restart the runner?' }] });
  assert.ok(h.runner.get(waiter).snoozedUntil);
  turn(target, { needs: 'nothing', snooze: 'restart' });
  assert.ok(h.runner.get(waiter).snoozedUntil);
  assert.deepEqual(h.runner.get(waiter).waitingOn?.map((w) => w.done), [undefined]);
});

test('waitFor: with two threads it wakes once both are done; archiving one counts', () => {
  const { h, waiter, target, other, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target, other], snooze: '2h' });
  assert.equal(Date.parse(h.runner.get(waiter).snoozedUntil!), h.clock.now() + 2 * 3_600_000);
  turn(target, { needs: 'nothing' }, 'First one done.');
  let t = h.runner.get(waiter);
  assert.ok(t.snoozedUntil);
  assert.deepEqual(t.waitingOn?.map((w) => w.done), [true, undefined]);
  assert.deepEqual(checkSummary(t), []);
  h.runner.update({ threadId: other, archived: true });
  t = h.runner.get(waiter);
  assert.equal(t.snoozedUntil, undefined);
});

test('waitFor: a message from the thread it waits on wakes it as any message does', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.send(waiter, 'Here is the report early');
  assert.equal(h.runner.get(waiter).waitingOn, undefined);
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
});

test('waitFor: only with needs "nothing", and an unknown id leaves it in the inbox with a note', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'you', asks: [{ question: 'Which?' }], waitFor: [target] });
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
  turn(waiter, { needs: 'nothing', waitFor: ['ffffffff'] });
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
  assert.ok(h.events(waiter).some((e) => e.type === 'system.note' && /^Not hibernated: none of the threads/.test(e.text)));
});

test('waitFor: a thread that finishes while the waiting turn is still ending counts', () => {
  const { h, waiter, target, session, turn } = setup();
  h.runner.send(waiter, 'go on');
  const s = session(waiter);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [target] } } });
  turn(target, { needs: 'nothing' }, 'Finished first.');
  s.text('m1', 'Waiting on it.');
  s.result();
  const t = h.runner.get(waiter);
  assert.equal(t.snoozedUntil, undefined, 'woken straight away');
  assert.match(h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text, /Finished first\./);
});

test('waitFor: a background job still running means not finished; the turn after it ends counts', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.send(target, 'measure it');
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Started the measurement.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'still waiting while the job runs');
  // The job ends and the CLI opens a turn by itself with the report.
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'cliTurn' });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m2', 'Saved 4.1 MB.');
  s.result();
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
  assert.match(h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text, /Saved 4\.1 MB\./);
});

test('waitFor: the reply handed over is the one it finished with, not a later message', () => {
  const { h, waiter, target, other, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target, other] });
  turn(target, { needs: 'nothing' }, 'The real report.');
  turn(target, { needs: 'you', asks: [{ question: 'Next?' }] }, 'Something later.');
  turn(other, { needs: 'nothing' }, 'Other done.');
  const text = h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text as string;
  assert.match(text, /The real report\./);
  assert.doesNotMatch(text, /Something later/);
});

test('end_turn: a refused repeat keeps the card the first one set', () => {
  const { h, waiter, session } = setup();
  h.runner.send(waiter, 'go on');
  const s = session(waiter);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Deploy it?' }] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread will wait in Needs you.', truncated: false, images: [] } });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [waiter] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: "Not ended: waitFor can't name this thread.", truncated: false, images: [] } });
  s.text('m1', 'Want me to deploy?');
  s.result();
  assert.equal(h.runner.get(waiter).needs, 'you');
});

test('waitFor: a finish with a message queued behind it is not done', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.send(target, 'first job');
  const s = session(target);
  h.runner.send(target, 'second job', [], { queue: true });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'First done.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'still waiting: the queued job started');
});

test('waitFor: an earlier finish does not count once the thread has new work', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(target, { needs: 'nothing' }, 'Unrelated earlier report.');
  // The waiting turn sets the target going, then waits on it.
  h.runner.send(waiter, 'go on');
  h.runner.send(target, 'measure it');
  const s = session(waiter);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [target] } } });
  s.text('m1', 'Waiting.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'the old finish is not the answer');
  const b = session(target);
  b.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e9', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  b.text('m9', 'The measurement.');
  b.result();
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
  assert.match(h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text, /The measurement\./);
});

test('waitFor: waiting on an idle thread that already finished wakes at once with its reply', () => {
  const { h, waiter, target, turn } = setup();
  turn(target, { needs: 'nothing' }, 'Already done.');
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
  assert.match(h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text, /Already done\./);
});

test("end_turn: a refused repeat keeps the card on Codex's form too", () => {
  const { h, waiter, session } = setup();
  h.runner.send(waiter, 'go on');
  const s = session(waiter);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Deploy it?' }] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted. Now write your final answer.', truncated: false, images: [] } });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [waiter] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: "Not ended: waitFor can't name this thread.", truncated: false, images: [] } });
  s.text('m1', 'Want me to deploy?');
  s.result();
  assert.equal(h.runner.get(waiter).needs, 'you');
});

test('waitFor: a pending follow-up after a job ended mid-turn means not finished', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.send(target, 'measure it');
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Started it.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'the turn reading the result is still to come');
});

// The CLI folds a job that ends mid-turn into that turn (its notification
// shows as a note), and then starts no turn of its own: the finish waited
// for one that never came, so threads waiting on it slept on, and the
// quiet-inbox and inbox-guess steps never ran (17 of 21 unguessed done
// cards, 19-22 Nov 2026).
test('waitFor: a job that ended mid-turn and was read in it: finished once the wake grace passes with no turn', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.send(target, 'measure it');
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'event', event: { type: 'system.note', text: 'measure', wake: true } });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Saved 4.1 MB.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'a turn reading the result may still come');
  h.clock.advance(20_000);
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined, 'none came, so it finished');
  assert.match(h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text, /Saved 4\.1 MB\./);
});

test('waitFor: a job that ended mid-turn, then the turn the CLI opens to read it, finishes there and only there', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.send(target, 'measure it');
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Started it.');
  s.result();
  h.clock.advance(5_000);
  s.out({ kind: 'cliTurn' });
  h.clock.advance(20_000);
  assert.ok(h.runner.get(waiter).snoozedUntil, 'the earlier card is not a finish once a turn has started');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Ship it?' }] } } });
  s.text('m2', 'Want me to ship it?');
  s.result();
  h.clock.advance(20_000);
  assert.ok(h.runner.get(waiter).snoozedUntil, 'it ended asking Alex something');
});

test('waitFor: a job that ended just before a turn gives the CLI the whole wake grace after that turn', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'tasks', tasks: [] });
  // Alex writes in the grace, and that turn ends 10 s after the job did.
  h.runner.send(target, 'how is it going?');
  h.clock.advance(10_000);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Still measuring.');
  s.result();
  h.clock.advance(10_000);
  assert.ok(h.runner.get(waiter).snoozedUntil, 'the first grace ending mid-wait is not the end of it');
  h.clock.advance(10_000);
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
});

test('waitFor: held while the runner is starting, then checked', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  h.runner.holdWaits = true;
  turn(target, { needs: 'nothing' }, 'Done while starting.');
  assert.ok(h.runner.get(waiter).snoozedUntil, 'held');
  h.runner.holdWaits = false;
  h.runner.reconcileWaits();
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
});

test('waitFor until: an ordinary finish is not enough; the librarian saying it has happened wakes it', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until: 'it reports the I/O saving' }] });
  let t = h.runner.get(waiter);
  assert.deepEqual(t.waitingOn, [{ threadId: target, title: h.runner.get(target).title, until: 'it reports the I/O saving' }]);
  assert.match(h.events(waiter).at(-1).text, /^Hibernating until ".+" does this: it reports the I\/O saving, or .+ at the latest\.$/);
  assert.deepEqual(h.runner.waitedOnFor(target).map((w) => w.threadId), [waiter]);
  turn(target, { needs: 'nothing' }, 'Restarted; waiting for the numbers.');
  assert.ok(h.runner.get(waiter).snoozedUntil, 'a finish alone does not count');
  turn(target, { needs: 'nothing' }, 'Saved 4.1 MB.');
  // An answer for another condition (one set since the look) doesn't count.
  assert.equal(h.runner.waitMet(waiter, target, 'it posted the saving', 'it reports 8 MB'), false);
  assert.equal(h.runner.waitMet(waiter, target, 'it posted the saving', 'it reports the I/O saving'), true);
  t = h.runner.get(waiter);
  assert.equal(t.snoozedUntil, undefined);
  const text = h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text as string;
  assert.match(text, /has done what you waited for \(it reports the I\/O saving\): it posted the saving/);
  assert.match(text, /Saved 4\.1 MB\./);
  assert.equal(h.runner.waitMet(waiter, target, 'again', 'it reports the I/O saving'), false, 'only once');
});

// 3 Dec 2026: a thread waited until another "commits its review-panel fixes",
// while that one was mid-turn on them, and was woken from its reply of 20
// minutes before, told it "has finished". Only what it says after the wait
// began can meet it, and one still in its turn isn't called finished.
test('waitFor until: a reply from before the wait, mid-turn, cannot meet it; one after can, and a thread still working is not called finished', () => {
  const { h, waiter, target, session, turn } = setup();
  const until = 'it commits its review-panel fixes';
  turn(target, { needs: 'nothing' }, 'All of that is committed on main (fc93f9c).');
  h.runner.send(target, 'Fix what the review panel found');
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until }] });
  assert.equal(h.runner.waitMet(waiter, target, 'Review-panel fixes committed as c9a63e2 on main', until), false, 'nothing said since the wait began');
  assert.ok(h.runner.get(waiter).snoozedUntil, 'still waiting');
  session(target).text('m2', 'Review-panel fixes committed as 1a2b3c4; the checkout is clean.');
  const seq = h.runner.waitedOnFor(target)[0]?.seq;
  assert.ok(seq !== undefined && seq > 0, 'where the wait began is kept');
  assert.equal(h.runner.waitMet(waiter, target, 'It committed them', until, { seq: seq - 1 }), false, 'a look shown another wait in the same words');
  assert.equal(h.runner.waitMet(waiter, target, 'It committed them as 1a2b3c4', until, { seq }), true);
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
  const text = h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text as string;
  assert.doesNotMatch(text, /finished/, 'its turn is still going');
  assert.match(text, /still working/);
  assert.match(text, /1a2b3c4; the checkout is clean\./);
  assert.doesNotMatch(text, /fc93f9c/, 'not the reply from before the wait');
  assert.ok(h.events(waiter).some((e) => e.type === 'system.note' && /^Woke up/.test(e.text) && !/finished/.test(e.text)));
});

// Codex's review of that fix: a refused repeat end_turn left its own later
// start under the arguments of the call before it, which stand, so a report
// that came between the two didn't count and the waiter slept on.
test('waitFor until: a refused repeat end_turn leaves the wait starting where the call that stands began it', () => {
  const { h, waiter, target, session } = setup();
  const until = 'it reports the I/O saving';
  h.runner.send(target, 'measure it');
  h.runner.send(waiter, 'go on');
  const s = session(waiter);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [{ thread: target, until }] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e1', ok: true, text: 'Noted: this thread will hibernate.', truncated: false, images: [] } });
  session(target).text('t1', 'Saved 4.1 MB.');
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [{ thread: target, until }] } } });
  s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'e2', ok: false, text: ALREADY_ENDED, truncated: false, images: [] } });
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'waiting');
  assert.equal(h.runner.waitMet(waiter, target, 'It posted the saving', until), true, 'the report after the call that stands counts');
});

// And one still on the runner a handover is draining when the call came in
// started its wait then too, read from its record, not when it came across.
test('waitFor until: a target on another runner of this Mac when the call came in counts from that call', () => {
  const { h, waiter, target, session } = setup();
  const until = 'it reports the I/O saving';
  h.runner.send(target, 'measure it');
  const there = h.runner.threads.get(target)!;
  h.runner.threads.delete(target);
  h.runner.send(waiter, 'go on');
  const s = session(waiter);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [{ thread: target, until }] } } });
  // It comes across and reports before the waiting turn ends.
  h.runner.threads.set(target, there);
  session(target).text('t1', 'Saved 4.1 MB.');
  s.text('m1', 'Waiting on it.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'waiting');
  assert.equal(h.runner.waitMet(waiter, target, 'It posted the saving', until), true);
});

// Gemini's review of that fix: another thread's message to the one waited on
// (send_message), after the wait began, let a look judge the wait before that
// thread had said a word. It asks for the work; it doesn't show it.
test('waitFor until: another thread asking for the work is not that thread saying it has', () => {
  const { h, waiter, target, session, turn } = setup();
  const until = 'it commits its review-panel fixes';
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until }] });
  h.runner.send(target, `${AGENT_MESSAGE_PREFIX}"Order flow" (${waiter.slice(0, 8)})]\n\nCommit your review-panel fixes to main.`);
  assert.ok(h.events(target).some((e) => e.type === 'user.message' && e.text.startsWith(AGENT_MESSAGE_PREFIX)), 'it has the message');
  assert.equal(h.runner.waitMet(waiter, target, 'It was told to commit its review-panel fixes', until), false, 'only asked');
  session(target).text('t1', 'Committed them as 1a2b3c4.');
  assert.equal(h.runner.waitMet(waiter, target, 'It committed them as 1a2b3c4', until), true);
});

// Codex's second and third reviews, and Gemini's third: Mike went back and
// edited his message in the thread waited on while a look at its report was
// out, cutting the report but not what it said before it; the edit's own
// message came after the wait began, so the look's verdict on what was cut
// still stood. And another thread's messages after a report don't hide it
// from the reply the waiter wakes with.
test('waitFor until: a verdict on messages since cut out by an edit does not count', async () => {
  const { h, waiter, target, session, turn } = setup();
  h.adapter.rewind = async (req) => {
    h.adapter.rewound.push(req);
    return { resumeAt: 'entry-1' };
  };
  const until = 'it reports the I/O saving';
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until }] });
  const seq = h.runner.waitedOnFor(target)[0]!.seq!;
  h.runner.send(target, 'look into it');
  session(target).text('t0', 'Looking at it now.');
  session(target).result();
  const { turnId } = h.runner.send(target, 'measure it');
  session(target).text('t1', 'Saved 4.1 MB.');
  session(target).result();
  const asked = h.events(target).find((e) => e.type === 'user.message' && e.turnId === turnId).seq as number;
  // What the look read under the wait: both turns.
  const read = h.events(target).filter((e) => e.seq > seq && (e.type === 'user.message' || e.type === 'assistant.text')).map((e) => e.seq as number);
  assert.equal(read.length, 4);
  await h.runner.editMessage(target, asked, 'measure it on the big table');
  assert.equal(h.runner.waitMet(waiter, target, 'It posted the saving', until, { seq, said: read }), false, 'what the look read is partly gone');
  assert.ok(h.runner.get(waiter).snoozedUntil, 'still waiting');
  session(target).text('t2', 'On the big table: saved 9.3 MB.');
  session(target).result();
  const again = h.events(target).find((e) => e.type === 'assistant.text' && e.text.startsWith('On the big table')).seq as number;
  for (const n of [1, 2]) {
    h.runner.send(target, `${AGENT_MESSAGE_PREFIX}"Other ${n}" (0000000${n})]\n\nPing ${n}`);
    session(target).result();
  }
  assert.equal(h.events(target).filter((e) => e.type === 'user.message' && e.text.startsWith(AGENT_MESSAGE_PREFIX)).length, 2);
  assert.equal(h.runner.waitMet(waiter, target, 'It posted the saving', until, { seq, said: [again] }), true);
  const text = h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text as string;
  assert.match(text, /On the big table: saved 9\.3 MB\./, 'its report, behind the messages since');
});

// Codex's fourth review: a verdict that came back while Mike's edit was still
// going back (the CLI closing, the rewind) woke the waiter on what the edit
// was cutting; and one refused for a cut was left with no look to come if
// the edit's turn never completed (Gemini's too). The edit asks for one.
test('waitFor until: no verdict counts while the thread waited on goes back to an earlier message, and the edit asks for a fresh look', async () => {
  const { h, waiter, target, session, turn } = setup();
  let rewound: (() => void) | undefined;
  h.adapter.rewind = (req) => {
    h.adapter.rewound.push(req);
    return new Promise((resolve) => {
      rewound = () => resolve({ resumeAt: 'entry-1' });
    });
  };
  const until = 'it reports the I/O saving';
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until }] });
  const seq = h.runner.waitedOnFor(target)[0]!.seq!;
  const { turnId } = h.runner.send(target, 'measure it');
  session(target).text('t1', 'Saved 4.1 MB.');
  session(target).result();
  const asked = h.events(target).find((e) => e.type === 'user.message' && e.turnId === turnId).seq as number;
  const read = h.events(target).filter((e) => e.seq > seq && (e.type === 'user.message' || e.type === 'assistant.text')).map((e) => e.seq as number);
  const looks: string[] = [];
  h.runner.onThreadActivity((a) => {
    if (a.kind === 'waited-on') looks.push(a.threadId);
  });
  const going = h.runner.editMessage(target, asked, 'measure it on the big table');
  for (let i = 0; i < 20 && !rewound; i++) await tick();
  assert.ok(rewound, 'the edit is going back');
  assert.equal(h.runner.waitMet(waiter, target, 'It posted the saving', until, { seq, said: read }), false, 'not while it goes back');
  assert.ok(h.runner.get(waiter).snoozedUntil, 'still waiting');
  rewound!();
  await going;
  assert.deepEqual(looks, [target], 'the edit asks for a fresh look');
});

// Gemini's fourth review: brought back out with every wait already done (the
// thread it waited on deleted while it was archived), it woke only at its time.
test('waitFor: a waiter brought back out of the archive with its waits done wakes', async () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until: 'it reports the I/O saving' }] });
  h.runner.update({ threadId: waiter, archived: true });
  h.runner.delete(target);
  assert.equal(h.runner.threads.get(waiter)!.rec.waitingOn?.[0]?.done?.how, 'deleted');
  h.runner.update({ threadId: waiter, archived: false });
  await Promise.resolve();
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined, 'woken');
  assert.match(h.events(waiter).filter((e) => e.type === 'user.message').at(-1).text as string, /was deleted/);
});

// Gemini's third review: a waiter archived and brought back out waits on,
// but the looks at the thread it waits on passed it over while archived.
test('waitFor until: a waiter brought back out of the archive asks for a look at the thread it waits on', async () => {
  const { h, waiter, target, turn } = setup();
  const until = 'it reports the I/O saving';
  turn(waiter, { needs: 'nothing', waitFor: [{ thread: target, until }] });
  h.runner.update({ threadId: waiter, archived: true });
  const looks: string[] = [];
  h.runner.onThreadActivity((a) => {
    if (a.kind === 'waited-on') looks.push(a.threadId);
  });
  turn(target, { needs: 'nothing' }, 'Saved 4.1 MB.');
  assert.deepEqual(looks, [], 'passed over while archived');
  h.runner.update({ threadId: waiter, archived: false });
  await Promise.resolve();
  assert.equal(h.runner.get(waiter).waitingOn?.[0]?.until, until, 'still waiting');
  assert.ok(h.runner.get(waiter).snoozedUntil);
  assert.deepEqual(looks, [target]);
  assert.equal(h.runner.waitMet(waiter, target, 'It posted the saving', until), true);
});

// Before place.ts, update cleared a thread's waits (and its "Woke up") before
// it read the time, and then refused it: the thread slept on to its latest
// time with nothing it was waiting for (20 Nov 2026).
test('waitFor: a snooze time that is no time is refused before the wait is touched', () => {
  const { h, waiter, target, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  const before = h.runner.get(waiter);
  assert.throws(() => h.runner.update({ threadId: waiter, snoozedUntil: 'next tuesday-ish' }), /ISO time/);
  const after = h.runner.get(waiter);
  assert.deepEqual(after.waitingOn, before.waitingOn);
  assert.equal(after.snoozedUntil, before.snoozedUntil);
});

test('a job that ended mid-turn, then the runner stopping in the wake grace: finished, for the next runner', async () => {
  const { h, target, session } = setup();
  h.runner.send(target, 'measure it');
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'tasks', tasks: [] });
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Saved 4.1 MB.');
  s.result();
  assert.equal(h.runner.threads.get(target)!.rec.finished, undefined);
  await h.runner.shutdown();
  assert.match(h.runner.threads.get(target)!.rec.finished?.reply ?? '', /Saved 4\.1 MB\./);
});

test('waitFor: a job that ended just before a turn longer than the wake grace still gives the CLI the grace after it', () => {
  const { h, waiter, target, session, turn } = setup();
  turn(waiter, { needs: 'nothing', waitFor: [target] });
  const s = session(target);
  s.out({ kind: 'tasks', tasks: [{ id: 'b1', type: 'local_bash', kind: 'shell', description: 'measure' }] });
  s.out({ kind: 'tasks', tasks: [] });
  h.runner.send(target, 'how is it going?');
  h.clock.advance(20_000);
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Still measuring.');
  s.result();
  assert.ok(h.runner.get(waiter).snoozedUntil, 'the CLI may still read the result after this turn');
  h.clock.advance(20_000);
  assert.equal(h.runner.get(waiter).snoozedUntil, undefined);
});

function createWatchTest() {
  const home = tmpDir();
  fs.writeFileSync(path.join(home, 'runner.json'), JSON.stringify({ experiments: { eventWatches: true }, mailWatch: { command: 'unused' } }));
  const h = makeHarness(home);
  const create = () => {
    const { thread } = h.runner.create({ text: 'Watch test', accountId: 'claude-3' });
    h.adapter.last.init();
    return thread.id;
  };
  const target = create();
  h.adapter.last.result();
  const id = create();
  const session = h.adapter.last;
  const request = { title: 'Alex or tests', person: 'Alex', until: '1h', sources: [
    { kind: 'email', label: 'Review', from: 'alex@example.org', mailThreadId: 'abc' },
    { kind: 'thread', threadId: target, condition: 'reports tests passed' },
  ] };
  function finish() {
    session.out({ kind: 'event', event: { type: 'tool.call', itemId: 'end', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
    session.text('m', 'Watching.');
    session.result();
  }
  function arm() {
    h.runner.stageEventWatch(id, request);
    finish();
    const watch = h.runner.get(id).eventWatch!;
    assert.equal(watch.sources.length, 2);
    return watch;
  }
  return { h, id, target, request, arm, finish };
}

test('event watch: exact sender and conversation win once, invalidating sibling and stale edits', () => {
  const { h, id, target, arm } = createWatchTest();
  const watch = arm();
  assert.equal(h.runner.waitedOnFor(target).length, 1);
  const mail = { id: 'm', from: 'Alex <alex@example.org>', threadId: 'abc' };
  assert.equal(h.runner.matchWatchEmail({ ...mail, from: 'alex@example.org.bad' }, 'no').length, 0);
  assert.equal(h.runner.matchWatchEmail({ ...mail, threadId: 'other' }, 'no').length, 0);
  assert.equal(h.runner.matchWatchEmail(mail, 'Yes').length, 1);
  assert.equal(h.runner.matchWatchEmail(mail, 'Yes').length, 0);
  assert.equal(h.runner.get(id).eventWatch, undefined);
  assert.equal(h.runner.waitedOnFor(target).length, 0);
  assert.throws(() => h.runner.editWatch(id, watch.id, 'stop'));
});

test('event watch: a MessageBear chat source wakes on a message in that chat only, and names the app', () => {
  const { h, id, finish } = createWatchTest();
  h.runner.stageEventWatch(id, { title: 'Chris on Messenger', person: 'Chris', until: '1d', sources: [
    { kind: 'chat', label: 'Messenger', chatId: 'messenger:42' },
  ] });
  finish();
  const watch = h.runner.get(id).eventWatch!;
  assert.deepEqual(watch.sources[0], { kind: 'chat', label: 'Messenger', directMessage: true });
  const chat = { id: 'c', from: 'Chris (Messenger)', threadId: 'messenger:42', source: 'Messenger' };
  assert.equal(h.runner.matchWatchEmail({ ...chat, threadId: 'messenger:43' }, 'no').length, 0);
  assert.equal(h.runner.matchWatchEmail({ ...chat, source: undefined }, 'no').length, 0, 'an email with the same thread id');
  const { from: _from, ...noSender } = chat;
  assert.equal(h.runner.matchWatchEmail(noSender, 'Yes').length, 1, 'a chat item needs no sender');
  assert.equal(h.runner.get(id).eventWatch, undefined);
  const note = h.events(id).map((e) => String((e as { text?: string }).text ?? '')).find((t) => /^Woke up/.test(t));
  assert.match(note ?? '', /a Messenger message matched the watch/);
});

test('event watch: a chat source needs the sender\'s name', () => {
  const { h, id } = createWatchTest();
  assert.throws(() => h.runner.stageEventWatch(id, { title: 'Chris', until: '1d', sources: [{ kind: 'chat', label: 'Messenger', chatId: 'messenger:42' }] }), /name of the sender/);
});

test('event watch: source edits are revisioned, undoable and cancelled by a new message', () => {
  const { h, id, arm } = createWatchTest();
  const watch = arm();
  const only = h.runner.editWatch(id, watch.id, 'only', [0]).eventWatch!;
  assert.equal(only.sources.length, 1);
  assert.throws(() => h.runner.editWatch(id, watch.id, 'stop'));
  const restored = h.runner.editWatch(id, only.id, 'undo').eventWatch!;
  assert.equal(restored.sources.length, 2);
  const stopped = h.runner.editWatch(id, restored.id, 'stop').eventWatch!;
  assert.ok(stopped.stopped);
  assert.equal(h.runner.get(id).snoozedUntil, undefined);
  h.runner.editWatch(id, stopped.id, 'undo');
  h.runner.send(id, 'moving on');
  assert.equal(h.runner.get(id).eventWatch, undefined);
});

test('event watch: other thread must have new evidence and can win before mail', () => {
  const { h, id, target, arm } = createWatchTest();
  arm();
  const condition = 'reports tests passed';
  assert.equal(h.runner.waitMet(id, target, 'old', condition), false);
  h.runner.send(target, 'test');
  h.adapter.last.text('m', 'They passed.');
  h.adapter.last.result();
  assert.equal(h.runner.waitMet(id, target, 'yes', condition), true);
  assert.equal(h.runner.get(id).eventWatch, undefined);
  assert.equal(h.runner.get(id).snoozedUntil, undefined);
});

test('event watch: survives restart and the deadline rules out every source', () => {
  const { h, id, target, arm } = createWatchTest();
  const watch = arm();
  h.runner.flush();
  const reboot = h.restart();
  assert.equal(reboot.runner.get(id).eventWatch?.id, watch.id);
  assert.equal(reboot.runner.waitedOnFor(target).length, 1);
  reboot.clock.advance(3_600_001);
  assert.equal(reboot.runner.get(id).snoozedUntil, undefined);
  assert.equal(reboot.runner.get(id).eventWatch, undefined);
  assert.equal(reboot.runner.waitedOnFor(target).length, 0);
  assert.deepEqual(reboot.runner.matchWatchEmail({ id: 'late', from: 'alex@example.org', threadId: 'abc' }, 'late'), []);
});

test('event watch: a removed source cannot wake the thread, including after restart', () => {
  const { h, id, arm } = createWatchTest();
  const watch = arm();
  h.runner.editWatch(id, watch.id, 'remove', [0]);
  h.runner.flush();
  const reboot = h.restart();
  assert.equal(reboot.runner.get(id).eventWatch?.person, undefined);
  assert.deepEqual(reboot.runner.matchWatchEmail({ id: 'early', from: 'alex@example.org', threadId: 'abc' }, 'reply'), []);
  assert.ok(reboot.runner.get(id).snoozedUntil);
});

test('event watch: rejected targets and interrupted turns never arm a watch', () => {
  const { h, id, request } = createWatchTest();
  assert.throws(() => h.runner.stageEventWatch(id, { ...request, sources: [{ kind: 'thread', threadId: id, condition: 'check this' }] }));
  h.runner.stageEventWatch(id, request);
  h.runner.interrupt(id);
  assert.equal(h.runner.get(id).eventWatch, undefined);
  assert.equal(h.runner.get(id).snoozedUntil, undefined);
});

test('event watch: mail arriving between registration and end_turn is delivered only after sleep', () => {
  const { h, id, request, finish } = createWatchTest();
  h.runner.stageEventWatch(id, request);
  const mail = { id: 'early', from: 'alex@example.org', threadId: 'abc' };
  h.runner.matchWatchEmail(mail, 'Early answer');
  assert.equal(h.runner.get(id).eventWatch, undefined);
  finish();
  assert.equal(h.runner.get(id).eventWatch, undefined);
  assert.equal(h.runner.get(id).snoozedUntil, undefined);
  assert.ok(h.events(id).some(e => e.type === 'user.message' && String(e.text).includes('Early answer')));
});

test('event watch: a late result from a removed source cannot wake a newer revision', async () => {
  const { h, id, request, finish } = createWatchTest();
  let report!: (value: { matched: boolean; status: string }) => void;
  h.runner.readWatchSource = async () => new Promise(resolve => { report = resolve; });
  h.runner.stageEventWatch(id, { ...request, sources: [
    { kind: 'github', label: 'Check', url: 'https://github.com/example/demo/actions/runs/42' }, ...request.sources,
  ] });
  finish();
  h.clock.advance(1);
  assert.equal(typeof report, 'function');
  const watch = h.runner.get(id).eventWatch!;
  const next = h.runner.editWatch(id, watch.id, 'remove', [0]).eventWatch!;
  report({ matched: true, status: 'passed' });
  await tick();
  assert.equal(h.runner.get(id).eventWatch?.id, next.id);
  assert.ok(h.runner.get(id).snoozedUntil);
});

test('event watch: Slack retries when the reader is busy and only wakes once', async () => {
  const { h, id, request, finish } = createWatchTest();
  let calls = 0;
  h.runner.readWatchSource = async () => ++calls === 1
    ? { matched: false, status: 'Slack reader busy' }
    : { matched: true, status: 'Reply received' };
  h.runner.stageEventWatch(id, { ...request, sources: [
    { kind: 'slack', label: 'Review', slackUserId: 'U123', url: 'https://example.slack.com/archives/C123/p1700000000123456' }, ...request.sources,
  ] });
  finish();
  h.clock.advance(1);
  await tick();
  assert.equal(h.runner.get(id).eventWatch?.sources[0].status, 'Slack reader busy');
  h.clock.advance(30_000);
  await tick();
  assert.equal(h.runner.get(id).eventWatch, undefined);
  assert.equal(h.runner.get(id).outside?.source, 'Slack');
  h.clock.advance(300_001);
  assert.equal(calls, 2);
});

test('event watch: a new Slack DM wakes the thread once without a parent message', async () => {
  const { h, id, request, finish } = createWatchTest();
  let checks = 0;
  h.runner.readWatchSource = async () => {
    checks++;
    return { matched: true, status: 'Message received' };
  };
  h.runner.stageEventWatch(id, { ...request, sources: [
    { kind: 'slack', label: 'Personal notes', slackUserId: 'U123', url: 'https://example.slack.com/archives/D123' },
  ] });
  finish();
  assert.equal(h.runner.get(id).eventWatch?.sources[0].directMessage, true);
  h.clock.advance(1);
  await tick();
  assert.equal(h.runner.get(id).eventWatch, undefined);
  assert.equal(h.runner.get(id).outside?.source, 'Slack');
  h.clock.advance(300_001);
  assert.equal(checks, 1);
});
