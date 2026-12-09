import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { ProjectTaskStore, drainTaskMethods, taskMethods, type ProjectTask, type TasksSource } from '../../src/project-tasks-store.ts';
import { taskRouter } from '../../src/handover.ts';
import { ErrorCode, RpcError } from '../../src/protocol.ts';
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

// A put held until let go, so a change can land while it's on its way.
function slowly(cx: ReturnType<typeof fakeConvex>) {
  let gate: Promise<void> | undefined;
  let go = () => {};
  const source: TasksSource = {
    ...cx.source,
    post: async (...args) => {
      if (gate) await gate;
      return cx.source.post(...args);
    },
  };
  return { source, hold: () => (gate = new Promise((r) => (go = () => { gate = undefined; r(); }))), go: () => go() };
}

test('a second change made while the first is on its way to Convex is kept, not lost as a conflict', async () => {
  const cx = fakeConvex();
  const slow = slowly(cx);
  const { store } = make({ source: () => slow.source });
  store.start();
  await settle();
  const t = store.create({ projectId: 'p1', title: 'Ship it', by: 'agent' });
  await settle();
  assert.equal(cx.rows.get(t.id)?.rev, 1);
  slow.hold();
  store.update(t.id, { state: 'doing' });
  void store.flush();
  await settle();
  // Ticked off while the first change is still on its way.
  store.update(t.id, { state: 'done' });
  slow.go();
  await settle();
  await store.flush();
  await settle();
  assert.equal(cx.rows.get(t.id)?.state, 'done', 'Convex has the second change');
  assert.equal(store.get(t.id)?.state, 'done', 'the second change is still here');
  store.stop();
});

test('a change made during the first upload to Convex is sent after it, not dropped', async () => {
  const home = tmpDir();
  const offline = make({ home });
  const early = offline.store.create({ projectId: 'p1', title: 'Made before sync', by: 'agent' });
  const cx = fakeConvex();
  const slow = slowly(cx);
  slow.hold();
  const { store } = make({ home, source: () => slow.source });
  store.start();
  await settle();
  store.update(early.id, { state: 'doing' });
  slow.go();
  await settle();
  await store.flush();
  await settle();
  assert.equal(cx.rows.get(early.id)?.state, 'doing', 'Convex has the change');
  assert.equal(store.get(early.id)?.state, 'doing', 'the change is still here');
  store.stop();
});

test("after the first upload a task is at Convex's rev, so a change before Convex's list arrives goes through", async () => {
  const home = tmpDir();
  const offline = make({ home });
  const t = offline.store.create({ projectId: 'p1', title: 'Made before sync', by: 'agent' });
  offline.store.update(t.id, { state: 'doing' });
  assert.equal(offline.store.get(t.id)?.rev, 2);
  const cx = fakeConvex();
  // Convex's list never comes, as before the first one lands.
  const quiet: TasksSource = { ...cx.source, subscribe: () => () => {} };
  const { store } = make({ home, source: () => quiet });
  store.start();
  await settle();
  assert.equal(cx.rows.get(t.id)?.rev, 1);
  assert.equal(store.get(t.id)?.rev, 1, "Convex's rev");
  store.update(t.id, { state: 'done' });
  await settle();
  await store.flush();
  assert.equal(cx.rows.get(t.id)?.state, 'done', 'the change went through');
  store.stop();
});

test('a first upload that failed part way, retried, keeps a change made between', async () => {
  const home = tmpDir();
  const offline = make({ home });
  const ids = Array.from({ length: 51 }, (_, i) => offline.store.create({ projectId: 'p1', title: `Task ${i}`, by: 'agent' }).id);
  const cx = fakeConvex();
  let calls = 0;
  let changeMeanwhile = () => {};
  const flaky: TasksSource = {
    ...cx.source,
    post: async (...args) => {
      calls++;
      if (calls === 2) {
        changeMeanwhile();
        throw new Error('offline');
      }
      return cx.source.post(...args);
    },
  };
  const { store } = make({ home, source: () => flaky });
  changeMeanwhile = () => void store.update(ids[0]!, { state: 'doing' });
  store.start();
  await settle();
  assert.equal(cx.rows.get(ids[0]!)?.state, 'todo', 'up in the first part');
  assert.equal(cx.rows.has(ids[50]!), false, 'the second part failed');
  // The 30-second tick tries again.
  (store as unknown as { connect(): void }).connect();
  await settle();
  await store.flush();
  await settle();
  assert.equal(cx.rows.get(ids[50]!)?.title, 'Task 50');
  assert.equal(cx.rows.get(ids[0]!)?.state, 'doing', 'the change made between went up');
  assert.equal(store.get(ids[0]!)?.state, 'doing');
  store.stop();
});

test('a first upload that failed part way keeps a change made before a restart and the retry', async () => {
  const home = tmpDir();
  const offline = make({ home });
  const ids = Array.from({ length: 51 }, (_, i) => offline.store.create({ projectId: 'p1', title: `Task ${i}`, by: 'agent' }).id);
  const cx = fakeConvex();
  let calls = 0;
  const flaky: TasksSource = {
    ...cx.source,
    post: async (...args) => {
      if (++calls === 2) throw new Error('offline');
      return cx.source.post(...args);
    },
  };
  const first = make({ home, source: () => flaky });
  first.store.start();
  await settle();
  assert.equal(cx.rows.has(ids[50]!), false, 'the second part failed');
  first.store.update(ids[0]!, { state: 'doing' });
  first.store.stop();
  // A restart, then the retry.
  const again = make({ home, source: () => cx.source });
  again.store.start();
  await settle();
  await again.store.flush();
  await settle();
  assert.equal(cx.rows.get(ids[50]!)?.title, 'Task 50');
  assert.equal(cx.rows.get(ids[0]!)?.state, 'doing', 'the change made before the restart went up');
  assert.equal(again.store.get(ids[0]!)?.state, 'doing');
  again.store.stop();
});

test('two first uploads at once (the tick came round) are one', async () => {
  const home = tmpDir();
  const offline = make({ home });
  offline.store.create({ projectId: 'p1', title: 'Made before sync', by: 'agent' });
  const cx = fakeConvex();
  const slow = slowly(cx);
  slow.hold();
  const { store } = make({ home, source: () => slow.source });
  store.start();
  (store as unknown as { connect(): void }).connect();
  await settle();
  slow.go();
  await settle();
  assert.equal(cx.calls.filter((c) => c.adopt).length, 1);
  store.stop();
});

test("a task edited before the first upload, with no pending mark, is adopted, so it never overwrites Convex's copy", async () => {
  const home = tmpDir();
  const offline = make({ home });
  const t = offline.store.create({ projectId: 'p1', title: 'Shared', by: 'agent' });
  // A tasks.json from before pending was kept: the task, no mark.
  const file = path.join(home, 'tasks.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...json, pending: [] }));
  const cx = fakeConvex();
  // Another copy of the data dir put it up already, at the same rev.
  cx.rows.set(t.id, { ...t, title: 'Convex copy', rev: 1 });
  const before = make({ home });
  before.store.update(t.id, { title: 'Local edit' });
  const { store } = make({ home, source: () => cx.source });
  store.start();
  await settle();
  await store.flush();
  assert.equal(cx.rows.get(t.id)?.title, 'Convex copy', 'adopting never overwrites');
  store.stop();
});

test("a change made while the first upload is on its way never overwrites a copy Convex had", async () => {
  const home = tmpDir();
  const offline = make({ home });
  const t = offline.store.create({ projectId: 'p1', title: 'Shared', by: 'agent' });
  const file = path.join(home, 'tasks.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...json, pending: [] }));
  const cx = fakeConvex();
  cx.rows.set(t.id, { ...t, title: 'Convex copy', rev: 1 });
  const slow = slowly(cx);
  slow.hold();
  const { store } = make({ home, source: () => slow.source });
  store.start();
  await settle();
  store.update(t.id, { title: 'Local edit' });
  slow.go();
  await settle();
  await store.flush();
  assert.equal(cx.rows.get(t.id)?.title, 'Convex copy', 'adopting never overwrites');
  assert.equal(store.get(t.id)?.title, 'Convex copy');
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

test('a thread finishing on a runner that is handing over changes tasks on the new one', async () => {
  const primary = make();
  const old = make();
  const mine = old.store.create({ projectId: 'p1', title: 'Made before the handover', by: 'agent' });
  old.store.freeze();
  const theirs = primary.store.create({ projectId: 'p1', title: 'On the new runner', by: 'agent' });
  // Not yet connected to the new runner: try again shortly.
  let link: { call: <T>(method: string, params?: Record<string, unknown>) => Promise<T> } | undefined;
  const tasks = taskRouter(old.store, () => link, { draining: () => true });
  // Reads use this runner's last copy meanwhile.
  await assert.rejects(tasks.create({ projectId: 'p1', title: 'Too soon', by: 'agent' }), /starting its new runner/);
  assert.deepEqual((await tasks.list({ projectId: 'p1' })).map((t) => t.id), [mine.id]);
  // Connected: the calls go across as drain.tasks, the maker kept.
  const methods = drainTaskMethods(primary.store);
  const wire = <T>(v: unknown): T => JSON.parse(JSON.stringify(v)) as T;
  link = { call: async <T>(method: string, params: Record<string, unknown> = {}) => wire<T>(await methods[method](wire(params))) };
  assert.deepEqual((await tasks.list({ projectId: 'p1' })).map((t) => t.id), [theirs.id]);
  assert.equal((await tasks.find('#1', 'p1'))?.id, theirs.id);
  assert.equal((await tasks.find(theirs.id))?.id, theirs.id);
  assert.equal(await tasks.find('#9', 'p1'), undefined);
  assert.equal((await tasks.list()).length, 1);
  const made = await tasks.create({ projectId: 'p1', title: 'Added late', by: 'agent', threadId: 'th1' });
  assert.equal(primary.store.get(made.id)?.by, 'agent');
  assert.equal((await tasks.update(theirs.id, { state: 'dropped' })).state, 'dropped');
  assert.equal(primary.store.get(theirs.id)?.state, 'dropped');
  // The old copy is left alone, and still refuses a direct write.
  assert.equal(old.store.get(mine.id)?.title, 'Made before the handover');
  assert.throws(() => old.store.update(mine.id, { state: 'done' }), /handing over/);
  // A rollback to an older release as the new runner.
  link = { call: async () => { throw new RpcError(ErrorCode.methodNotFound, 'Unknown method drain.tasks'); } };
  await assert.rejects(tasks.update(theirs.id, { state: 'todo' }), /older release/);
  // Or still starting: reads use the old copy, changes wait.
  link = { call: async () => { throw new RpcError(ErrorCode.busy, 'starting'); } };
  assert.deepEqual((await tasks.list({ projectId: 'p1' })).map((t) => t.id), [mine.id]);
  await assert.rejects(tasks.update(theirs.id, { state: 'todo' }), /starting/);
  assert.equal((await tasks.find('#1', 'p1'))?.id, mine.id);
  // Not draining: this runner's own store.
  const here = taskRouter(primary.store, () => undefined, { draining: () => false });
  assert.equal((await here.find('#1', 'p1'))?.id, theirs.id);
});

test('drain.tasks reads its arguments as the tools would, and the maker is always the agent', () => {
  const { store } = make();
  const m = drainTaskMethods(store)['drain.tasks'];
  assert.throws(() => m({ op: 'create', args: [{ projectId: 'p1', title: 'x', state: 'invalid' }] }), /state must be one of/);
  assert.throws(() => m({ op: 'constructor', args: [] }), /has no constructor/);
  assert.throws(() => m({ op: 'heard', args: [[]] }), /has no heard/);
  const made = (m({ op: 'create', args: [{ projectId: 'p1', title: 'Forged', by: 'you' }] }) as { result: ProjectTask }).result;
  assert.equal(made.by, 'agent');
  assert.throws(() => m({ op: 'update', args: [made.id, { type: 'bug' }] }), /type must be one of/);
  assert.equal((m({ op: 'find', args: ['#9', 'p1'] }) as { result: unknown }).result, null);
  // The store itself refuses what Convex would, whoever calls it.
  assert.throws(() => store.create({ projectId: 'p1', title: 'x', state: 'nope' as never, by: 'agent' }), /state must be one of/);
  assert.throws(() => store.create({ projectId: 'p1', title: 'x', by: 'robot' as never }), /by must be one of/);
  assert.throws(() => store.create({ projectId: 'p1', title: 'x', by: undefined as never }), /by must be one of/);
  assert.throws(() => store.create({ projectId: 'p1', title: 'x', by: 'agent', owner: { kind: 'person' } as never }), /needs a name/);
});

// Daybreak 231 (the fix's reviews): Convex answering `full` keeps the task
// here and sends it again later, rather than losing it to the next update.
test("a task Convex has no room for stays here and goes up once there's room", async () => {
  const cx = fakeConvex();
  let full = true;
  const post = cx.source.post;
  cx.source.post = async (kind, fn, args) => {
    const a = args as unknown as Put;
    if (full && !a.adopt) return a.tasks.map(({ task }) => ({ id: task.id, full: true }));
    return post(kind, fn, args);
  };
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  const t = store.create({ projectId: 'p1', title: 'No room yet', by: 'agent' });
  await settle();
  const calls = cx.calls.length;
  cx.notify();
  await settle();
  assert.equal(store.get(t.id)?.title, 'No room yet', 'kept through an update from Convex');
  assert.equal(cx.calls.length, calls, 'not sent again straight away');
  full = false;
  await store.flush();
  await settle();
  assert.equal(cx.rows.get(t.id)?.title, 'No room yet');
  store.stop();
});

test('tasks store, validate, format and clear list, priority, kind and links', () => {
  const { store } = make();
  const methods = taskMethods(store);
  const made = (methods['tasks.create']({
    projectId: 'p1',
    title: 'Linear task board',
    list: '  Milestone   2 ',
    priority: 'high',
    kind: 'feature',
    links: [{ title: 'Spec', url: 'https://example.com/spec' }],
  }) as { task: ProjectTask }).task;
  assert.equal(made.list, 'Milestone 2');
  assert.equal(made.priority, 'high');
  assert.equal(made.kind, 'feature');
  assert.deepEqual(made.links, [{ title: 'Spec', url: 'https://example.com/spec' }]);
  assert.match(taskLines(store.list({ projectId: 'p1' }), 'Threadbear'), /#1 Linear task board \(feature · Milestone 2 · high · todo\)/);

  const cleared = (methods['tasks.update']({
    taskId: made.id,
    list: null,
    priority: null,
    kind: null,
    links: null,
  }) as { task: ProjectTask }).task;
  assert.equal(cleared.list, undefined);
  assert.equal(cleared.priority, undefined);
  assert.equal(cleared.kind, undefined);
  assert.equal(cleared.links, undefined);

  assert.throws(() => methods['tasks.create']({ projectId: 'p1', title: 'Bad list', list: 'x'.repeat(41) }), /40 characters/);
  assert.throws(() => methods['tasks.create']({ projectId: 'p1', title: 'Bad pri', priority: 'p0' }), /priority must be one of/);
  assert.throws(() => methods['tasks.create']({ projectId: 'p1', title: 'Bad kind', kind: 'epic' }), /kind must be one of/);
  assert.throws(() => methods['tasks.create']({ projectId: 'p1', title: 'Bad link', links: [{ url: 'javascript:alert(1)' }] }), /http\(s\) url/);
});

test('against a backend before API 131, task metadata stays local and is stripped from Convex writes', async () => {
  const cx = fakeConvex();
  const oldSource: TasksSource = { ...cx.source, apiVersion: 130 };
  const { store } = make({ source: () => oldSource });
  store.start();
  await settle();
  const t = store.create({
    projectId: 'p1',
    title: 'Legacy sync',
    list: 'Backlog',
    priority: 'urgent',
    kind: 'bug',
    links: [{ url: 'https://example.com/1' }],
    by: 'you',
  });
  await settle();
  const uploaded = cx.rows.get(t.id)!;
  assert.equal(uploaded.title, 'Legacy sync');
  assert.equal(uploaded.list, undefined);
  assert.equal(uploaded.priority, undefined);
  assert.equal(uploaded.kind, undefined);
  assert.equal(uploaded.links, undefined);
  // Convex snapshot without metadata still preserves local metadata while backend < 130.
  cx.notify();
  await settle();
  assert.equal(store.get(t.id)?.list, 'Backlog');
  assert.equal(store.get(t.id)?.priority, 'urgent');
  assert.equal(store.get(t.id)?.kind, 'bug');
  assert.deepEqual(store.get(t.id)?.links, [{ url: 'https://example.com/1' }]);
  store.stop();
});

test("parents that go round in a loop (written elsewhere) are refused, not walked for ever", async () => {
  const cx = fakeConvex();
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  const a = store.create({ projectId: 'p1', title: 'A', by: 'agent' });
  const b = store.create({ projectId: 'p1', title: 'B', by: 'agent' });
  await settle();
  cx.rows.set(a.id, { ...cx.rows.get(a.id)!, parentId: b.id, rev: 9 });
  cx.rows.set(b.id, { ...cx.rows.get(b.id)!, parentId: a.id, rev: 9 });
  cx.notify();
  await settle();
  assert.throws(() => store.create({ projectId: 'p1', title: 'C', by: 'agent', parentId: a.id }), /loop/);
  assert.doesNotThrow(() => store.update(a.id, { state: 'dropped' }));
  store.stop();
});

test("a write past what Convex keeps of a runner's tasks is refused here, so the agent hears", async () => {
  const { store } = make();
  const big = 'x'.repeat(1_900);
  assert.throws(() => {
    for (let i = 0; i < 4_000; i++) store.create({ projectId: 'p1', title: `T${i}`, details: big, by: 'agent' });
  }, /MB in all/);
});

test("over the byte cap (rows from elsewhere), a write that shrinks still goes and one that grows doesn't", async () => {
  const cx = fakeConvex();
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  const first = store.create({ projectId: 'p1', title: 'Seed', by: 'agent' });
  await settle();
  const seed = cx.rows.get(first.id)!;
  for (let i = 0; i < 400; i++) cx.rows.set(`t_big${String(i).padStart(5, '0')}`, { ...seed, id: `t_big${String(i).padStart(5, '0')}`, number: i + 2, details: 'd'.repeat(1990), options: Array.from({ length: 8 }, () => ({ label: 'l'.repeat(240), does: 'x'.repeat(1000) })) });
  cx.notify();
  await settle();
  assert.throws(() => store.update('t_big00000', { details: 'd'.repeat(2000) }), /MB in all/);
  assert.doesNotThrow(() => store.update('t_big00001', { details: null }));
  assert.throws(() => store.create({ projectId: 'p1', title: 'One more', by: 'agent', details: 'x' }), /MB in all/);
  store.stop();
});

test("dropping a task whose subtask would go over a task's size once closed is refused, not left to stall the queue", () => {
  const { store } = make();
  const parent = store.create({ projectId: 'p1', title: 'Parent', by: 'agent' });
  const opts = Array.from({ length: 8 }, () => ({ label: '漢'.repeat(240), does: '漢'.repeat(640) }));
  const child = store.create({ projectId: 'p1', title: 'Child', by: 'agent', parentId: parent.id, options: opts });
  const size = () => Buffer.byteLength(JSON.stringify(store.get(child.id)));
  // Filled to just under a task's 24 KB (the edit's own rev and updatedAt included).
  store.update(child.id, { details: '漢'.repeat(Math.floor((24 * 1024 - 20 - size()) / 3)) });
  assert.ok(size() > 24 * 1024 - 30 && size() <= 24 * 1024, `child is ${size()} bytes`);
  assert.throws(() => store.update(parent.id, { state: 'dropped' }), /bytes in all/);
  assert.equal(store.get(parent.id)!.state, 'todo', 'nothing changed');
});
