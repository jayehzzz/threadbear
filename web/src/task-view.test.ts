// node --test web/src/task-view.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { counts, lines, quietKey, readView, rows, sections, SHOW_DEFAULT, VIEW_DEFAULT, when, type Line, type Show } from './task-view.ts';
import { shownOf, type ProjectTask, type Shown, type ThreadLive } from './project-tasks.ts';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const H = 3_600_000;
const iso = (ago: number) => new Date(NOW - ago).toISOString();

let n = 0;
const task = (over: Partial<ProjectTask> = {}): ProjectTask => {
  n += 1;
  return { id: `k${n}`, number: n, projectId: 'p1', type: 'task', title: `Task ${n}`, state: 'todo', threadIds: [], order: n, rev: 1, by: 'you', createdAt: iso(n * H), updatedAt: iso(n * H), ...over };
};
const pairs = (tasks: ProjectTask[], live: Record<string, ThreadLive> = {}): [ProjectTask, Shown][] => tasks.map((t) => [t, shownOf(t, (id) => live[id])]);
const titles = (ls: Line[]) => ls.map((l) => l.task.title);
const view = (tasks: ProjectTask[], show: Show = SHOW_DEFAULT, sort: Parameters<typeof lines>[3] = 'added') => lines(pairs(tasks), pairs(tasks), show, sort);

test('opens on open tasks, the one added last first', () => {
  const old = task({ title: 'old', createdAt: iso(48 * H) });
  const fresh = task({ title: 'fresh', createdAt: iso(H) });
  const done = task({ title: 'done', state: 'done', createdAt: iso(0) });
  assert.deepEqual(titles(view([old, fresh, done])), ['fresh', 'old']);
  assert.deepEqual(titles(view([old, fresh, done], { ...SHOW_DEFAULT, closed: true })), ['done', 'fresh', 'old']);
  assert.deepEqual(titles(view([old, fresh, done], SHOW_DEFAULT, 'oldest')), ['old', 'fresh']);
});

test('a task with no added time falls back to its last change', () => {
  const stamped = task({ title: 'stamped', createdAt: iso(5 * H) });
  const unstamped = task({ title: 'unstamped', createdAt: undefined, updatedAt: iso(2 * H) });
  assert.deepEqual(titles(view([stamped, unstamped])), ['unstamped', 'stamped']);
});

test('subtasks fold into their parent with a done count, unless one needs you', () => {
  const parent = task({ title: 'parent' });
  const a = task({ title: 'a', parentId: parent.id, state: 'done' });
  const b = task({ title: 'b', parentId: parent.id });
  const dropped = task({ title: 'gone', parentId: parent.id, state: 'dropped' });
  const asks = task({ title: 'asks', parentId: parent.id, type: 'question' });
  const ls = view([parent, a, b, dropped, asks]);
  assert.deepEqual(titles(ls), ['parent', 'asks']);
  assert.deepEqual(ls.find((l) => l.task === parent)?.subtasks, [1, 3]);
  const flat = view([parent, a, b, asks], { ...SHOW_DEFAULT, subtaskRows: true });
  assert.deepEqual(titles(flat).sort(), ['asks', 'b', 'parent']);
  assert.equal(flat.find((l) => l.task === parent)?.subtasks, undefined);
});

test('the agent switch hides what agents and the librarian added', () => {
  const mine = task({ title: 'mine' });
  const agents = task({ title: 'agents', by: 'agent' });
  const librarians = task({ title: 'librarians', by: 'librarian' });
  assert.equal(view([mine, agents, librarians]).length, 3);
  assert.deepEqual(titles(view([mine, agents, librarians], { ...SHOW_DEFAULT, agentAdded: false })), ['mine']);
});

test('priority and due sorts put the unset ones last', () => {
  const none = task({ title: 'none', createdAt: iso(0) });
  const low = task({ title: 'low', priority: 'low' });
  const urgent = task({ title: 'urgent', priority: 'urgent' });
  assert.deepEqual(titles(view([none, low, urgent], SHOW_DEFAULT, 'priority')), ['urgent', 'low', 'none']);
  const later = task({ title: 'later', due: '2026-12-30' });
  const soon = task({ title: 'soon', due: '2026-12-20' });
  assert.deepEqual(titles(view([none, later, soon], SHOW_DEFAULT, 'due')), ['soon', 'later', 'none']);
  assert.equal(when(soon, 'due', NOW), '20 Dec');
  assert.equal(when(none, 'added', NOW), 'now');
  assert.equal(when(task({ createdAt: iso(15 * 86_400_000) }), 'added', NOW), '2w');
});

test('grouping by status has a heading per group, its statuses in order, and drops empty ones', () => {
  const backlog = task({ title: 'backlog', list: 'Backlog' });
  const doing = task({ title: 'doing', state: 'doing' });
  const question = task({ title: 'question', type: 'question' });
  const waiting = task({ title: 'waiting', state: 'waiting', createdAt: iso(0) });
  const older = task({ title: 'older', createdAt: iso(90 * H) });
  const next = task({ title: 'next', list: 'Up next', createdAt: iso(99 * H) });
  const s = sections(view([backlog, older, doing, question, waiting, next]), 'status', []);
  assert.deepEqual(s.map((x) => [x.title, titles(x.lines)]), [['In progress', ['doing', 'waiting']], ['To do', ['next', 'question', 'older', 'backlog']]]);
  assert.equal(s[1].lines[1].needsYou, true);
});

test('grouping by project shows a task in two projects under both, and No project last', () => {
  const both = task({ title: 'both', projectIds: ['p1', 'p2'] });
  const loose = task({ title: 'loose', projectId: 'unfiled' });
  const stray = task({ title: 'stray', projectId: 'p9' });
  const s = sections(view([both, loose, stray]), 'project', [['p1', 'One'], ['p2', 'Two']]);
  assert.deepEqual(s.map((x) => [x.title, titles(x.lines)]), [['One', ['both']], ['Two', ['both']], ['p9', ['stray']], ['No project', ['loose']]]);
  assert.deepEqual(sections([], 'none', []), [{ key: '', title: '', lines: [] }]);
});

test('unfolding a task shows its subtasks, with untouched agent ones sunk into one quiet line', () => {
  const parent = task({ title: 'parent' });
  const live = task({ title: 'live', parentId: parent.id, by: 'agent', order: 2 });
  const finished = task({ title: 'finished', parentId: parent.id, state: 'done', order: 1 });
  const stale = task({ title: 'stale', parentId: parent.id, by: 'agent', updatedAt: iso(20 * 86_400_000) });
  const all = pairs([parent, live, finished, stale]);
  const ls = lines(all, all, SHOW_DEFAULT, 'added');
  const shape = (unfolded: string[]) => rows(ls, all, new Set(unfolded), SHOW_DEFAULT, NOW).map((r) => (r.kind === 'quiet' ? `quiet ${r.count}@${r.depth}` : `${r.line.task.title}@${r.depth}${r.open === undefined ? '' : r.open ? ' open' : ' shut'}${r.quiet ? ' dim' : ''}`));
  assert.deepEqual(shape([]), ['parent@0 shut']);
  assert.deepEqual(shape([parent.id]), ['parent@0 open', 'live@1', 'finished@1', 'quiet 1@1']);
  assert.deepEqual(shape([parent.id, quietKey(parent.id)]), ['parent@0 open', 'live@1', 'finished@1', 'quiet 1@1', 'stale@1 dim']);
});

test('a quiet subtask is any agent one still to do or waiting, unless it needs you', () => {
  const parent = task({ title: 'parent' });
  const old = { parentId: parent.id, by: 'agent' as const, updatedAt: iso(20 * 86_400_000) };
  const kids = [task({ ...old, list: 'Backlog' }), task({ ...old, list: 'Up next' }), task({ ...old, state: 'waiting' }), task({ ...old, state: 'doing' }), task({ ...old, title: 'asks', threadIds: ['th'] })];
  const all = pairs([parent, ...kids], { th: 'needsYou' });
  const ls = lines(all, all, SHOW_DEFAULT, 'added');
  assert.deepEqual(titles(ls), ['parent', 'asks'], 'one whose thread waits on you keeps its own row');
  const quiet = rows(ls.slice(0, 1), all, new Set([parent.id]), SHOW_DEFAULT, NOW).find((r) => r.kind === 'quiet');
  assert.equal(quiet?.count, 3);
});

test('counts open, needing you and added this week', () => {
  const tasks = [task({ type: 'question' }), task({ state: 'done' }), task({ createdAt: iso(10 * 86_400_000) })];
  assert.deepEqual(counts(pairs(tasks), NOW), { open: 2, needsYou: 1, addedThisWeek: 2 });
});

test('a saved view keeps only choices it knows', () => {
  assert.deepEqual(readView(null), VIEW_DEFAULT);
  assert.deepEqual(readView('not json'), VIEW_DEFAULT);
  assert.deepEqual(readView('{"sort":"due","group":"bogus","show":{"closed":true,"extra":true,"agentAdded":"no"}}'), { sort: 'due', group: 'none', show: { ...SHOW_DEFAULT, closed: true } });
});
