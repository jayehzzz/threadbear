import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask, closesItself, isBusy, land, leave, listPieces, press, readReply, settle, undo, type Talk } from './task-librarian.ts';

// The Mac's cases (desktop/core/src/task_librarian.rs), so both boxes keep one set of rules.
const asked = (text: string, talk: Talk = []): Talk => ask(talk, text)!.talk;
const offered = (): Talk => land(asked("isn't this a duplicate?"), { say: 'Yes.', offers: [{ label: 'Merge #31 into this', done: 'Merged.', changes: [1] }] });

test('a change is said and can be put back once', () => {
  let talk = asked('  move it to Friday ');
  assert.equal(talk[0]!.asked, 'move it to Friday');
  assert.equal(isBusy(talk), true);
  assert.equal(ask(talk, 'and this'), undefined, 'one at a time');
  talk = land(talk, { say: 'Moved.', undo: ['back'], offers: [] });
  const back = undo(talk)!;
  assert.deepEqual(back.changes, ['back']);
  assert.equal(undo(back.talk), undefined, 'already going');
  talk = settle(back.talk, { undo: [] });
  assert.deepEqual(talk, [{ asked: 'move it to Friday', said: 'Moved.\nPut back as it was.', step: { kind: 'said' } }]);
});

test('a button does its change, or can be pressed again', () => {
  const first = press(offered(), 0)!;
  assert.equal(press(offered(), 4), undefined);
  assert.deepEqual(first.changes, [1]);
  assert.equal(press(first.talk, 0), undefined, 'not twice');
  const refused = settle(first.talk, { problem: 'It changed meanwhile.' });
  assert.equal(refused[0]!.problem, 'It changed meanwhile.');
  const made = settle(press(refused, 0)!.talk, { undo: ['back'] });
  assert.deepEqual(made[0], { asked: "isn't this a duplicate?", said: 'Yes.\nMerged.', step: { kind: 'changed', undo: ['back'] } });
  const stuck = settle(undo(made)!.talk, { problem: 'No.' });
  assert.deepEqual([stuck[0]!.problem, stuck[0]!.step.kind], ['No.', 'changed']);
});

test('leaving it takes the buttons away; asking over them does too', () => {
  assert.deepEqual(leave(offered())[0], { asked: "isn't this a duplicate?", said: 'Yes.\nLeft as it was.', step: { kind: 'said' } });
  const next = ask(offered(), 'what about #4?')!;
  assert.equal(next.talk[0]!.step.kind, 'said');
  assert.deepEqual(next.turns, [{ asked: "isn't this a duplicate?", said: 'Yes.' }]);
});

test('only the last six answered turns go with a question, cut to what the runner takes', () => {
  let talk: Talk = [];
  for (let i = 0; i < 8; i += 1) talk = land(asked(`q${i}`, talk), { say: 'x'.repeat(3000), offers: [] });
  talk = land(asked('no room', talk), { reason: 'No room.', offers: [] });
  const { turns, asked: text } = ask(talk, 'y'.repeat(2000))!;
  assert.deepEqual(turns.map((t) => t.asked), ['q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
  assert.deepEqual([turns[0]!.said.length, text.length], [2000, 1000]);
});

test('no answer says so, and a late one is dropped', () => {
  const talk = land(asked('hm?'), { offers: [] });
  assert.equal(talk[0]!.problem, 'The librarian had no answer. Try again.');
  assert.equal(land(talk, { say: 'late', offers: [] }), talk);
  assert.equal(settle([], { undo: [] }).length, 0);
});

test('it closes after a quiet minute, and only when finished with', () => {
  const still = { typed: false, over: false, inFront: true, quietMs: 60_000 };
  const said = land(asked('a'), { say: 'b', offers: [] });
  assert.equal(closesItself(said, still), true);
  assert.equal(closesItself([], still), true);
  for (const not of [{ quietMs: 59_999 }, { typed: true }, { over: true }, { inFront: false }]) assert.equal(closesItself(said, { ...still, ...not }), false);
  assert.equal(closesItself(offered(), still), false, 'a button waits');
  assert.equal(closesItself(asked('a'), still), false, 'an answer is on its way');
});

test('a reply is read for what the box can use', () => {
  assert.deepEqual(readReply({ say: 'Hi', undo: [1], offers: [{ label: 'Go', changes: [2] }, { label: 'No changes' }, 3], extra: 1 }), { say: 'Hi', undo: [1], offers: [{ label: 'Go', done: '', changes: [2] }] });
  assert.deepEqual(readReply(null), { offers: [] });
  assert.deepEqual(readReply({ reason: 'No room.' }), { reason: 'No room.', offers: [] });
});

test('tasks an answer names are pieces of their own', () => {
  assert.deepEqual(listPieces('Same as [#5 Relay \\[old\\] keys](task:t_5), see [docs](https://x.y).'), [{ words: 'Same as ' }, { taskId: 't_5', title: '#5 Relay [old] keys' }, { words: ', see [docs](https://x.y).' }]);
  assert.deepEqual(listPieces('Nothing here'), [{ words: 'Nothing here' }]);
});
