// end_turn's waitFor (runner/hibernation.ts, waitOn): a thread hibernates
// until the threads it names finish, then wakes with their replies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick } from '../helpers/fakes.ts';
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
  assert.ok(h.events(waiter).some((e) => e.type === 'system.note' && /^Woke up.*: ".+" finished\.$/.test(e.text) && !e.woke));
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

// Event watches (gone since 22 Dec 2026) kept what they looked for on the
// record. One still asleep on the day it went has only its latest time left.
test('a stored record that still has an eventWatch wakes at its snoozedUntil, as a plain snooze does', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'Quote for the shed roof', accountId: 'claude-3' });
  h.adapter.last.init();
  h.adapter.last.result();
  const until = new Date(h.clock.now() + 3_600_000).toISOString();
  h.runner.update({ threadId: thread.id, snoozedUntil: until });
  const old = h.runner.threads.get(thread.id)!.rec as unknown as Record<string, unknown>;
  old.eventWatch = { id: 'w1', phase: 'watching', title: 'Roofer call', until, since: new Date(h.clock.now()).toISOString(), sources: [{ kind: 'chat', label: 'Roofer', chatId: 'c1', status: 'ready' }] };
  h.runner.markDirty(h.runner.threads.get(thread.id)!);
  await h.runner.shutdown();

  const next = h.restart();
  next.runner.start();
  const asleep = next.runner.get(thread.id);
  assert.deepEqual(checkSummary(asleep), []);
  assert.equal(asleep.snoozedUntil, until);
  assert.equal('eventWatch' in asleep, false, 'the apps no longer hear of it');
  next.clock.advance(3_600_000);
  const back = next.runner.get(thread.id);
  assert.equal(back.snoozedUntil, undefined);
  assert.equal(back.needsYou, true);
  assert.match(next.events(thread.id).at(-1).text as string, /^Woke up after /);
});
