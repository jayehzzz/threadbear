import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpDir } from '../helpers/tmp.ts';
import { ProjectTaskStore, taskMethods, type ProjectTask, type TasksSource } from '../../src/project-tasks-store.ts';
import { taskLines } from '../../src/threadbear-mcp.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import type { Notification } from '../../src/runner.ts';

// docs/protocol/projects.md, "Tasks".

type Put = { tasks: { task: ProjectTask; baseRev?: number }[]; adopt?: boolean };

// A stand-in for Convex's projectTasks table, with putProjectTasks' rev rule.
function fakeConvex() {
  const rows = new Map<string, ProjectTask>();
  const listeners: ((v: unknown) => void)[] = [];
  const calls: Put[] = [];
  let failing = false;
  const notify = () => listeners.forEach((l) => l([...rows.values()]));
  const source: TasksSource = {
    key: 'k',
    runnerId: 'r',
    post: async (_kind, fn, args) => {
      assert.equal(fn, 'sync:putProjectTasks');
      if (failing) throw new Error('offline');
      const a = args as unknown as Put;
      calls.push(a);
      const out = [];
      for (const { task, baseRev } of a.tasks) {
        const have = rows.get(task.id);
        if (have && (a.adopt || baseRev !== have.rev)) out.push({ id: task.id, conflict: have });
        else {
          const rev = have ? have.rev + 1 : 1;
          rows.set(task.id, { ...task, rev });
          out.push({ id: task.id, rev });
        }
      }
      queueMicrotask(notify);
      return out;
    },
    subscribe: (_fn, _args, onUpdate) => {
      listeners.push(onUpdate);
      queueMicrotask(() => onUpdate([...rows.values()]));
      return () => listeners.splice(listeners.indexOf(onUpdate), 1);
    },
  };
  return { rows, calls, source, notify, fail: (f: boolean) => (failing = f) };
}

function make(opts: { source?: () => TasksSource | undefined; home?: string; on?: boolean } = {}) {
  const sent: Notification[] = [];
  const clock = new FakeClock();
  const home = opts.home ?? tmpDir();
  const store = new ProjectTaskStore({
    home,
    clock,
    log: nullLogger,
    on: () => opts.on !== false,
    publish: (n) => sent.push(n),
    source: opts.source ?? (() => undefined),
    projectExists: (id) => id === 'p1' || id === 'p2',
  });
  return { store, sent, clock, home };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

test('tasks number up per project, nest, and keep titles short and plain', () => {
  const { store, sent } = make();
  const a = store.create({ projectId: 'p1', title: '  Ship the   sidebar. ', by: 'agent', threadId: 'th1' });
  const b = store.create({ projectId: 'p1', title: 'Pick a layout', type: 'question', parentId: a.id, by: 'librarian' });
  const c = store.create({ projectId: 'p2', title: 'Other project', by: 'you' });
  assert.deepEqual([a.number, b.number, c.number], [1, 2, 1]);
  assert.equal(a.title, 'Ship the sidebar');
  assert.deepEqual(a.threadIds, ['th1']);
  assert.equal(b.parentId, a.id);
  assert.equal(store.find('#2', 'p1')?.id, b.id);
  assert.throws(() => store.create({ projectId: 'p1', title: 'x'.repeat(81), by: 'agent' }), /80 characters/);
  assert.throws(() => store.create({ projectId: 'p1', title: 'x', parentId: c.id, by: 'agent' }), /same project/);
  assert.throws(() => store.create({ projectId: 'nope', title: 'x', by: 'agent' }), /No project/);
  assert.deepEqual(
    sent.filter((n) => n.method === 'tasks.updated').map((n) => (n.params as { projectId: string }).projectId),
    ['p1', 'p1', 'p2'],
  );
});

test('a task never nests under itself, and dropping one drops its open subtasks', () => {
  const { store } = make();
  const a = store.create({ projectId: 'p1', title: 'Parent', by: 'agent' });
  const b = store.create({ projectId: 'p1', title: 'Child', parentId: a.id, by: 'agent' });
  const c = store.create({ projectId: 'p1', title: 'Grandchild', parentId: b.id, by: 'agent' });
  const done = store.create({ projectId: 'p1', title: 'Done child', parentId: a.id, state: 'done', by: 'agent' });
  assert.throws(() => store.update(a.id, { parentId: c.id }), /under itself/);
  store.update(a.id, { state: 'dropped' });
  assert.equal(store.get(b.id)?.state, 'dropped');
  assert.equal(store.get(c.id)?.state, 'dropped');
  assert.equal(store.get(done.id)?.state, 'done');
  assert.ok(store.get(c.id)?.closedAt);
});

test('a question is answered and closed, and a stale rev is refused', () => {
  const { store } = make();
  const q = store.create({ projectId: 'p1', title: 'Which sidebar?', type: 'question', options: [{ label: 'A' }, { label: 'B' }], by: 'librarian' });
  const after = store.update(q.id, { state: 'done', answer: 'A, project tasks' });
  assert.equal(after.rev, q.rev + 1);
  assert.equal(after.answer, 'A, project tasks');
  assert.ok(after.closedAt);
  assert.throws(() => store.update(q.id, { rev: q.rev, state: 'todo' }), /changed meanwhile/);
  const reopened = store.update(q.id, { rev: after.rev, state: 'todo' });
  assert.equal(reopened.closedAt, undefined);
  // Nothing changed: same task back, rev unchanged.
  assert.equal(store.update(q.id, { title: 'Which sidebar?' }).rev, reopened.rev);
});

test('closed tasks drop off the list after 30 days unless all is asked', () => {
  const { store, clock } = make();
  const t = store.create({ projectId: 'p1', title: 'Old', by: 'agent' });
  store.update(t.id, { state: 'done' });
  assert.equal(store.list({ projectId: 'p1' }).length, 1);
  clock.advance(31 * 24 * 3600_000);
  assert.equal(store.list({ projectId: 'p1' }).length, 0);
  assert.equal(store.list({ projectId: 'p1', all: true }).length, 1);
});

test('with the experiment off, tasks.list says so and writes refuse', () => {
  const { store } = make({ on: false });
  const m = taskMethods(store);
  assert.deepEqual(m['tasks.list']({}), { on: false, tasks: [] });
  assert.throws(() => m['tasks.create']({ projectId: 'p1', title: 'x' }), /experiment that is off/);
});

test('reorder puts a task before a sibling', () => {
  const { store } = make();
  const a = store.create({ projectId: 'p1', title: 'A', by: 'agent' });
  const b = store.create({ projectId: 'p1', title: 'B', by: 'agent' });
  const c = store.create({ projectId: 'p1', title: 'C', by: 'agent' });
  store.update(c.id, { beforeId: a.id });
  store.update(a.id, { beforeId: b.id });
  assert.deepEqual(store.list({ projectId: 'p1' }).map((t) => t.title), ['C', 'A', 'B']);
});

test('local tasks go up to Convex once, then changes follow it both ways', async () => {
  const home = tmpDir();
  const offline = make({ home });
  const early = offline.store.create({ projectId: 'p1', title: 'Made before sync', by: 'agent' });
  const cx = fakeConvex();
  // Convex already has one from this runner (another copy of the data dir).
  cx.rows.set(early.id, { ...early, title: 'Convex wins', rev: 3 });
  const { store } = make({ home, source: () => cx.source });
  store.start();
  await settle();
  assert.equal(cx.calls[0].adopt, true);
  assert.equal(store.get(early.id)?.title, 'Convex wins');
  // A change here goes up with the rev Convex had.
  store.update(early.id, { state: 'doing' });
  await settle();
  const put = cx.calls.at(-1)!;
  assert.equal(put.adopt, undefined);
  assert.equal(put.tasks[0].baseRev, 3);
  assert.equal(cx.rows.get(early.id)?.rev, 4);
  assert.equal(store.get(early.id)?.rev, 4);
  // A change made in Convex (the phone) comes down.
  cx.rows.set(early.id, { ...cx.rows.get(early.id)!, state: 'done', rev: 5 });
  cx.notify();
  await settle();
  assert.equal(store.get(early.id)?.state, 'done');
  store.stop();
});

test('a change made while Convex is out of reach is kept and sent later', async () => {
  const cx = fakeConvex();
  const { store, home } = make({ source: () => cx.source });
  store.start();
  await settle();
  cx.fail(true);
  const t = store.create({ projectId: 'p1', title: 'Offline', by: 'agent' });
  await settle();
  assert.equal(cx.rows.has(t.id), false);
  // Convex says nothing of it yet: it stays.
  cx.notify();
  await settle();
  assert.equal(store.get(t.id)?.title, 'Offline');
  // A restart keeps it pending.
  store.stop();
  cx.fail(false);
  const again = make({ home, source: () => cx.source });
  again.store.start();
  await settle();
  assert.equal(cx.rows.get(t.id)?.title, 'Offline');
  again.store.stop();
});

test('a write that lost to a change elsewhere takes that change', async () => {
  const cx = fakeConvex();
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  const t = store.create({ projectId: 'p1', title: 'Shared', by: 'agent' });
  await settle();
  // The phone changes it; this runner hasn't heard yet when it writes.
  cx.rows.set(t.id, { ...cx.rows.get(t.id)!, title: 'Phone edit', rev: 2 });
  store.update(t.id, { state: 'doing' });
  await settle();
  assert.equal(store.get(t.id)?.title, 'Phone edit');
  assert.equal(cx.rows.get(t.id)?.title, 'Phone edit');
  store.stop();
});

test('list_tasks nests subtasks under their parent and marks questions', () => {
  const { store } = make();
  const a = store.create({ projectId: 'p1', title: 'Parent', by: 'agent', owner: { kind: 'person', name: 'Wayne' } });
  store.create({ projectId: 'p1', title: 'Which way?', type: 'question', parentId: a.id, options: [{ label: 'Left' }, { label: 'Right' }], by: 'librarian' });
  const text = taskLines(store.list({ projectId: 'p1' }), 'Threadbear');
  assert.match(text, /^#1 Parent \(todo · Wayne\)$/m);
  assert.match(text, /^ {2}#2 Which way\? \(question · todo\)$/m);
  assert.match(text, /Options: Left \| Right/);
});
