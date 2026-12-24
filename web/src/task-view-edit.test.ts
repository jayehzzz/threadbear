import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectTask } from './project-tasks.ts';
import {
  addChoice,
  addCondition,
  addGroup,
  canSetJoin,
  describeClause,
  describeValues,
  getChipField,
  listTicked,
  PICKABLE,
  getJoin,
  explainRefusal,
  getOpLabel,
  keepValues,
  listOpParts,
  listOps,
  NEEDS_UPDATE,
  makeClause,
  readOp,
  setJoin,
  setOp,
  adoptList,
  applyChange,
  applyUndo,
  CLAUSES_MAX,
  deleteView,
  describeView,
  duplicateView,
  getCurrent,
  GROUP_MAX,
  hasRoomForChoice,
  isSameList,
  judgeReply,
  listChipEntries,
  listFieldValues,
  makeEmptyView,
  makeUniqueName,
  makeViewFromDraft,
  makeViewId,
  readParseReply,
  removeCondition,
  renameView,
  setOrder,
  setBadge,
  clearBadge,
  findBadgeHolder,
  getBadge,
  takeChange,
  toggleValue,
  updateView,
  VALUES_MAX,
  type MenuOp,
  type ViewsEdit,
} from './task-view-edit.ts';

const due = { field: 'due', op: 'is', values: ['overdue', 'today'] };
const urgent = { field: 'priority', op: 'is', values: ['urgent'] };
const weekend = { field: 'tag', op: 'is', values: ['weekend'], note: 'kept' };
const unknownClause = { field: 'estimate', op: 'is', values: ['small'] };

// A view with a group, a plain clause, one this version can't read, and keys it doesn't know.
const view = () => ({
  id: 'v_duenow',
  name: 'Due now',
  layout: 'board',
  color: 'red',
  sort: 'random',
  filter: { all: [{ any: [due, urgent], tint: 'x' }, weekend, unknownClause], mode: 'strict' },
});

test('the chips: a group as its clauses, a plain clause, nothing for what it cannot read', () => {
  const entries = listChipEntries(view());
  assert.deepEqual(
    entries.map((e) => e.chips.map((c) => [c.at, c.clause.field])),
    [
      [
        [{ entry: 0, choice: 0 }, 'due'],
        [{ entry: 0, choice: 1 }, 'priority'],
      ],
      [[{ entry: 1 }, 'tag']],
    ],
  );
  assert.deepEqual(entries.map((e) => e.join), ['any', undefined]);
  assert.equal(describeView(view()), 'Due date is Overdue, Today or Priority is Urgent and Tag contains weekend');
  const or = { id: 'v_or', name: 'O', filter: { any: [weekend, { all: [urgent, { field: 'list', op: 'isNot', values: ['none'] }] }] } };
  assert.equal(describeView(or), 'Tag contains weekend or Priority is Urgent and List is not empty');
  assert.deepEqual(listChipEntries(or).map((e) => [e.entry, e.join, e.chips.map((c) => c.at)]), [[0, undefined, [{ entry: 0 }]], [1, 'all', [{ entry: 1, choice: 0 }, { entry: 1, choice: 1 }]]]);
  assert.equal(describeView({ id: 'v_x', name: 'X', filter: { all: [] } }), 'All tasks');
  assert.equal(describeView({ id: 'v_x', name: 'X', filter: { all: [{ field: 'project', op: 'isNot', values: ['p1', 'none'] }, { field: 'title', op: 'is', values: ['blog'] }] } }, new Map([['p1', 'Uploader']])), 'Project does not contain Uploader, No project and Title contains “blog”');
});

test('a chip changes only what it says, and unknown keys and clauses stay as they were', () => {
  const flipped = setOp(view(), { entry: 1 }, 'isNot');
  assert.deepEqual(flipped.filter, { all: [{ any: [due, urgent], tint: 'x' }, { ...weekend, op: 'isNot' }, unknownClause], mode: 'strict' });
  assert.equal(flipped.layout, 'board');
  assert.equal(flipped.sort, 'random', 'a sort it does not know is kept');
  assert.deepEqual(setOp(flipped, { entry: 1 }, 'is'), view());
  assert.deepEqual(setOp(view(), { entry: 2 }, 'isNot'), view(), 'an unknown clause has no chip to change');

  const ticked = toggleValue(view(), { entry: 0, choice: 0 }, 'tomorrow');
  assert.deepEqual((ticked.filter as { all: unknown[] }).all[0], { any: [{ ...due, values: ['overdue', 'today', 'tomorrow'] }, urgent], tint: 'x' });
  const unticked = toggleValue(view(), { entry: 0, choice: 0 }, 'today');
  assert.deepEqual((unticked.filter as { all: unknown[] }).all[0], { any: [{ ...due, values: ['overdue'] }, urgent], tint: 'x' });
});

// docs/protocol/task-workspace.md, "Saved views (desktop)": the ops each field offers.
test('each field offers its ops, named as Notion does', () => {
  assert.deepEqual(listOps('status'), ['is', 'isNot']);
  assert.deepEqual(listOps('addedBy'), ['is', 'isNot']);
  assert.deepEqual(listOps('priority'), ['is', 'isNot', 'empty', 'notEmpty']);
  assert.deepEqual(listOps('due'), ['is', 'isNot', 'on', 'before', 'after', 'onOrBefore', 'onOrAfter', 'between', 'empty', 'notEmpty']);
  assert.deepEqual(listOpParts('due').map((p) => p.length), [2, 6, 2], 'in three parts');
  assert.deepEqual(listOpParts('added'), [['is', 'isNot']], 'only due takes days');
  assert.deepEqual(listOps('due').slice(2, 8).map((op) => getOpLabel('due', op)), ['Is on', 'Is before', 'Is after', 'Is on or before', 'Is on or after', 'Is between']);
  assert.deepEqual(listOps('tag'), ['is', 'isNot', 'empty', 'notEmpty']);
  assert.deepEqual(listOps('threads'), ['empty', 'notEmpty']);
  assert.deepEqual(listOps('title'), ['is', 'isNot']);
  assert.deepEqual(['is', 'isNot', 'empty', 'notEmpty'].map((op) => getOpLabel('tag', op as 'is')), ['Contains', 'Does not contain', 'Is empty', 'Is not empty']);
  assert.deepEqual(['is', 'isNot'].map((op) => getOpLabel('priority', op as 'is')), ['Is', 'Is not']);
  assert.equal(getOpLabel('title', 'isNot'), 'Does not contain');
});

test('a clause reads as an empty op only when its values say so', () => {
  const c = (field: string, op: string, values: string[]) => ({ field, op, values }) as Parameters<typeof readOp>[0];
  assert.equal(readOp(c('priority', 'is', ['none'])), 'empty');
  assert.equal(readOp(c('priority', 'is', ['NONE'])), 'empty', 'without case');
  assert.equal(readOp(c('priority', 'isNot', ['none'])), 'notEmpty');
  assert.equal(readOp(c('priority', 'is', ['high', 'none'])), 'is', 'a mixed clause shows its values');
  assert.equal(readOp(c('priority', 'is', ['any'])), 'is', 'any is only due and threads');
  assert.equal(readOp(c('due', 'is', ['any'])), 'notEmpty');
  assert.equal(readOp(c('due', 'isNot', ['none'])), 'notEmpty');
  assert.equal(readOp(c('threads', 'is', ['any'])), 'notEmpty');
  assert.equal(readOp(c('threads', 'isNot', ['any'])), 'empty');
  assert.equal(readOp(c('threads', 'is', ['none'])), 'empty');
  assert.equal(readOp(c('status', 'is', ['none'])), 'is', 'status is never empty');
  assert.equal(readOp(c('title', 'is', ['none'])), 'is', 'title text');
  assert.equal(describeClause(c('tag', 'is', ['none'])), 'Tag is empty');
  assert.equal(describeClause(c('due', 'is', ['any'])), 'Due date is not empty');
  assert.equal(describeClause(c('tag', 'isNot', ['weekend'])), 'Tag does not contain weekend');
  assert.equal(describeClause(c('priority', 'is', ['high', 'none'])), 'Priority is High, None');
});

test('picking an op: is and is not keep the values, the empty ops set them, and back needs a value', () => {
  const v = { id: 'v_o', name: 'O', filter: { all: [{ field: 'priority', op: 'is', values: ['high'], note: 'kept' }, { field: 'due', op: 'is', values: ['today'] }, { field: 'threads', op: 'is', values: ['any'] }] } };
  const entry = (x: Record<string, unknown>, n: number) => (x.filter as { all: unknown[] }).all[n];
  assert.deepEqual(entry(setOp(v, { entry: 0 }, 'empty'), 0), { field: 'priority', op: 'is', values: ['none'], note: 'kept' });
  assert.deepEqual(entry(setOp(v, { entry: 0 }, 'notEmpty'), 0), { field: 'priority', op: 'isNot', values: ['none'], note: 'kept' });
  assert.deepEqual(entry(setOp(v, { entry: 1 }, 'notEmpty'), 1), { field: 'due', op: 'is', values: ['any'] }, 'due writes is any');
  assert.deepEqual(entry(setOp(v, { entry: 2 }, 'empty'), 2), { field: 'threads', op: 'is', values: ['none'] });
  const emptied = setOp(v, { entry: 0 }, 'empty');
  assert.equal(setOp(emptied, { entry: 0 }, 'isNot'), emptied, 'the empty op stays until a value is ticked');
  assert.deepEqual(entry(setOp(emptied, { entry: 0 }, 'isNot', ['low']), 0), { field: 'priority', op: 'isNot', values: ['low'], note: 'kept' });
  assert.equal(setOp(v, { entry: 0 }, 'is'), v, 'the same op changes nothing');
  assert.equal(setOp(v, { entry: 2 }, 'is', ['x']), v, 'threads has only empty ops');
  assert.equal(setOp(v, { entry: 0 }, 'empty').filter === v.filter, false);
});

test('a new clause: its op, and its one value unless the op is empty', () => {
  assert.deepEqual(makeClause('tag', 'is', ['weekday']), { field: 'tag', op: 'is', values: ['weekday'] });
  assert.deepEqual(makeClause('tag', 'isNot', ['x'.repeat(300)])?.values[0].length, 200);
  assert.deepEqual(makeClause('due', 'notEmpty'), { field: 'due', op: 'is', values: ['any'] });
  assert.deepEqual(makeClause('owner', 'notEmpty'), { field: 'owner', op: 'isNot', values: ['none'] });
  assert.deepEqual(makeClause('project', 'empty'), { field: 'project', op: 'is', values: ['none'] });
  assert.equal(makeClause('status', 'is'), undefined, 'is needs a value');
  assert.equal(makeClause('status', 'empty'), undefined, 'status has no empty ops');
});

// docs/protocol/task-workspace.md, "Saved views (desktop)": Needs you isn't a status, though it's written as one.
test('a status clause of just needsYou is a chip of its own, Yes or No', () => {
  const c = (op: string, ...values: string[]) => ({ field: 'status', op, values }) as Parameters<typeof getChipField>[0];
  assert.deepEqual(PICKABLE.slice(0, 2), ['status', 'needsYou']);
  assert.equal(getChipField(c('is', 'needsYou')), 'needsYou');
  assert.equal(getChipField(c('is', 'needsYou', 'done')), 'status', 'mixed with a status it stays a Status chip');
  assert.deepEqual(listOps('needsYou').map((op) => getOpLabel('needsYou', op)), ['Yes', 'No']);
  assert.deepEqual(makeClause('needsYou', 'is'), c('is', 'needsYou'));
  assert.deepEqual(makeClause('needsYou', 'isNot'), c('isNot', 'needsYou'));
  assert.equal(describeClause(c('isNot', 'needsYou')), 'Needs you: No');
  const v = { id: 'v_n', name: 'N', filter: { all: [c('is', 'needsYou')] } };
  assert.deepEqual(setOp(v, { entry: 0 }, 'isNot').filter, { all: [c('isNot', 'needsYou')] });
  const mixed = { id: 'v_m', name: 'M', filter: { all: [c('is', 'needsYou', 'doing')] } };
  assert.deepEqual(toggleValue(mixed, { entry: 0 }, 'needsYou').filter, { all: [c('is', 'doing')] });
  assert.deepEqual(toggleValue(mixed, { entry: 0 }, 'doing').filter, { all: [c('is', 'needsYou')] });
});

test('a status group ticks and unticks as one, all of To do written todo, and a chip names it once', () => {
  const v = (...values: string[]) => ({ id: 'v_s', name: 'S', filter: { all: [{ field: 'status', op: 'is', values }] } });
  const values = (x: Record<string, unknown>) => (x.filter as { all: { values: string[] }[] }).all.map((c) => c.values)[0];
  const todo = ['upNext', 'plainTodo', 'backlog'];
  assert.deepEqual(listTicked('status', ['todo', 'done']), [...todo, 'done']);
  assert.deepEqual(values(toggleValue(v('todo', 'done'), { entry: 0 }, 'backlog')), ['upNext', 'plainTodo', 'done']);
  assert.deepEqual(values(toggleValue(v('upNext', 'doing', 'plainTodo'), { entry: 0 }, 'backlog')), ['todo', 'doing']);
  assert.deepEqual(values(toggleValue(v('doing', 'backlog'), { entry: 0 }, ...todo)), ['doing', 'todo'], 'a part ticked group is ticked whole');
  assert.deepEqual(values(toggleValue(v('todo', 'doing'), { entry: 0 }, ...todo)), ['doing']);
  assert.deepEqual(toggleValue(v('todo'), { entry: 0 }, ...todo).filter, { all: [] });
  assert.deepEqual(makeClause('status', 'is', todo), { field: 'status', op: 'is', values: ['todo'] });
  assert.deepEqual(makeClause('status', 'isNot', ['plainTodo']), { field: 'status', op: 'isNot', values: ['plainTodo'] });
  assert.equal(describeValues('status', ['todo', 'doing', 'waiting', 'done', 'dropped']), 'To do (all), In progress (all), Complete');
  assert.equal(describeValues('status', ['plainTodo', 'upNext', 'doing', 'done', 'needsYou']), 'To do, Up next, In progress, Done, Needs you');
});

// docs/protocol/task-workspace.md, "Saved views (desktop)": what an op move does with a date op's days.
test('moving to and from a date op: a day is kept between one-day ops, and the rest wait for a pick', () => {
  const make = (op: string, values: string[]) => ({ id: 'v_d', name: 'D', filter: { all: [{ field: 'due', op, values, note: 'kept' }] } });
  const at = { entry: 0 };
  const entry = (x: Record<string, unknown>) => (x.filter as { all: unknown[] }).all[0];
  const clause = (op: string, values: string[]) => ({ field: 'due', op, values, note: 'kept' });
  const [xmas, third] = ['2026-12-25', '2027-01-03'];
  const oneDay: MenuOp[] = ['on', 'before', 'after', 'onOrBefore', 'onOrAfter'];
  for (const from of oneDay) {
    const v = make(from, [xmas]);
    for (const to of oneDay.filter((op) => op !== from)) assert.deepEqual(entry(setOp(v, at, to)), clause(to, [xmas]), `${from} to ${to} keeps the day`);
    for (const to of ['is', 'isNot', 'between'] as const) {
      assert.equal(keepValues(from, [xmas], to), undefined, `${from} to ${to} is held`);
      assert.equal(setOp(v, at, to), v, `${from} to ${to} changes nothing yet`);
    }
    assert.equal(setOp(v, at, from), v);
    assert.deepEqual(entry(setOp(v, at, 'between', [third, xmas])), clause('between', [xmas, third]), 'written earliest first');
    assert.deepEqual(entry(setOp(v, at, 'isNot', ['today'])), clause('isNot', ['today']));
    assert.deepEqual(entry(setOp(v, at, 'empty')), clause('is', ['none']));
    assert.deepEqual(entry(setOp(v, at, 'notEmpty')), clause('is', ['any']));
    const span = make('between', [third, xmas]);
    assert.deepEqual(entry(setOp(span, at, from)), clause(from, [xmas]), `between to ${from} keeps the first day`);
    for (const [op, values] of [['is', ['today']], ['isNot', ['today']], ['is', ['none']], ['is', ['any']]] as const) {
      const w = make(op, [...values]);
      assert.equal(setOp(w, at, from), w, `${op} ${values[0]} to ${from} is held`);
      assert.deepEqual(entry(setOp(w, at, from, [xmas])), clause(from, [xmas]));
    }
  }
  const span = make('between', [third, xmas]);
  assert.equal(setOp(span, at, 'is'), span);
  assert.equal(setOp(span, at, 'between'), span);
  assert.equal(setOp(span, at, 'between', [xmas, third]), span, 'the same days change nothing, whichever way round they were saved');
  assert.deepEqual(entry(setOp(span, at, 'between', [xmas, xmas])), clause('between', [xmas, xmas]), 'one day twice stays two values');
  assert.deepEqual(entry(setOp(make('before', [xmas]), at, 'before', [third])), clause('before', [third]), 'another day for the same op');
  const v = make('before', [xmas]);
  for (const bad of [[], ['today'], ['2026-02-31'], [xmas, third]]) assert.equal(setOp(v, at, 'before', bad), v, 'only what the op takes is written');
  assert.equal(setOp(v, at, 'between', [xmas]), v, 'half a between is never saved');
  assert.equal(toggleValue(v, at, xmas), v, 'a day is not ticked off');
  const grouped = { id: 'v_g', name: 'G', filter: { all: [{ any: [{ field: 'due', op: 'on', values: [xmas] }, urgent] }] } };
  assert.deepEqual(setOp(grouped, { entry: 0, choice: 0 }, 'after').filter, { all: [{ any: [{ field: 'due', op: 'after', values: [xmas] }, urgent] }] });
});

test('a new date clause needs its days, and only due takes one', () => {
  assert.deepEqual(makeClause('due', 'before', ['2026-12-25']), { field: 'due', op: 'before', values: ['2026-12-25'] });
  assert.deepEqual(makeClause('due', 'between', ['2027-01-03', '2026-12-25']), { field: 'due', op: 'between', values: ['2026-12-25', '2027-01-03'] });
  assert.deepEqual(makeClause('due', 'between', ['2026-12-25', '2026-12-25'])?.values, ['2026-12-25', '2026-12-25']);
  assert.equal(makeClause('due', 'before'), undefined);
  assert.equal(makeClause('due', 'between', ['2026-12-25']), undefined);
  assert.equal(makeClause('due', 'on', ['2026-02-29']), undefined, 'not a leap year');
  assert.equal(makeClause('added', 'before', ['2026-12-25']), undefined);
});

test('date clauses in words, with the year when it is not this one', () => {
  const said = (op: string, values: string[]) => describeClause({ field: 'due', op, values } as Parameters<typeof describeClause>[0], undefined, '2026-12-22');
  assert.equal(said('before', ['2026-12-25']), 'Due date is before 25 Dec');
  assert.equal(said('onOrAfter', ['2027-12-25']), 'Due date is on or after 25 Dec 2027');
  assert.equal(said('between', ['2026-12-25', '2026-12-31']), 'Due date is between 25 Dec – 31 Dec');
  assert.equal(said('between', ['2026-12-25', '2026-12-25']), 'Due date is between 25 Dec');
});

test('a bad date clause has no chip, is not sent to the model and is kept as it came', () => {
  const bad = [
    { field: 'due', op: 'before', values: ['soon'], tint: 'x' },
    { field: 'due', op: 'between', values: ['2026-12-25'] },
    { field: 'due', op: 'on', values: ['2026-02-31'] },
    { field: 'added', op: 'before', values: ['2026-12-25'] },
  ];
  const v = { id: 'v_b', name: 'B', filter: { all: [...bad, urgent] } };
  assert.deepEqual(listChipEntries(v).map((e) => e.entry), [4]);
  assert.equal(setOp(v, { entry: 0 }, 'after'), v);
  assert.deepEqual(setOp(v, { entry: 4 }, 'isNot').filter, { all: [...bad, { ...urgent, op: 'isNot' }] });
  assert.deepEqual(getCurrent(v), { name: 'B', filter: { all: [urgent] } });
  assert.deepEqual(takeChange(v, readParseReply({ view: { filter: { all: [weekend] } }, changed: true }).view!).filter, { all: [weekend, ...bad] });
  const reversed = { id: 'v_r', name: 'R', filter: { all: [{ any: [{ field: 'due', op: 'between', values: ['2027-01-03', '2026-12-25'] }, urgent] }] } };
  assert.deepEqual(getCurrent(reversed), { name: 'R', filter: { all: [{ any: [{ field: 'due', op: 'between', values: ['2026-12-25', '2027-01-03'] }, urgent] }] } }, 'sent earliest first');
});

test("a Mac from before the date ops refuses the view it's given: it needs updating", () => {
  const refusal = 'current.filter.all[0] is not a clause or group a view can hold.';
  const dated = { name: 'D', filter: { all: [{ any: [urgent, { field: 'due', op: 'before', values: ['2026-12-25'] }] }] } };
  assert.equal(explainRefusal(refusal, dated), NEEDS_UPDATE);
  assert.equal(explainRefusal('text must be 1 to 500 characters.', dated), 'text must be 1 to 500 characters.');
  assert.equal(explainRefusal(refusal, { name: 'P', filter: { all: [urgent] } }), refusal, 'nothing it could be too old for');
  assert.equal(explainRefusal(refusal), refusal);
});

test('unticking the last value takes the condition away, and a group of one is that clause', () => {
  const gone = toggleValue(view(), { entry: 0, choice: 1 }, 'urgent');
  assert.deepEqual(gone.filter, { all: [due, weekend, unknownClause], mode: 'strict' });
  assert.deepEqual(removeCondition(view(), { entry: 1 }).filter, { all: [{ any: [due, urgent], tint: 'x' }, unknownClause], mode: 'strict' });
  const lone = { id: 'v_lone', name: 'L', filter: { all: [{ any: [due] }] } };
  assert.deepEqual(removeCondition(lone, { entry: 0, choice: 0 }).filter, { all: [] }, 'an empty group is nothing');
});

test('＋ adds a finished condition to the line or a group, up to 12 entries and 6 in a group', () => {
  const added = addCondition(view(), { field: 'list', op: 'is', values: ['Backlog'] });
  assert.deepEqual((added.filter as { all: unknown[] }).all.at(-1), { field: 'list', op: 'is', values: ['Backlog'] });
  assert.equal((added.filter as { mode: string }).mode, 'strict');
  const full = { id: 'v_full', name: 'F', filter: { all: Array.from({ length: CLAUSES_MAX }, () => urgent) } };
  assert.equal(addCondition(full, weekend), full);
  const inGroup = addCondition(view(), weekend, 0);
  assert.deepEqual((inGroup.filter as { all: unknown[] }).all[0], { any: [due, urgent, weekend], tint: 'x' });
  const notGroup = view();
  assert.equal(addCondition(notGroup, weekend, 1), notGroup, 'only into a group');
  const big = { id: 'v_big', name: 'B', filter: { all: [{ any: Array.from({ length: GROUP_MAX }, () => urgent) }] } };
  assert.equal(addCondition(big, weekend, 0), big);
  const or = { id: 'v_or', name: 'O', filter: { any: [weekend, due] } };
  assert.deepEqual(addCondition(or, urgent).filter, { any: [weekend, due, urgent] }, 'an or line stays or, with no all');
  const lone = { id: 'v_lone', name: 'L', filter: { any: [weekend] } };
  assert.deepEqual(addCondition(lone, urgent).filter, { all: [weekend, urgent] }, 'an or line of one is an and line');
});

test('a saved group joins the other way to the line, with 2 to 6 clauses', () => {
  assert.deepEqual(addGroup(view(), [urgent, weekend]).filter, { all: [{ any: [due, urgent], tint: 'x' }, weekend, unknownClause, { any: [urgent, weekend] }], mode: 'strict' });
  const or = { id: 'v_or', name: 'O', filter: { any: [weekend, unknownClause] } };
  assert.deepEqual(addGroup(or, [urgent, due]).filter, { any: [weekend, unknownClause, { all: [urgent, due] }] });
  assert.equal(addGroup(or, [urgent]), or, 'one is just a chip');
  assert.deepEqual(addGroup({ id: 'v_l', name: 'L', filter: { any: [weekend] } }, [urgent, due]).filter, { all: [weekend, { any: [urgent, due] }] }, 'an or line of one is and');
  const full = { id: 'v_full', name: 'F', filter: { all: Array.from({ length: CLAUSES_MAX }, () => urgent) } };
  assert.equal(addGroup(full, [urgent, weekend]), full);
});

test("a chip's Or… makes a group the other way to the line, or adds to its group, up to 6", () => {
  const grouped = addChoice(view(), { entry: 1 }, makeClause('tag', 'is', ['weekday'])!);
  assert.deepEqual((grouped.filter as { all: unknown[] }).all[1], { any: [weekend, { field: 'tag', op: 'is', values: ['weekday'] }] });
  const more = addChoice(view(), { entry: 0, choice: 1 }, makeClause('status', 'is', ['needsYou'])!);
  assert.deepEqual((more.filter as { all: unknown[] }).all[0], { any: [due, urgent, { field: 'status', op: 'is', values: ['needsYou'] }], tint: 'x' });
  const or = { id: 'v_or', name: 'O', filter: { any: [weekend, urgent] } };
  assert.deepEqual(addChoice(or, { entry: 1 }, due).filter, { any: [weekend, { all: [urgent, due] }] }, 'And… on an or line');
  const big = { id: 'v_big', name: 'B', filter: { all: [{ any: Array.from({ length: GROUP_MAX }, () => urgent) }] } };
  assert.equal(hasRoomForChoice(big, { entry: 0, choice: 0 }), false);
  assert.equal(addChoice(big, { entry: 0, choice: 0 }, weekend), big);
  assert.equal(hasRoomForChoice(view(), { entry: 2 }), false, 'not beside a clause it cannot read');
});

test('removing from a group of either kind unwraps it at one clause', () => {
  const or = { id: 'v_or', name: 'O', filter: { any: [weekend, { all: [urgent, due], tint: 'x' }] } };
  assert.deepEqual(removeCondition(or, { entry: 1, choice: 0 }).filter, { any: [weekend, due] });
  assert.deepEqual(removeCondition(or, { entry: 0 }).filter, { all: [urgent, due] }, 'left with one entry, the line is and, and its lone and group is spread');
  const pressing = { id: 'v_p', name: 'P', filter: { all: [{ any: [urgent, due] }, weekend] } };
  assert.deepEqual(removeCondition(pressing, { entry: 1 }).filter, { all: [{ any: [urgent, due] }] }, 'an or group alone on an and line stays, as Pressing');
  const nested = { id: 'v_n', name: 'N', filter: { all: [{ any: [{ all: [urgent, due] }, weekend] }] } };
  assert.deepEqual(removeCondition(nested, { entry: 0, choice: 1 }).filter, { all: [{ any: [{ all: [urgent, due] }] }] }, 'a group nested in a group is never lifted onto the line');
  const halfKnown = { id: 'v_h', name: 'H', filter: { all: [weekend, { any: [urgent, unknownClause] }] } };
  assert.deepEqual(removeCondition(halfKnown, { entry: 1, choice: 0 }).filter, { all: [weekend, unknownClause] }, 'a group left with one clause it cannot read is that clause');
  assert.deepEqual(toggleValue(or, { entry: 1, choice: 0 }, 'urgent').filter, { any: [weekend, due] });
  const gone = removeCondition({ id: 'v_one', name: 'One', filter: { any: [weekend] } }, { entry: 0 });
  assert.deepEqual(gone.filter, { all: [] }, 'an empty filter is written as all');
});

test("the line's join: or writes any with no all, and is greyed out past 12 entries", () => {
  assert.equal(getJoin(view()), 'all');
  const or = setJoin(view(), 'any');
  // The or group joins the same way as the line now, so its clauses are spread into it.
  assert.deepEqual(or.filter, { any: [due, urgent, weekend, unknownClause], mode: 'strict' });
  assert.equal(getJoin(or), 'any');
  assert.equal(setJoin(or, 'any'), or, 'the same join changes nothing');
  const and = setJoin({ id: 'v_x', name: 'X', filter: { any: [weekend, { all: [urgent, due] }], all: [due] } }, 'all');
  assert.deepEqual(and.filter, { all: [weekend, urgent, due] }, 'an or line from an older writer, all beside it gone');
  const kept = setJoin({ id: 'v_x', name: 'X', filter: { any: [weekend, { all: [urgent, due] }] } }, 'any');
  assert.deepEqual(kept.filter, { any: [weekend, { all: [urgent, due] }] });
  const opposite = setJoin({ id: 'v_x', name: 'X', filter: { all: [weekend, { all: [urgent, due] }] } }, 'any');
  assert.deepEqual(opposite.filter, { any: [weekend, { all: [urgent, due] }] }, 'a group the other way to the new join stays');
  const nested = { id: 'v_n', name: 'N', filter: { all: [weekend, { any: [urgent, { all: [due, weekend] }] }] } };
  assert.deepEqual(setJoin(nested, 'any').filter, { any: [weekend, { any: [urgent, { all: [due, weekend] }] }] }, 'a group holding a group is not spread');
  assert.equal(getJoin({ id: 'v_x', name: 'X', filter: { any: [weekend] } }), 'all', 'an or line of one is and');
  assert.equal(canSetJoin({ id: 'v_c', name: 'C', filter: { all: [...Array.from({ length: 9 }, () => weekend), { any: [urgent, due] }] } }, 'any', 1), true, '9 and 2 spread and one waiting is 12');
  assert.equal(canSetJoin({ id: 'v_c', name: 'C', filter: { all: [...Array.from({ length: 10 }, () => weekend), { any: [urgent, due] }] } }, 'any', 1), false, 'a Group being filled counts as an entry');
  const crowded = { id: 'v_c', name: 'C', filter: { all: [...Array.from({ length: 10 }, () => weekend), { any: [urgent, due, weekend] }] } };
  assert.equal(canSetJoin(crowded, 'any'), false, '10 and 3 spread is 13');
  assert.equal(setJoin(crowded, 'any'), crowded);
  assert.equal(canSetJoin(crowded, 'all'), true);
  assert.equal(canSetJoin(view(), 'any'), true);
});

test('a value goes in clipped, and no more than 20', () => {
  const long = toggleValue(view(), { entry: 1 }, 'x'.repeat(300));
  assert.equal(((long.filter as { all: { values: string[] }[] }).all[1].values[1]).length, 200);
  const many = { id: 'v_m', name: 'M', filter: { all: [{ field: 'tag', op: 'is', values: Array.from({ length: VALUES_MAX }, (_, i) => `t${i}`) }] } };
  assert.equal(toggleValue(many, { entry: 0 }, 'one more'), many);
});

test('the list: rename, duplicate, delete, and views it cannot read left alone', () => {
  const odd = { id: 'v_odd', name: 7 };
  const list = [view(), odd, { id: 'v_backlog', name: 'Backlog', filter: { all: [] } }];
  const renamed = renameView(list, 'v_duenow', '  Due soon  ');
  assert.equal((renamed[0] as { name: string }).name, 'Due soon');
  assert.equal(renamed[1], odd);
  assert.equal(renameView(list, 'v_duenow', '   '), list, 'an empty name changes nothing');
  assert.equal(renameView(list, 'v_duenow', 'Due now'), list);
  assert.equal((renameView(list, 'v_duenow', 'x'.repeat(60))[0] as { name: string }).name.length, 40);

  const copied = duplicateView(list, 'v_duenow', 'v_copy01');
  assert.deepEqual(copied.map((v) => (v as { id: string }).id), ['v_duenow', 'v_copy01', 'v_odd', 'v_backlog']);
  assert.deepEqual(copied[1], { ...view(), id: 'v_copy01', name: 'Due now copy' });
  assert.deepEqual(deleteView(list, 'v_duenow'), [odd, list[2]]);
  assert.deepEqual(updateView(list, 'v_backlog', (v) => setOrder(v, { group: 'status' }))[2], { id: 'v_backlog', name: 'Backlog', filter: { all: [] }, group: 'status' });
});

// docs/protocol/task-workspace.md, "The Tasks badge" and "Saved views on the website".
test('a Tasks badge colour moves onto one view, off the one that had it, and a copy never takes it', () => {
  const list: unknown[] = [
    { id: 'v_needs1', name: 'Needs you', badge: 'blue', filter: { all: [] } },
    { id: 'v_press1', name: 'Pressing', badge: 'amber', filter: { all: [] } },
    { id: 'v_late01', name: 'Late', badge: 'violet', filter: { all: [] } },
    { id: 'v_plain1', name: 'Plain', filter: { all: [] } },
  ];
  assert.equal(getBadge(list[0]), 'blue');
  assert.equal(getBadge(list[2]), undefined, 'a colour this version does not know is no badge');
  assert.deepEqual(findBadgeHolder(list, 'amber'), { id: 'v_press1', name: 'Pressing' });
  assert.equal(findBadgeHolder(list, 'red'), undefined);
  // Blue moves from Needs you to Plain.
  const moved = setBadge(list, 'v_plain1', 'blue');
  assert.deepEqual(moved.map(getBadge), [undefined, 'amber', undefined, 'blue']);
  assert.ok(!('badge' in (moved[0] as object)));
  assert.equal((moved[2] as { badge: string }).badge, 'violet', "another app's colour stays as it was");
  assert.equal(moved[1], list[1]);
  // A view has one colour: red takes Pressing's amber off it.
  assert.deepEqual(setBadge(list, 'v_press1', 'red').map(getBadge), ['blue', 'red', undefined, undefined]);
  // None takes this view's off; the same colour again changes nothing.
  assert.ok(!('badge' in (setBadge(list, 'v_press1', undefined)[1] as object)));
  assert.equal(setBadge(list, 'v_press1', 'amber'), list);
  assert.equal(setBadge(list, 'v_plain1', undefined), list);
  assert.equal(setBadge(list, 'v_gone01', 'red'), list);
  // None under a colour takes it off whichever view has it.
  assert.deepEqual(clearBadge(list, 'amber').map(getBadge), ['blue', undefined, undefined, undefined]);
  assert.equal(clearBadge(list, 'red'), list);
  // A copy never holds the colour its view does.
  const copied = duplicateView(list, 'v_needs1', 'v_copy01');
  assert.equal(getBadge(copied[0]), 'blue');
  assert.deepEqual(copied[1], { id: 'v_copy01', name: 'Needs you copy', filter: { all: [] } });
  // Nor is it in the desktop app's Inbox until it's asked to be.
  const inInbox = [{ ...list[0] as object, inbox: true }];
  assert.equal('inbox' in (duplicateView(inInbox, 'v_needs1', 'v_copy01')[1] as object), false);
});

test('names are unique for New view, and ids are fresh', () => {
  const list = [{ id: 'v_000001', name: 'New view' }, { id: 'v_000002', name: 'new view 2' }];
  assert.equal(makeUniqueName('New view', list), 'New view 3');
  assert.equal(makeUniqueName('Backlog', list), 'Backlog');
  assert.equal(makeViewId(1, list), 'v_000003');
  assert.match(makeViewId(Date.now() * 31, []), /^v_[a-z0-9]{6,18}$/);
  assert.deepEqual(makeEmptyView('v_000009', list), { id: 'v_000009', name: 'New view 3', filter: { all: [] } });
});

test('what the model is sent to change leaves out what this version cannot read', () => {
  const v = { ...view(), sort: 'priority', group: 'status', builtin: 'other' };
  assert.deepEqual(getCurrent(v), { name: 'Due now', filter: { all: [{ any: [due, urgent] }, weekend] }, sort: 'priority', group: 'status' });
  const halfKnown = { id: 'v_h', name: 'H', sort: 'random', filter: { all: [{ any: [due, unknownClause] }] } };
  assert.deepEqual(getCurrent(halfKnown), { name: 'H', filter: { all: [due] } }, 'a group left with one clause is that clause');
  const or = { id: 'v_or', name: 'O', filter: { any: [unknownClause, weekend, { all: [urgent, { any: [due] }, unknownClause] }, { all: [due, unknownClause] }], all: [urgent] } };
  assert.deepEqual(getCurrent(or), { name: 'O', filter: { any: [weekend, urgent, due] } }, 'an or line is sent as any');
  const one = { id: 'v_one', name: 'One', filter: { any: [unknownClause, { all: [urgent, due] }] } };
  assert.deepEqual(getCurrent(one), { name: 'One', filter: { all: [urgent, due] } }, 'an or line of one known entry is sent as and');
});

test('a change in words takes the model filter and puts back what it could not read', () => {
  const v = { ...view(), filter: { all: [{ any: [due, unknownClause] }, urgent, { odd: true }] }, builtin: 'old', prompt: 'due now' };
  const reply = readParseReply({ view: { name: 'Due soon', filter: { all: [due, { any: [urgent] }] }, sort: 'priority', group: 'nonsense' }, unused: [], changed: true });
  const changed = takeChange(v, reply.view!);
  assert.deepEqual(changed.filter, { all: [due, urgent, unknownClause, { odd: true }] });
  assert.equal(changed.name, 'Due soon');
  assert.equal(changed.sort, 'priority');
  assert.equal(changed.group, undefined);
  assert.equal(changed.prompt, 'due now');
  assert.equal(changed.layout, 'board');
  assert.ok(!('builtin' in changed));
  const keys = takeChange({ ...view(), filter: { ...view().filter, mode: 'strict' } }, readParseReply({ view: { filter: { all: [urgent] } }, changed: true }).view!);
  assert.equal((keys.filter as { mode: string }).mode, 'strict', "the filter's own keys stay");
  const nest = { id: 'v_n', name: 'N', filter: { all: [{ any: [urgent, { all: [due, weekend] }, unknownClause], tint: 'x' }] } };
  assert.deepEqual(takeChange(nest, readParseReply({ view: { filter: { all: [weekend] } }, changed: true }).view!).filter, { all: [weekend, unknownClause, { any: [{ all: [due, weekend] }], tint: 'x' }] }, 'a nested group stays inside a group');
  const toOr = takeChange(v, readParseReply({ view: { name: 'Either', filter: { any: [due, { all: [urgent, weekend] }, { any: [urgent] }] } }, unused: [], changed: true }).view!);
  assert.deepEqual(toOr.filter, { any: [due, { all: [urgent, weekend] }, urgent, unknownClause, { odd: true }] }, 'an or answer stays or, with no all');
  const unnamed = takeChange(view(), readParseReply({ view: { filter: { all: [] } }, changed: true }).view!);
  assert.equal(unnamed.name, 'Due now', 'no name keeps the old one');
  assert.equal(unnamed.sort, 'random', 'no sort keeps the old one');
});

test('a new view from a sentence, with its name or New view', () => {
  const draft = readParseReply({ view: { name: 'High, no date', filter: { all: [{ field: 'priority', op: 'is', values: ['high'] }] }, sort: 'due' }, unused: [] }).view!;
  assert.deepEqual(makeViewFromDraft(draft, 'high priority with no due date', 'v_000010', []), {
    id: 'v_000010',
    name: 'High, no date',
    prompt: 'high priority with no due date',
    filter: { all: [{ field: 'priority', op: 'is', values: ['high'] }] },
    sort: 'due',
  });
  const or = readParseReply({ view: { name: 'Either', filter: { any: [urgent, weekend] } }, unused: [] }).view!;
  assert.deepEqual(makeViewFromDraft(or, 'urgent or weekend', 'v_000012', []).filter, { any: [urgent, weekend] });
  assert.equal(makeViewFromDraft({ ...draft, name: ' ' }, 'x', 'v_000011', [{ id: 'v_a00000', name: 'New view' }]).name, 'New view 2');
});

test("the dialog: an answer is used, or it stays up saying why", () => {
  const view = { name: 'X', filter: { all: [] } };
  assert.deepEqual(judgeReply(readParseReply({ view, unused: ['by friday', ' '] }), false), { kind: 'use', draft: { name: 'X', filter: { all: [] } }, note: 'Couldn’t use: by friday' });
  assert.deepEqual(judgeReply(readParseReply({ view, unused: [], changed: true }), true), { kind: 'use', draft: { name: 'X', filter: { all: [] } } });
  assert.deepEqual(judgeReply(readParseReply({ view, unused: [] }), true), { kind: 'stay', note: 'Your Mac’s Threadbear needs updating to change a view in words.', byHand: false }, 'a change answered as a new view is not used');
  assert.deepEqual(judgeReply(readParseReply({ unused: ['zzz'], reason: 'No tasks match words like that.' }), false), { kind: 'stay', note: 'No tasks match words like that.', byHand: true });
  assert.deepEqual(judgeReply(readParseReply({ unused: [], changed: true }), true), { kind: 'stay', note: 'Couldn’t read that. Add conditions by hand.', byHand: false });
  assert.deepEqual(readParseReply(JSON.stringify({ view, unused: ['a', 3], changed: true })), { view: { name: 'X', filter: { all: [] } }, unused: ['a'], changed: true }, 'JSON text is read too');
  assert.deepEqual(readParseReply('not json'), { unused: [] });
  assert.deepEqual(readParseReply({ view: 'x', reason: 4 }), { unused: [] });
});

test('Undo is one level: the list and the pick before the last change', () => {
  const a = [view()];
  const b = deleteView(a, 'v_duenow');
  let edit: ViewsEdit = adoptList(a);
  edit = applyChange(edit, b, 'view:v_duenow', '');
  assert.deepEqual(edit.undo, { list: a, pick: 'view:v_duenow', shownOn: '' });
  const c = renameView(a, 'v_duenow', 'Soon');
  edit = applyChange(applyChange(adoptList(a), c, 'view:v_duenow', 'view:v_duenow', 'Couldn’t use: by friday'), a, 'view:v_duenow', 'view:v_duenow');
  assert.equal(edit.note, undefined, 'the next change clears the amber line');
  assert.equal(edit.undo?.list, c, 'only the last change is undone');
  const undone = applyUndo(edit)!;
  assert.deepEqual(undone, { edit: { list: c }, pick: 'view:v_duenow' });
  assert.equal(applyUndo(undone.edit), undefined, 'nothing more to undo');
  assert.deepEqual(applyChange(adoptList(a), c, '', 'view:v_duenow', 'Couldn’t use: x').note, { on: 'view:v_duenow', text: 'Couldn’t use: x' });
  assert.equal(adoptList(c).undo, undefined, 'a list from the Mac clears Undo');
});

test('a list that came back is the one saved, whatever its key order', () => {
  assert.ok(isSameList([{ a: 1, b: [{ c: 2, d: 3 }] }], [{ b: [{ d: 3, c: 2 }], a: 1 }]));
  assert.ok(!isSameList([{ a: 1 }], [{ a: 2 }]));
});

test("a chip's menu offers the field's values, or those the tasks use, with no none where Is empty says it", () => {
  const t = (over: Partial<ProjectTask>) => ({ id: 't', number: 1, type: 'task', title: 'x', state: 'todo', projectId: 'unfiled', threadIds: [], order: 1, rev: 1, ...over }) as ProjectTask;
  const tasks = [t({ tags: ['weekend', 'Garden'], list: 'Up next' }), t({ tags: ['garden'], list: 'Backlog', projectIds: ['p2'] }), t({ projectId: 'p1', list: 'Ideas' })];
  const projects = new Map([['p1', 'Uploader'], ['p2', 'Website'], ['p3', 'Unused']]);
  assert.deepEqual(listFieldValues('priority', tasks, projects), ['urgent', 'high', 'medium', 'low']);
  assert.deepEqual(listFieldValues('tag', tasks, projects), ['Garden', 'weekend']);
  assert.deepEqual(listFieldValues('list', tasks, projects), ['Ideas'], 'Backlog and Up next are statuses');
  assert.deepEqual(listFieldValues('project', tasks, projects), ['p1', 'p2']);
  assert.deepEqual(listFieldValues('due', tasks, projects), ['overdue', 'today', 'tomorrow', 'thisWeek', 'next7Days', 'thisMonth'], 'Is empty and Is not empty cover none and any');
  assert.deepEqual(listFieldValues('status', tasks, projects), ['upNext', 'plainTodo', 'backlog', 'doing', 'waiting', 'done', 'dropped']);
  assert.deepEqual(listFieldValues('needsYou', tasks, projects), [], 'Needs you is a yes or no');
  assert.deepEqual(listFieldValues('threads', tasks, projects), [], 'threads has only empty ops');
});
