// node --test web/src/project-tasks.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canAddTasks, canCarryOn, giveBackRow, mayCarryOnFrom, takeRow, canSaveFollowUps, cleanTitle, followUpDetails, followUpMessage, followUpNotes, followUpTitle, grouped, isPending, nextState, ownerLabel, statusOf, threadLive, withAdding, withTicks, type ProjectTask, type ThreadLive } from './project-tasks.ts';
import type { ThreadRow } from './sections.ts';

let n = 0;
const task = (over: Partial<ProjectTask> = {}): ProjectTask => {
  n += 1;
  return { id: `k${n}`, number: n, type: 'task', title: `Task ${n}`, state: 'todo', threadIds: [], order: n, rev: 1, ...over };
};
const quiet = () => undefined;
const shape = (tasks: ProjectTask[], live: (id: string) => ThreadLive | undefined = quiet) => grouped(tasks, live).map((g) => [g.status, g.rows.map((r) => `${r.task.id}@${r.depth}`)]);

test('groups go Needs you, In progress, Waiting, To do, then the closed ones', () => {
  const done = task({ state: 'done' });
  const todo = task();
  const question = task({ type: 'question' });
  const waiting = task({ state: 'waiting' });
  const doing = task({ state: 'doing' });
  const mine = task({ owner: { kind: 'you' } });
  const dropped = task({ state: 'dropped' });
  assert.deepEqual(shape([done, todo, question, waiting, doing, mine, dropped]), [
    ['needsYou', [`${question.id}@0`, `${mine.id}@0`]],
    ['doing', [`${doing.id}@0`]],
    ['waiting', [`${waiting.id}@0`]],
    ['todo', [`${todo.id}@0`]],
    ['done', [`${done.id}@0`]],
    ['dropped', [`${dropped.id}@0`]],
  ]);
});

test('subtasks nest under their task in order, whatever their own status', () => {
  const parent = task({ order: 5 });
  const second = task({ parentId: parent.id, order: 2, type: 'question' });
  const first = task({ parentId: parent.id, order: 1, state: 'done' });
  const grandchild = task({ parentId: first.id });
  const orphan = task({ parentId: 'gone', order: 0 });
  assert.deepEqual(shape([second, grandchild, parent, first, orphan]), [['todo', [`${orphan.id}@0`, `${parent.id}@0`, `${first.id}@1`, `${grandchild.id}@2`, `${second.id}@1`]]]);
  const rows = grouped([parent, second], quiet)[0].rows;
  assert.equal(rows[1].status, 'needsYou');
});

test('a loop in parents does not hang', () => {
  const a = task({ id: 'a', parentId: 'b' });
  const b = task({ id: 'b', parentId: 'a' });
  assert.deepEqual(shape([a, b]), []);
});

test("a task's threads raise its status", () => {
  const t = task({ threadIds: ['t1'] });
  assert.equal(statusOf(t, () => 'running'), 'doing');
  assert.equal(statusOf(t, () => 'needsYou'), 'needsYou');
  assert.equal(statusOf(t, () => 'idle'), 'todo');
  assert.equal(statusOf({ ...t, state: 'done' }, () => 'needsYou'), 'done');
});

test('a question or task on Mike is in progress while its thread runs, and needs him again once it stops', () => {
  for (const t of [task({ type: 'question', threadIds: ['t1'] }), task({ owner: { kind: 'you' }, threadIds: ['t1'] })]) {
    assert.equal(statusOf(t, () => 'running'), 'doing');
    assert.equal(statusOf(t, () => 'idle'), 'needsYou');
    assert.equal(statusOf({ ...t, threadIds: ['t1', 't2'] }, (id) => (id === 't1' ? 'running' : 'needsYou')), 'needsYou');
  }
});

test('a thread row says whether it runs or needs Mike', () => {
  const row = (over: Partial<ThreadRow>): ThreadRow => ({ threadId: 't', title: '', preview: '', cwd: '/', status: 'idle', needsYou: false, unread: false, lastActivityMs: 0, ...over });
  assert.equal(threadLive(row({ waitState: 'card' })), 'needsYou');
  assert.equal(threadLive(row({ waitState: 'needsYou' })), 'needsYou');
  assert.equal(threadLive(row({ waitState: 'working', status: 'running' })), 'running');
  assert.equal(threadLive(row({ waitState: 'done' })), 'idle');
  assert.equal(threadLive(row({ status: 'running' })), 'running');
});

test('owners read as the Mac labels them', () => {
  assert.equal(ownerLabel({ kind: 'you' }), 'You');
  assert.equal(ownerLabel({ kind: 'agent' }), 'Agent');
  assert.equal(ownerLabel({ kind: 'person', name: 'Sam' }), 'Sam');
  assert.equal(ownerLabel(undefined), undefined);
});

test('a tick shows at once and is spent once the task moves on', () => {
  const t = task({ rev: 3 });
  assert.equal(nextState(t), 'done');
  assert.equal(nextState({ ...t, state: 'dropped' }), 'todo');
  const ticks = new Map([[t.id, { rev: 3, state: 'done' as const }]]);
  assert.equal(withTicks([t], ticks)[0].state, 'done');
  // Landed, or changed elsewhere: the live row wins.
  assert.equal(withTicks([{ ...t, rev: 4, state: 'doing' }], ticks)[0].state, 'doing');
});

test('the New task field needs a backend with phone:createTask (API 126)', () => {
  assert.equal(canAddTasks(undefined), false);
  assert.equal(canAddTasks(125), false);
  assert.equal(canAddTasks(126), true);
  assert.equal(canAddTasks(130), true);
});

test('a title is cleaned as the server keeps it', () => {
  assert.equal(cleanTitle('  Ship   the\nthing. '), 'Ship the thing');
  assert.equal(cleanTitle('   '), '');
  assert.equal(cleanTitle('Why...'), 'Why..');
});

test('one being added shows at the end of the top level until the live list has it', () => {
  const a = task({ order: 3 });
  const sub = task({ parentId: a.id, order: 9 });
  const shown = withAdding([a, sub], [{ key: '1', title: 'New one' }]);
  assert.equal(shown.length, 3);
  const pending = shown[2];
  assert.ok(isPending(pending));
  assert.equal(pending.title, 'New one');
  assert.equal(pending.order, 4);
  assert.equal(pending.parentId, undefined);
  assert.deepEqual(shape(shown), [['todo', [`${a.id}@0`, `${sub.id}@1`, `${pending.id}@0`]]]);
  // Answered but not in the live list yet: still standing in.
  assert.equal(withAdding([a], [{ key: '1', title: 'New one', id: 'made' }]).length, 2);
  // In the live list: shown once, as the real one.
  const made = task({ id: 'made', title: 'New one' });
  assert.deepEqual(withAdding([a, made], [{ key: '1', title: 'New one', id: 'made' }]).map((t) => t.id), [a.id, 'made']);
  assert.ok(!isPending(made));
});

test('several being added keep the order they were typed in, even with no tasks yet', () => {
  const shown = withAdding([], [
    { key: '1', title: 'First' },
    { key: '2', title: 'Second' },
  ]);
  assert.deepEqual(shape(shown), [['todo', ['pending:1@0', 'pending:2@0']]]);
});

test('Tasks puts Backlog and Up next under their own headings and surfaces a waiting child even if its parent is done', () => {
  const parent = task({ state: 'done' });
  const child = task({ parentId: parent.id, state: 'waiting' });
  const next = task({ list: 'Up next' });
  const backlog = task({ list: 'Backlog' });
  const groups = grouped([parent, child, next, backlog], quiet, true);
  assert.deepEqual(groups.map((group) => group.status), ['waiting', 'upNext', 'backlog', 'done']);
  assert.equal(groups[0].rows[0].task.id, child.id);
  assert.equal(groups.at(-1)?.rows.length, 1);
  assert.deepEqual(grouped([next, backlog], quiet).map((group) => group.status), ['todo']);
});

test('Save as task fills the title from a follow-up: link words, cut at a word to fit 80', () => {
  assert.equal(followUpTitle('Rename the helper file'), 'Rename the helper file');
  assert.equal(followUpTitle('Review [PR #59](https://github.com/o/r/pull/59) with [the fix](thread:abc).'), 'Review PR #59 with the fix');
  const long = 'Install the latest Threadbear iPhone build on my phone, then check the Done card, the Tasks sheet and the new Save as task button';
  const title = followUpTitle(long);
  assert.ok(title.length <= 80, title);
  assert.ok(long.startsWith(title));
  assert.equal(title, 'Install the latest Threadbear iPhone build on my phone, then check the Done card');
  // The cut drops a comma it lands after.
  const comma = 'a'.repeat(70) + ' ninety, and then a great deal more that does not fit';
  assert.equal(followUpTitle(comma), 'a'.repeat(70) + ' ninety');
  assert.equal(followUpTitle('x'.repeat(100)), 'x'.repeat(80));
  assert.equal(followUpTitle('Ship it.'), 'Ship it');
});

test('each follow-up row gets its own why, missing ones empty and extras dropped', () => {
  assert.deepEqual(followUpNotes(3, ['Checks the fix on a phone', '', 'Last step']), ['Checks the fix on a phone', '', 'Last step']);
  assert.deepEqual(followUpNotes(3, undefined), ['', '', '']);
  assert.deepEqual(followUpNotes(3, ['Only the first']), ['Only the first', '', '']);
  assert.deepEqual(followUpNotes(2, ['a', 'b', 'c']), ['a', 'b']);
  assert.deepEqual(followUpNotes(2, [42, '  spaced  ']), ['', 'spaced']);
  assert.deepEqual(followUpNotes(0, ['a']), []);
});

test('Save as task details: the why when the title holds the row, the row then the why when it was cut', () => {
  // The title holds it all (a closing full stop aside): details are the why.
  assert.equal(followUpDetails('Review [PR #59](https://github.com/o/r/pull/59).', 'It fixes the [crash](thread:abc) you hit'), 'It fixes the crash you hit');
  // The title was cut: the whole row, a blank line, then the why.
  const long = 'Install the latest Threadbear iPhone build on my phone, then check the Done card, the Tasks sheet and the new Save as task button';
  assert.equal(followUpDetails(long, 'The fix only shows on a real phone'), `${long}\n\nThe fix only shows on a real phone`);
  // No why: the whole row, as before.
  assert.equal(followUpDetails('Rename the helper file', '  '), 'Rename the helper file');
  assert.equal(followUpDetails(long), long);
});

test('Save as task needs a backend with createTask details and threadId (API 147)', () => {
  assert.equal(canSaveFollowUps(undefined), false);
  assert.equal(canSaveFollowUps(146), false);
  assert.equal(canSaveFollowUps(147), true);
});

test('Start it in a new thread needs a backend with phone:carryOn (API 166)', () => {
  assert.equal(canCarryOn(undefined), false);
  assert.equal(canCarryOn(165), false);
  assert.equal(canCarryOn(166), true);
});

// The same message the Mac sends (desktop/core composer.rs follow_up_messages).
test('a Done card sends ticked rows, then the ones to explain as a question, then what was typed', () => {
  assert.equal(followUpMessage(['Fix the logo'], [], ''), 'Fix the logo');
  assert.equal(followUpMessage(['A', 'B'], ['C'], 'and hurry'), '- A\n- B\n\nWhat do you mean by "C"? Please explain.\n\nand hurry');
  assert.equal(followUpMessage([], ['C'], ''), 'What do you mean by "C"? Please explain.');
  assert.equal(followUpMessage([], ['A', 'B'], '  thanks  '), 'What do you mean by these? Please explain.\n- A\n- B\n\nthanks');
  assert.equal(followUpMessage(['A'], [], 'now'), 'A\n\nnow');
  assert.equal(followUpMessage([], [], 'just this'), 'just this');
});

test("Start it in a new thread is hidden for a box on a virtual runner, and until the runners load", () => {
  const runners = [{ runnerId: 'mac' }, { runnerId: 'box1', box: true }, { runnerId: 'old', box: false }];
  assert.equal(mayCarryOnFrom(runners, 'mac'), true);
  assert.equal(mayCarryOnFrom(runners, 'old'), true);
  assert.equal(mayCarryOnFrom(runners, 'box1'), false);
  // A runner not listed isn't known to be a box.
  assert.equal(mayCarryOnFrom(runners, 'gone'), true);
  assert.equal(mayCarryOnFrom(undefined, 'mac'), false);
  assert.equal(mayCarryOnFrom(runners, undefined), false);
});

test('a row being started comes off its card\'s ticks and asks at once, the others stay', () => {
  const ticked = { seq: 7, set: new Set([0, 2]) };
  const explained = { seq: 7, set: new Set([1]) };
  const r = takeRow(ticked, explained, 7, 2);
  assert.deepEqual([...r.ticked.set], [0]);
  assert.equal(r.explained, explained);
  assert.deepEqual(r.taken, { card: 7, index: 2, ticked: true, explained: false });
  assert.deepEqual([...ticked.set], [0, 2]);
  // Marks from another card aren't this card's: left alone, nothing taken.
  const old = takeRow({ seq: 5, set: new Set([2]) }, { seq: 5, set: new Set([2]) }, 7, 2);
  assert.deepEqual(old.taken, { card: 7, index: 2, ticked: false, explained: false });
  assert.deepEqual([...old.ticked.set], [2]);
});

test('a failed start gives back only what it took, only on its card and row', () => {
  const taken = { card: 7, index: 2, ticked: true, explained: false };
  assert.deepEqual([...giveBackRow({ seq: 7, set: new Set([0]) }, true, taken, 7, false).set], [0, 2]);
  // Not taken: nothing to give back.
  const marks = { seq: 7, set: new Set([0]) };
  assert.equal(giveBackRow(marks, false, taken, 7, false), marks);
  // The card has moved on: nothing changes.
  assert.equal(giveBackRow(marks, true, taken, 9, false), marks);
  // The marks were cleared by a send meanwhile: back on this card.
  assert.deepEqual(giveBackRow({ set: new Set() }, true, taken, 7, false), { seq: 7, set: new Set([2]) });
  // Pick one: not over a pick made since, but into an empty card.
  const picked = { seq: 7, set: new Set([1]) };
  assert.equal(giveBackRow(picked, true, taken, 7, true), picked);
  assert.deepEqual([...giveBackRow({ seq: 7, set: new Set() }, true, taken, 7, true).set], [2]);
});
