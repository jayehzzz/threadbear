import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { ProjectTaskStore, SINCE_OVERLAP_MS, answerParseView, drainTaskMethods, taskMethods, type ProjectTask, type TasksSource } from '../../src/project-tasks-store.ts';
import { taskRouter } from '../../src/handover.ts';
import { ErrorCode, RpcError } from '../../src/protocol.ts';
import { taskLines } from '../../src/threadbear-mcp.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import type { Notification } from '../../src/runner.ts';
import { fillTask, tagExamples, weekendDue } from '../../src/task-autofill.ts';
import { askAboutTask, buildTaskAskPrompt, mergeChanges, TASK_ASK_SYSTEM, type TaskAskDeps } from '../../src/task-ask.ts';
import { taskBadge, taskBadges, dueDay, needsYouOf, statusOf, threadLive, type ThreadLive } from '../../src/task-badge.ts';
import { matchesView, readMatchView, type Shown, type ShownStatus, type ViewClock } from '../../src/task-view-match.ts';
import { buildViewSystem, listViewLists, parseView, readCurrentView, readViewAnswer, viewContext, type ViewParseDeps } from '../../src/task-views.ts';

// docs/protocol/projects.md, "Tasks".

type Put = { tasks: { task: ProjectTask; baseRev?: number }[]; adopt?: boolean };

// A stand-in for Convex's projectTasks table, with putProjectTasks' rev rule
// and, from API 160, each row's write time for sync:projectTasksSince.
function fakeConvex(opts: { apiVersion?: number; page?: number; wholeTruncated?: boolean } = {}) {
  const rows = new Map<string, ProjectTask>();
  const changed = new Map<string, number>();
  let now = 1_000_000;
  // Twice the runner's overlap apart unless said, so it holds one write.
  const stamp = (id: string, at?: number) => changed.set(id, at ?? (now += 2 * SINCE_OVERLAP_MS));
  type Listener = { fn: string; args: Record<string, unknown>; onUpdate: (v: unknown) => void; onError: (e: Error) => void };
  const listeners: Listener[] = [];
  // Every subscription made, live or not, for answers and errors arriving late.
  const every: Listener[] = [];
  const calls: Put[] = [];
  const deletes: string[][] = [];
  // What the runner asked from (`since`), and how many tasks each answer held.
  const asked: (number | undefined)[] = [];
  const answered: number[] = [];
  const subscribed: string[] = [];
  let failing = false;
  const answer = (l: Listener) => {
    if (l.fn !== 'sync:projectTasksSince') return [...rows.values()];
    const since = l.args.since as number | undefined;
    const time = (id: string) => changed.get(id) ?? -Infinity;
    const all = [...rows.values()].filter((t) => since === undefined || time(t.id) >= since).sort((a, b) => time(a.id) - time(b.id));
    // Bounded as takeBounded bounds it; a whole read never says more.
    const more = since !== undefined && opts.page !== undefined && all.length > opts.page;
    const tasks = more ? all.slice(0, opts.page) : all;
    const times = tasks.map((t) => changed.get(t.id)).filter((x): x is number => x !== undefined);
    answered.push(tasks.length);
    // wholeTruncated: a whole read that stopped at its bounds (the main key's thousands).
    const cut = more || (since === undefined && opts.wholeTruncated === true);
    return { tasks, ...(times.length ? { newest: Math.max(...times) } : {}), ...(cut ? { more: true } : {}) };
  };
  // Deaf: nothing reaches the runner (asleep, a dead socket) until it hears
  // again, when every live query answers as it stands, as on a reconnect.
  let deaf = false;
  const notify = () => deaf || [...listeners].forEach((l) => l.onUpdate(answer(l)));
  const source: TasksSource = {
    key: 'k',
    runnerId: 'r',
    ...(opts.apiVersion ? { apiVersion: opts.apiVersion } : {}),
    post: async (_kind, fn, args) => {
      if (fn === 'sync:deleteProjectTasks') {
        if (failing) throw new Error('offline');
        const ids = (args as unknown as { ids: string[] }).ids;
        deletes.push(ids);
        for (const id of ids) (rows.delete(id), changed.delete(id));
        queueMicrotask(notify);
        return ids;
      }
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
          stamp(task.id);
          out.push({ id: task.id, rev });
        }
      }
      queueMicrotask(notify);
      return out;
    },
    subscribe: (fn, args, onUpdate, onError) => {
      const l: Listener = { fn, args, onUpdate, onError };
      listeners.push(l);
      every.push(l);
      subscribed.push(fn);
      if (fn === 'sync:projectTasksSince') asked.push(args.since as number | undefined);
      queueMicrotask(() => !deaf && listeners.includes(l) && onUpdate(answer(l)));
      return () => {
        const i = listeners.indexOf(l);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
  // A write made elsewhere (the phone), at Convex's time `at` if given.
  const write = (task: ProjectTask, at?: number) => {
    rows.set(task.id, task);
    stamp(task.id, at);
  };
  // Where each live since query asks from.
  const live = () => listeners.filter((l) => l.fn === 'sync:projectTasksSince').map((l) => l.args.since as number | undefined);
  const hearing = (on: boolean) => {
    deaf = !on;
    notify();
  };
  return { rows, changed, calls, deletes, source, notify, write, answer, asked, answered, subscribed, listeners, every, live, hearing, fail: (f: boolean) => (failing = f) };
}

function make(opts: { source?: () => TasksSource | undefined; home?: string; on?: boolean; workspace?: boolean } = {}) {
  const sent: Notification[] = [];
  const clock = new FakeClock();
  const home = opts.home ?? tmpDir();
  const store = new ProjectTaskStore({
    home,
    clock,
    log: nullLogger,
    on: () => opts.on !== false,
    workspace: () => opts.workspace === true,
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

test('on a backend of 160 the runner reads every task once, then only the ones that changed', async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { store, clock } = make({ source: () => cx.source });
  store.start();
  await settle();
  const made = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'].map((title) => store.create({ projectId: 'p1', title, by: 'agent' }));
  const [a, b] = made;
  const c = made.at(-1);
  await settle();
  await store.flush();
  await settle();
  assert.equal(cx.asked[0], undefined, 'every task first');
  assert.ok(!cx.subscribed.includes('sync:projectTasks'));
  // Asked from just past the newest write it heard.
  assert.equal(cx.asked.at(-1), cx.changed.get(c!.id)! + 1);
  // The phone ticks one off: heard, and the rest stay.
  const answersBefore = cx.answered.length;
  cx.write({ ...cx.rows.get(b!.id)!, state: 'done', closedAt: new Date().toISOString(), rev: cx.rows.get(b!.id)!.rev + 1 });
  cx.notify();
  await settle();
  assert.equal(store.get(b!.id)?.state, 'done');
  assert.deepEqual(store.list({ projectId: 'p1' }).map((t) => t.id).sort(), made.map((t) => t.id).sort());
  // Read by the ask already live, then on from just past it.
  assert.deepEqual(cx.live(), [cx.changed.get(b!.id)! + 1]);
  // A while later, read once more from before what it heard, then closed.
  await movedOn(clock);
  assert.deepEqual(cx.live(), [cx.changed.get(b!.id)! + 1]);
  // Every answer since held that task and at most the newest one already
  // heard (inside the overlap), not the whole list of six.
  assert.ok(cx.answered.slice(answersBefore).every((n) => n <= 2), String(cx.answered.slice(answersBefore)));
  // One deleted here isn't brought back by a later answer.
  store.remove(a!.id);
  await settle();
  // A change on its own is one read of its row.
  const oneChange = cx.answered.length;
  cx.write({ ...cx.rows.get(c!.id)!, title: 'Three, renamed', rev: cx.rows.get(c!.id)!.rev + 1 });
  cx.notify();
  await settle();
  await movedOn(clock);
  assert.deepEqual(cx.answered.slice(oneChange), [1, 0, 1], 'its row, nothing from past it, and its row once more a while later');
  assert.equal(store.get(a!.id), undefined);
  assert.equal(store.get(c!.id)?.title, 'Three, renamed');
  assert.equal(cx.listeners.length, 1, 'one live query at a time');
  store.stop();
  assert.equal(cx.listeners.length, 0);
});

test('a write that started before one the runner heard, and landed after it, is still heard', async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { store, clock } = make({ source: () => cx.source });
  store.start();
  const a = store.create({ projectId: 'p1', title: 'One', by: 'agent' });
  const b = store.create({ projectId: 'p1', title: 'Two', by: 'agent' });
  await settle();
  await store.flush();
  await settle();
  cx.write({ ...cx.rows.get(b.id)!, title: 'Two, later', rev: cx.rows.get(b.id)!.rev + 1 });
  cx.notify();
  await settle();
  // Its time is five seconds before the newest heard.
  cx.write({ ...cx.rows.get(a.id)!, title: 'One, landed late', rev: cx.rows.get(a.id)!.rev + 1 }, cx.changed.get(b.id)! - 5_000);
  cx.notify();
  await settle();
  // The live ask is past it; the read a while after hearing b is not.
  await movedOn(clock);
  assert.equal(store.get(a.id)?.title, 'One, landed late');
  assert.equal(store.get(b.id)?.title, 'Two, later');
  store.stop();
});

test('until a task in Convex has a write time (rows from before 160), the runner keeps reading the whole list', async () => {
  const offline = make();
  const old = offline.store.create({ projectId: 'p1', title: 'From before', by: 'agent' });
  const cx = fakeConvex({ apiVersion: 160 });
  cx.rows.set(old.id, old);
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  assert.equal(store.get(old.id)?.title, 'From before');
  assert.deepEqual(cx.asked, [undefined]);
  // The first write anywhere gives it a time to go on from.
  cx.write({ ...old, title: 'Written since', rev: old.rev + 1 });
  cx.notify();
  await settle();
  assert.equal(store.get(old.id)?.title, 'Written since');
  assert.equal(cx.asked.at(-1), cx.changed.get(old.id)! + 1);
  store.stop();
});

test('against a backend before 160 the runner follows the whole list, as before', async () => {
  const cx = fakeConvex({ apiVersion: 159 });
  const { store } = make({ source: () => cx.source });
  store.start();
  const t = store.create({ projectId: 'p1', title: 'One', by: 'agent' });
  await settle();
  await store.flush();
  cx.write({ ...cx.rows.get(t.id)!, state: 'done', rev: cx.rows.get(t.id)!.rev + 1 });
  cx.notify();
  await settle();
  assert.equal(store.get(t.id)?.state, 'done');
  assert.deepEqual([...new Set(cx.subscribed)], ['sync:projectTasks']);
  store.stop();
});

// Long enough for the follow to move past every write it has heard.
async function movedOn(clock: FakeClock) {
  for (let i = 0; i < 3; i++) {
    clock.advance(SINCE_OVERLAP_MS);
    await settle();
  }
}

// Following what changed, with a store that has made `n` tasks and heard them back.
async function following(cx: ReturnType<typeof fakeConvex>, n = 2, opts: { source?: TasksSource } = {}) {
  const made = make({ source: () => opts.source ?? cx.source });
  made.store.start();
  const tasks = Array.from({ length: n }, (_, i) => made.store.create({ projectId: 'p1', title: `Task ${i + 1}`, by: 'agent' }));
  await settle();
  await made.store.flush();
  await settle();
  return { ...made, tasks };
}
const bumped = (cx: ReturnType<typeof fakeConvex>, id: string, change: Partial<ProjectTask>) => ({ ...cx.rows.get(id)!, ...change, rev: cx.rows.get(id)!.rev + 1 });

test('a write that lands while the runner hears nothing (asleep) is heard once it hears again, however long that took', async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { store, clock, tasks: [a, b] } = await following(cx);
  cx.write(bumped(cx, b!.id, { title: 'Two, later' }));
  cx.notify();
  await settle();
  // Deaf: a write stamped before b lands, unheard, and the wait runs out.
  cx.hearing(false);
  cx.write(bumped(cx, a!.id, { title: 'One, landed late' }), cx.changed.get(b!.id)! - 1);
  await movedOn(clock);
  cx.hearing(true);
  await settle();
  assert.equal(store.get(a!.id)?.title, 'One, landed late');
  store.stop();
});

test("a task deleted here isn't brought back by an answer that was on its way before Convex deleted it", async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { store, tasks: [a, b] } = await following(cx);
  // What the live query held just before the delete, arriving after it.
  const stale = cx.answer(cx.listeners.at(-1)!);
  store.remove(a!.id);
  await settle();
  assert.deepEqual(cx.deletes, [[a!.id]]);
  cx.listeners.at(-1)!.onUpdate({ ...(stale as object), tasks: [cx.rows.get(b!.id) ?? b, { ...a!, rev: 9 }] });
  await settle();
  assert.equal(store.get(a!.id), undefined);
  cx.write(bumped(cx, b!.id, { title: 'Two, renamed' }));
  cx.notify();
  await settle();
  assert.equal(store.get(a!.id), undefined, 'and later answers, which never mention it, leave it gone');
  assert.equal(store.get(b!.id)?.title, 'Two, renamed');
  store.stop();
});

test("the phone's change heard while this runner's own change was on its way is taken once that lands, after the follow moved past it", async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  // Once armed, the next write lands in Convex but its answer waits.
  let armed = false;
  let hold: (() => void) | undefined;
  const slow: TasksSource = {
    ...cx.source,
    post: async (kind, fn, args) => {
      const out = await cx.source.post(kind, fn, args);
      if (armed && fn === 'sync:putProjectTasks') {
        armed = false;
        await new Promise<void>((r) => (hold = r));
      }
      return out;
    },
  };
  const { store, clock, tasks: [a, b] } = await following(cx, 2, { source: slow });
  armed = true;
  const flushed = (store.update(a!.id, { title: 'Mine' }), store.flush());
  await settle();
  assert.equal(cx.rows.get(a!.id)?.title, 'Mine', 'in Convex, its answer not back yet');
  // The phone ticks it off; then a later write moves the follow past both.
  cx.write(bumped(cx, a!.id, { state: 'done' }));
  cx.notify();
  await settle();
  cx.write(bumped(cx, b!.id, { title: 'Later' }));
  cx.notify();
  await settle();
  await movedOn(clock);
  assert.ok(cx.live()[0]! > cx.changed.get(a!.id)!, 'the follow has moved past it');
  hold!();
  await flushed;
  await settle();
  assert.equal(store.get(a!.id)?.state, 'done');
  assert.equal(store.get(a!.id)?.title, 'Mine');
  assert.equal(store.get(a!.id)?.rev, cx.rows.get(a!.id)?.rev);
  store.stop();
});

// A source whose next write, once armed, lands in Convex but answers only when let go.
function slowWrites(cx: ReturnType<typeof fakeConvex>, fnName = 'sync:putProjectTasks') {
  const ctl = { armed: false, release: undefined as (() => void) | undefined };
  const source: TasksSource = {
    ...cx.source,
    post: async (kind, fn, args) => {
      const out = await cx.source.post(kind, fn, args);
      if (ctl.armed && fn === fnName) {
        ctl.armed = false;
        await new Promise<void>((r) => (ctl.release = r));
      }
      return out;
    },
  };
  return { ctl, source };
}

test("Convex's copy of a change that landed, heard while it was on its way, is taken even at the same rev (its secrets scrubbed)", async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { ctl, source } = slowWrites(cx);
  const { store, tasks: [a] } = await following(cx, 1, { source });
  ctl.armed = true;
  const flushed = (store.update(a!.id, { details: 'key hunter2' }), store.flush());
  await settle();
  // Convex keeps it scrubbed, at the rev the write gave it.
  cx.write({ ...cx.rows.get(a!.id)!, details: 'key [redacted]' });
  cx.notify();
  await settle();
  ctl.release!();
  await flushed;
  await settle();
  assert.equal(store.get(a!.id)?.details, 'key [redacted]');
  store.stop();
});

test('a task deleted while its write is on its way stays deleted, here and in Convex, and later writes still go', async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { ctl, source } = slowWrites(cx);
  const { store } = await following(cx, 1, { source });
  ctl.armed = true;
  const b = store.create({ projectId: 'p1', title: 'Short-lived', by: 'agent' });
  const flushed = store.flush();
  await settle();
  assert.ok(cx.rows.has(b.id), 'in Convex, its answer not back yet');
  store.remove(b.id);
  await settle();
  ctl.release!();
  await flushed;
  await settle();
  await settle();
  assert.equal(cx.rows.has(b.id), false, 'deleted in Convex after the write landed');
  assert.equal(store.get(b.id), undefined);
  const c = store.create({ projectId: 'p1', title: 'After', by: 'agent' });
  await store.flush();
  await settle();
  assert.equal(cx.rows.get(c.id)?.title, 'After', 'writes still go');
  store.stop();
});

test('a task deleted while the first upload is on its way is deleted in Convex too, not brought back', async () => {
  const home = tmpDir();
  const offline = make({ home });
  const t = offline.store.create({ projectId: 'p1', title: 'Made offline', by: 'agent' });
  const cx = fakeConvex({ apiVersion: 160 });
  let release: (() => void) | undefined;
  const slow: TasksSource = {
    ...cx.source,
    post: async (kind, fn, args) => {
      const out = await cx.source.post(kind, fn, args);
      if ((args as unknown as Put).adopt === true && !release) await new Promise<void>((r) => (release = r));
      return out;
    },
  };
  const { store } = make({ home, source: () => slow });
  store.start();
  await settle();
  assert.ok(cx.rows.has(t.id), 'uploading');
  store.remove(t.id);
  release!();
  await settle();
  await settle();
  assert.equal(cx.rows.has(t.id), false);
  assert.equal(store.get(t.id), undefined);
  store.stop();
});

// A copy heard while a write was out, at the rev of that write's conflict
// answer: either can be the newer, as a scrub keeps the rev
// (sync:scrubStoredBatch), and the task ends as Convex has it in both orders.
test('a conflict answer newer than the copy heard meanwhile (a scrub between): the scrub, heard next, is kept', async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  // Once armed, the next write waits before it reaches Convex. While paused,
  // live answers wait too: the scrub's own comes after the write's answer.
  let armed = false;
  let go: (() => void) | undefined;
  let paused: (() => void)[] | undefined;
  const late: TasksSource = {
    ...cx.source,
    post: async (kind, fn, args) => {
      if (armed && fn === 'sync:putProjectTasks') {
        armed = false;
        await new Promise<void>((r) => (go = r));
      }
      return cx.source.post(kind, fn, args);
    },
    subscribe: (fn, args, onUpdate, onError) => cx.source.subscribe(fn, args, (v) => (paused ? paused.push(() => onUpdate(v)) : onUpdate(v)), onError),
  };
  const { store, tasks: [a] } = await following(cx, 1, { source: late });
  armed = true;
  const flushed = (store.update(a!.id, { title: 'Mine' }), store.flush());
  await settle();
  // The phone's change, heard while this one waits; then Convex scrubs it, keeping its rev.
  cx.write(bumped(cx, a!.id, { details: 'key hunter2' }));
  cx.notify();
  await settle();
  paused = [];
  cx.write({ ...cx.rows.get(a!.id)!, details: 'key [redacted]' });
  cx.notify();
  go!();
  await flushed;
  await settle();
  const waiting = paused;
  paused = undefined;
  waiting.forEach((f) => f());
  await settle();
  assert.equal(store.get(a!.id)?.details, 'key [redacted]');
  store.stop();
});

test('a conflict answer older than the copy heard meanwhile (a scrub after the refusal, heard first): that copy is kept', async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { ctl, source } = slowWrites(cx);
  const { store, tasks: [a] } = await following(cx, 1, { source });
  // The phone's change, not heard here yet: the write below is refused.
  cx.write(bumped(cx, a!.id, { details: 'key hunter2' }));
  ctl.armed = true;
  const flushed = (store.update(a!.id, { title: 'Mine' }), store.flush());
  await settle();
  assert.ok(ctl.release, 'refused in Convex, its answer not back yet');
  // Convex scrubs it, keeping its rev, and that's heard before the refusal; nothing after.
  cx.write({ ...cx.rows.get(a!.id)!, details: 'key [redacted]' });
  cx.notify();
  await settle();
  ctl.release!();
  await flushed;
  await settle();
  assert.equal(store.get(a!.id)?.details, 'key [redacted]');
  assert.equal(store.get(a!.id)?.rev, cx.rows.get(a!.id)?.rev);
  store.stop();
});

test("more tasks than one whole read holds (the main key's thousands): it stays on the whole list, as before 160", async () => {
  const cx = fakeConvex({ apiVersion: 160, wholeTruncated: true });
  const { store, tasks: [a] } = await following(cx, 2);
  assert.deepEqual([...new Set(cx.asked)], [undefined], 'never on to only what changed');
  cx.write(bumped(cx, a!.id, { title: 'Heard on the whole list' }));
  cx.notify();
  await settle();
  assert.equal(store.get(a!.id)?.title, 'Heard on the whole list');
  assert.deepEqual([...new Set(cx.asked)], [undefined]);
  store.stop();
});

test('more changed than one answer holds: every task again, and twice in a row the whole list from then on', async () => {
  const cx = fakeConvex({ apiVersion: 160, page: 2 });
  const { store, clock } = await following(cx, 1);
  const burst = (n: number) => {
    for (let i = 0; i < n; i++) {
      const t = { ...[...cx.rows.values()][0]!, id: `t_burst${String(cx.rows.size).padStart(4, '0')}`, title: `Burst ${cx.rows.size}`, rev: 1 };
      cx.write(t);
    }
    cx.notify();
  };
  burst(3);
  await settle();
  assert.equal(store.list({ projectId: 'p1' }).length, 4, 'all heard, through a whole read');
  const sinceWhole = cx.asked.lastIndexOf(undefined);
  assert.ok(sinceWhole > 0, 'a whole read after the answer that said more');
  assert.notEqual(cx.asked.at(-1), undefined, 'then on from what that read heard');
  // Long after, once more: the same again.
  clock.advance(10 * SINCE_OVERLAP_MS);
  burst(3);
  await settle();
  assert.notEqual(cx.asked.at(-1), undefined);
  // And straight away again: the whole list from now on.
  burst(3);
  await settle();
  assert.equal(cx.asked.at(-1), undefined);
  const asks = cx.asked.length;
  cx.write(bumped(cx, 't_burst0001', { title: 'Seen on the whole list' }));
  cx.notify();
  await settle();
  assert.equal(store.get('t_burst0001')?.title, 'Seen on the whole list');
  assert.equal(cx.asked.length, asks, 'no more asks');
  assert.equal(store.list({ projectId: 'p1' }).length, 10);
  store.stop();
});

test("an answer or error from a query that's been replaced is ignored", async () => {
  const cx = fakeConvex({ apiVersion: 160 });
  const { store, tasks: [a] } = await following(cx);
  const old = cx.every[0]!;
  assert.ok(!cx.listeners.includes(old), 'the first, whole read, is replaced');
  old.onError(new Error('late'));
  old.onUpdate({ tasks: [] });
  await settle();
  assert.equal(cx.listeners.length, 1, 'still following');
  cx.write(bumped(cx, a!.id, { title: 'Still heard' }));
  cx.notify();
  await settle();
  assert.equal(store.get(a!.id)?.title, 'Still heard');
  store.stop();
});

test('a backend updated to 160 while the runner follows the whole list moves it over on the next tick', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const cx = fakeConvex({ apiVersion: 159 });
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  assert.deepEqual(cx.subscribed, ['sync:projectTasks']);
  cx.source.apiVersion = 160;
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(cx.subscribed.at(-1), 'sync:projectTasksSince');
  assert.equal(cx.listeners.length, 1, 'the whole-list query dropped');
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

test('workspace capture, several projects, local activity and comments survive restart', async () => {
  const { store, home } = make({ workspace: true });
  const rpc = taskMethods(store);
  const { task } = rpc['tasks.create']({ title: 'Record a clip', tags: [' Audio ', 'Audio'] }) as { task: ProjectTask };
  assert.equal(task.projectId, 'unfiled');
  assert.equal(task.list, 'Backlog');
  assert.deepEqual(task.tags, ['Audio']);
  assert.deepEqual(task.threadIds, []);
  store.update(task.id, { projectIds: ['p1', 'p2'], state: 'doing', by: 'agent', agent: { provider: 'claude', model: 'claude-opus-5-5' }, addThread: 'first', comment: 'Test short clips first' });
  assert.equal(store.list({ projectId: 'p2' }).length, 1);
  assert.throws(() => store.update(task.id, { projectIds: ['unknown'] }), /No project/);
  assert.throws(() => store.update(task.id, { comment: '   ' }), /empty/);
  rpc['tasks.update']({ taskId: task.id, comment: 'From phone next' });
  const reopened = make({ home, workspace: true }).store;
  const log = await reopened.activity({ taskId: task.id });
  assert.deepEqual(
    log.items.map((i) => i.kind),
    ['created', 'updated', 'comment', 'comment'],
  );
  assert.match(log.items[1].body, /In progress/);
  // The agent's model rides on its change and comment; Mike's has none.
  assert.deepEqual(log.items.map((i) => i.model), [undefined, 'claude-opus-5-5', 'claude-opus-5-5', undefined]);
  assert.deepEqual(log.items.map((i) => i.provider), [undefined, 'claude', 'claude', undefined]);
  store.update(task.id, { priority: 'high', agent: { provider: 'codex', model: 'gpt-6.2-sol' } });
  assert.equal((await store.activity({ taskId: task.id })).items.at(-1)!.model, undefined, 'only an agent change is named');
  assert.deepEqual(
    (await reopened.activity({ threadId: 'first' })).items.map((i) => i.by),
    ['agent', 'agent'],
  );
  assert.equal(reopened.get(task.id)?.state, 'doing');
  assert.equal(reopened.get(task.id)?.threadIds.length, 1);
  assert.throws(() => taskMethods(make().store)['tasks.create']({ title: 'Off' }), /projectId/);
});

test('a task shows the fields the model is still filling, from its first update until the model answers', async () => {
  const { store, sent } = make({ workspace: true });
  let answer!: () => void;
  const rpc = taskMethods(store, { autoFill: () => new Promise<void>((r) => { answer = r; }) });
  type Shown = ProjectTask & { autoFilling?: string[] };
  const shownIn = (id: string) => sent
    .filter((n) => n.method === 'tasks.updated')
    .map((n) => (n.params as { tasks: Shown[] }).tasks.find((t) => t.id === id)?.autoFilling);
  const { task } = rpc['tasks.create']({ title: 'Rough', details: 'call the bank by friday', autoFields: ['title', 'due', 'priority'] }) as { task: Shown };
  assert.deepEqual(task.autoFilling, ['title', 'due', 'priority'], 'the reply says it is filling');
  assert.deepEqual(shownIn(task.id)[0], ['title', 'due', 'priority'], 'so does the very first update');

  // Mike sets one himself meanwhile: that one stops waiting.
  rpc['tasks.update']({ taskId: task.id, priority: 'low' });
  assert.deepEqual((store.forDisplay(store.get(task.id)!) as Shown).autoFilling, ['title', 'due']);

  answer();
  await settle();
  assert.equal((store.forDisplay(store.get(task.id)!) as Shown).autoFilling, undefined);
  assert.equal(shownIn(task.id).at(-1), undefined, 'an update says it is done');

  // A short line asks for no title, and a failing model still lets go.
  const failing = taskMethods(store, { autoFill: () => Promise.reject(new Error('boom')) });
  const short = failing['tasks.create']({ title: 'Call the bank', autoFields: ['title', 'due'] }) as { task: Shown };
  assert.deepEqual(short.task.autoFilling, ['due']);
  await settle();
  assert.equal((store.forDisplay(store.get(short.task.id)!) as Shown).autoFilling, undefined);

  // Nothing automatic, or no model: nothing shows as filling.
  const none = rpc['tasks.create']({ title: 'Typed', details: 'Typed details' }) as { task: Shown };
  assert.equal(none.task.autoFilling, undefined);
  const noModel = taskMethods(store)['tasks.create']({ title: 'Rough', details: 'by friday', autoFields: ['due'] }) as { task: Shown };
  assert.equal(noModel.task.autoFilling, undefined);
});

test('a task saved with autoFields gets the ones its words give a reason for, and keeps everything else', async () => {
  const { store, home } = make({ workspace: true });
  const said = 'need to fix uploads stalling on flaky wifi in the p1 app, pretty urgent, ideally by tuesday';
  const asked: [ProjectTask, string[]][] = [];
  const rpc = taskMethods(store, { autoFill: (t, f) => asked.push([t, f]) });
  const { task } = rpc['tasks.create']({ title: 'Fix uploads stalling', details: said, projectIds: ['p2'], autoFields: ['title', 'list', 'priority', 'projects', 'tags', 'due', 'kind'] }) as { task: ProjectTask & { autoFilled?: string[] } };
  assert.deepEqual(task.autoFilled, ['projects'], 'a guessed project shows as automatic at once');
  rpc['tasks.create']({ title: 'Short one', autoTitle: true });
  rpc['tasks.create']({ title: 'Typed title', details: 'Typed details' });
  rpc['tasks.create']({ title: 'Call the bank today', autoFields: ['priority', 'due'] });
  assert.deepEqual(asked.map(([t]) => t.title), ['Fix uploads stalling', 'Call the bank today'], 'a short line with only autoTitle, or nothing automatic, asks nothing');
  assert.throws(() => rpc['tasks.create']({ title: 'Bad', autoFields: ['colour'] }), /autoFields/);

  let answer: string | undefined = '```json\n{"title":"Fix uploads stalling on flaky wifi.","list":null,"priority":"high","projects":["p1","nope"],"tags":["Uploads","#wifi","way too long a tag to keep here"],"due":"2026-12-22","kind":"bug"}\n```';
  const systems: string[] = [];
  const prompts: string[] = [];
  const deps = {
    generate: async (p: { prompt: string; system?: string; strong?: boolean }) => {
      assert.equal(p.strong, true, 'Opus fills tasks in');
      prompts.push(p.prompt);
      systems.push(p.system ?? '');
      return answer === undefined ? { ok: false as const, reason: 'no-room' as const, message: 'out' } : { ok: true as const, value: answer, model: 'haiku' };
    },
    find: (id: string) => store.get(id),
    update: (id: string, e: Parameters<typeof store.update>[1]) => store.update(id, e),
    markAutoFilled: (id: string, f: Parameters<typeof store.markAutoFilled>[1]) => store.markAutoFilled(id, f),
    log: nullLogger,
    now: () => Date.parse('2026-12-18T12:00:00'),
    projects: () => [{ id: 'p1', title: 'Uploader' }, { id: 'p2', title: 'Garden' }],
    tags: () => ['uploads'],
  };
  const [first, fields] = asked[0];
  assert.deepEqual(await fillTask(deps, first, fields as never), ['title', 'priority', 'projects', 'tags', 'due', 'kind']);
  assert.match(prompts[0], /stalling on flaky wifi/, 'the model reads what was typed');
  assert.match(prompts[0], /Current projects: p2/);
  assert.match(systems[0], /Today is Friday 2026-12-18/);
  assert.match(systems[0], /p1: Uploader/);
  const filled = store.get(task.id)!;
  assert.equal(filled.title, 'Fix uploads stalling on flaky wifi');
  assert.equal(filled.priority, 'high');
  assert.equal(filled.kind, 'bug');
  assert.equal(filled.due, '2026-12-22');
  assert.deepEqual(filled.projectIds, ['p1'], 'only projects it knows');
  assert.deepEqual(filled.tags, ['uploads', 'wifi'], 'tags trimmed to short plain words');
  assert.equal(filled.list, 'Backlog', 'no reason given, so the list stays');
  assert.equal(filled.details, said, 'the words stay as they were said');
  const shown = store.forDisplay(filled) as { autoFilled?: string[] };
  assert.deepEqual(shown.autoFilled?.sort(), ['due', 'kind', 'priority', 'projects', 'tags']);
  const log = await store.activity({ taskId: task.id });
  assert.equal(log.items.at(-1)?.by, 'librarian');

  // Mike changes one: that one is his, the rest stay automatic, across a restart.
  rpc['tasks.update']({ taskId: task.id, priority: 'low' });
  assert.deepEqual((store.forDisplay(store.get(task.id)!) as { autoFilled?: string[] }).autoFilled?.sort(), ['due', 'kind', 'projects', 'tags']);
  store.stop();
  const again = make({ workspace: true, home }).store;
  assert.deepEqual((again.forDisplay(again.get(task.id)!) as { autoFilled?: string[] }).autoFilled?.sort(), ['due', 'kind', 'projects', 'tags']);

  // Changed while the model thought: Mike's value stays; a past date or an
  // unknown priority is left out.
  const second = rpc['tasks.create']({ title: 'Rough', details: said, autoFields: ['title', 'priority', 'due'] }) as { task: ProjectTask };
  store.update(second.task.id, { title: 'Mine', priority: 'low', by: 'you' });
  answer = '{"title":"Something else","priority":"high","due":"2026-12-01"}';
  assert.equal(await fillTask(deps, second.task, ['title', 'priority', 'due']), undefined);
  assert.equal(store.get(second.task.id)!.title, 'Mine');
  assert.equal(store.get(second.task.id)!.priority, 'low');
  assert.equal(store.get(second.task.id)!.due, undefined);

  // No room, or an answer that isn't JSON: nothing changes.
  const third = rpc['tasks.create']({ title: 'Rough', details: said, autoFields: ['title', 'priority'] }) as { task: ProjectTask };
  answer = undefined;
  assert.equal(await fillTask(deps, third.task, ['title', 'priority']), undefined);
  answer = 'Title: Register for the Acme photo offer';
  assert.equal(await fillTask(deps, third.task, ['title', 'priority']), undefined);
  assert.equal(store.get(third.task.id)!.title, 'Rough');
  assert.equal(store.get(third.task.id)!.priority, undefined);
});

// docs/protocol/projects.md, "Tasks": phone:createTask's autoFields (API 153).
test('a task the phone saved with autoFields is filled in once, as tasks.create fills one, even after the Mac slept', async () => {
  const cx = fakeConvex({ apiVersion: 153 });
  const home = tmpDir();
  const { store, clock } = make({ home, workspace: true, source: () => cx.source });
  const asked: [string, string[]][] = [];
  const answers = new Map<string, () => void>();
  store.setAutoFill((t, f) => {
    asked.push([t.id, f]);
    return new Promise<void>((r) => answers.set(t.id, r));
  });
  type Shown = ProjectTask & { autoFilling?: string[] };
  const filling = (id: string) => (store.forDisplay(store.get(id)!) as Shown).autoFilling;
  const asking = (id: string) => 'autoFill' in cx.rows.get(id)!;
  const ago = (ms: number) => new Date(clock.now() - ms).toISOString();
  const row = (id: string, extra: Record<string, unknown>) => ({ id, number: 1, projectId: 'unfiled', projectIds: [], tags: [], list: 'Backlog', type: 'task', title: 'Call the bank', state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: ago(60_000), updatedAt: ago(60_000), ...extra }) as ProjectTask;
  const said = 'Call the bank about moving the mortgage payment date, by friday, it is urgent';
  cx.rows.set('t_fresh00001', row('t_fresh00001', { title: 'Call the bank about moving the mortgage…', details: said, autoFill: ['title', 'due', 'priority', 'colour'] }));
  // Saved overnight while the Mac slept: filled when it wakes.
  cx.rows.set('t_night00001', row('t_night00001', { title: 'Book the dentist', autoFill: ['due'], createdAt: ago(10 * 3600_000) }));
  // A short line asks for no title, so nothing is left to fill.
  cx.rows.set('t_short00001', row('t_short00001', { autoFill: ['title'] }));
  // Over a week old (an older runner wrote it back): never filled.
  cx.rows.set('t_old0000001', row('t_old0000001', { autoFill: ['due'], createdAt: ago(8 * 24 * 3600_000) }));
  store.start();
  await settle();
  assert.deepEqual(asked, [['t_fresh00001', ['title', 'due', 'priority']], ['t_night00001', ['due']]], 'the new and the overnight one, with the fields this runner knows');
  assert.deepEqual(filling('t_fresh00001'), ['title', 'due', 'priority'], 'shown as filling, as on the Mac');
  assert.equal(filling('t_short00001'), undefined);
  assert.equal('autoFill' in store.get('t_fresh00001')!, false, 'kept off the local copy');
  assert.equal(asking('t_short00001'), false, 'nothing to fill: its row stops asking at once');
  assert.equal(asking('t_old0000001'), true, 'an old row is left alone');
  assert.equal(asking('t_fresh00001'), true, 'left as it is while the model is on it');

  // The next snapshot, still asking, starts nothing new.
  cx.notify();
  await settle();
  assert.equal(asked.length, 2);

  // The model's change goes up without autoFill, so the row stops asking.
  store.update('t_fresh00001', { priority: 'urgent', by: 'librarian' });
  answers.get('t_fresh00001')!();
  await settle();
  await store.flush();
  await settle();
  assert.equal(filling('t_fresh00001'), undefined);
  assert.equal(asking('t_fresh00001'), false);
  assert.equal(cx.rows.get('t_fresh00001')!.priority, 'urgent');
  assert.equal(cx.rows.get('t_fresh00001')!.rev, 2, 'one write, the model\'s');

  // A model that fills nothing: the row stops asking once it answers.
  answers.get('t_night00001')!();
  await settle();
  await store.flush();
  await settle();
  assert.equal(filling('t_night00001'), undefined);
  assert.equal(asking('t_night00001'), false);
  store.stop();

  // After a restart, rows written back still asking (an older runner) are
  // neither filled again nor left asking.
  for (const id of ['t_night00001', 't_short00001']) cx.rows.set(id, { ...cx.rows.get(id)!, autoFill: ['due'] } as ProjectTask);
  const again = make({ home, workspace: true, source: () => cx.source });
  again.store.setAutoFill((t, f) => void asked.push([t.id, f]));
  again.store.start();
  await settle();
  await again.store.flush();
  await settle();
  assert.equal(asked.length, 2);
  assert.equal(asking('t_night00001'), false);
  assert.equal(asking('t_short00001'), false);
  again.store.stop();
});

// docs/protocol/task-workspace.md, "On the phone and the website": a task
// the phone changed (phone:updateTask, API 155) is taken as it comes, and
// what Mike picked there is his, as a change made here would leave it.
test('a task the phone changed is taken as it comes: a field picked there stops being automatic, a new state settles its closing note', async () => {
  const cx = fakeConvex({ apiVersion: 155 });
  const { store, sent } = make({ workspace: true, source: () => cx.source });
  store.start();
  await settle();
  let answer!: () => void;
  const rpc = taskMethods(store, { autoFill: () => new Promise<void>((r) => { answer = r; }) });
  type Shown = ProjectTask & { autoFilled?: string[]; autoFilling?: string[]; closing?: unknown };
  const shown = (id: string) => store.forDisplay(store.get(id)!) as Shown;
  const { task } = rpc['tasks.create']({ projectId: 'p1', title: 'Rough', details: 'call the bank by friday', autoFields: ['title', 'due', 'priority'] }) as { task: Shown };
  store.markAutoFilled(task.id, ['tags', 'kind']);
  // An agent finished it: it waits on the thread's archive.
  store.update(task.id, { state: 'done', by: 'agent', addThread: 'th1' });
  await store.flush();
  await settle();
  assert.deepEqual(shown(task.id).closing, { threadId: 'th1', on: false });
  const puts = cx.calls.length;

  // The phone sets its status, priority and tags, as phone:updateTask writes the row.
  const up = cx.rows.get(task.id)!;
  cx.rows.set(task.id, { ...up, state: 'waiting', priority: 'low', tags: ['Money'], rev: up.rev + 1, updatedAt: new Date().toISOString() });
  cx.notify();
  await settle();
  const now = store.get(task.id)!;
  assert.deepEqual([now.state, now.priority, now.tags, now.rev], ['waiting', 'low', ['Money'], up.rev + 1]);
  assert.deepEqual(shown(task.id).autoFilling, ['title', 'due'], 'the model stops waiting on the one Mike picked');
  assert.deepEqual(shown(task.id).autoFilled, ['kind'], "tags are Mike's now");
  assert.equal(shown(task.id).closing, undefined, 'a state set on the phone settles it');
  assert.deepEqual(store.awaitingTick('th1'), []);
  const update = sent.filter((n) => n.method === 'tasks.updated').at(-1)!.params as { tasks: Shown[] };
  assert.equal(update.tasks.find((t) => t.id === task.id)?.state, 'waiting', 'the app hears it');
  assert.equal(cx.calls.length, puts, 'nothing written back');

  // The same row again changes nothing.
  cx.notify();
  await settle();
  assert.deepEqual(shown(task.id).autoFilled, ['kind']);
  answer();
  await settle();
  assert.equal(shown(task.id).autoFilling, undefined);
  store.stop();
});

test("the small model learns a tag from the tasks that have it, never from a private folder's", async () => {
  const { store } = make({ workspace: true });
  const rpc = taskMethods(store, { autoFill: () => {} });
  const add = (title: string, tags: string[], projectId?: string) => (rpc['tasks.create']({ title, tags, ...(projectId ? { projectId } : {}) }) as { task: ProjectTask }).task;
  add('Sort out the backpack', ['weekend']);
  add('Put up the pegboard wall', ['weekend']);
  const secret = add('Secret plan', ['weekend'], 'p2');
  add('Fix the uploader', ['uploads']);
  const examples = tagExamples(store.list(), (t) => t.projectId === secret.projectId);
  assert.deepEqual(examples.weekend?.sort(), ['Put up the pegboard wall', 'Sort out the backpack']);
  assert.deepEqual(examples.uploads, ['Fix the uploader']);

  const { task } = rpc['tasks.create']({ title: 'Rough', details: 'clean out the garage', autoFields: ['tags'] }) as { task: ProjectTask };
  const systems: string[] = [];
  const deps = {
    generate: async (p: { prompt: string; system?: string }) => (systems.push(p.system ?? ''), { ok: true as const, value: '{"tags":["weekend"]}', model: 'haiku' }),
    find: (id: string) => store.get(id),
    update: (id: string, e: Parameters<typeof store.update>[1]) => store.update(id, e),
    markAutoFilled: (id: string, f: Parameters<typeof store.markAutoFilled>[1]) => store.markAutoFilled(id, f),
    log: nullLogger,
    now: () => Date.parse('2026-12-18T12:00:00'),
    projects: () => [],
    tags: () => ['weekend', 'uploads', 'video'],
    tagExamples: () => examples,
  };
  assert.deepEqual(await fillTask(deps, task, ['tags']), ['tags']);
  assert.match(systems[0], /- weekend: "(Sort out the backpack|Put up the pegboard wall)"; "/);
  assert.match(systems[0], /- video$/m, 'a tag with no tasks to show is still offered');
  assert.doesNotMatch(systems[0], /Secret plan/);
  assert.deepEqual(store.get(task.id)!.tags, ['weekend']);

  // Without examples, the tags as a plain list, as before.
  const { task: plain } = rpc['tasks.create']({ title: 'Rough', details: 'clean out the garage', autoFields: ['tags'] }) as { task: ProjectTask };
  await fillTask({ ...deps, tagExamples: undefined }, plain, ['tags']);
  assert.match(systems[1], /Existing tags: weekend, uploads, video/);
});

// task-autofill.ts, weekendDue: a personal task's date when nothing names one.
test('the fallback due date is the coming weekend, in local time', () => {
  const on = (day: string) => weekendDue(Date.parse(`${day}T12:00:00`));
  for (const day of ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']) assert.equal(on(day), '2026-12-19', `${day} (Mon to Fri) is the Saturday`);
  assert.equal(on('2026-12-19'), '2026-12-20', 'Saturday is the Sunday');
  assert.equal(on('2026-12-20'), '2026-12-26', 'Sunday is the next Saturday');
  assert.equal(on('2026-12-31'), '2027-01-02', 'across a year');
  assert.equal(weekendDue(Date.parse('2026-12-18T23:59:00')), '2026-12-19', 'late in the day is still that day');
  assert.equal(weekendDue(Date.parse('2026-12-19T00:01:00')), '2026-12-20');
});

// runner.json tasks.alwaysDue: every personal task saved with due on
// automatic gets a date, except an idea (Mike, 19 Dec 2026).
test('with alwaysDue, a personal task always gets a due date, but not an idea, and the model failing still gives one', async () => {
  const { store } = make({ workspace: true });
  const rpc = taskMethods(store, { autoFill: () => {} });
  const add = (title: string, extra: Record<string, unknown> = {}) => (rpc['tasks.create']({ title, autoFields: ['list', 'tags', 'due'], ...extra }) as { task: ProjectTask }).task;
  let answer: string | Error | undefined = '{"list":null,"tags":[],"due":null}';
  let on = true;
  const systems: string[] = [];
  const prompts: string[] = [];
  const deps = {
    generate: async (p: { prompt: string; system?: string }) => {
      systems.push(p.system ?? '');
      prompts.push(p.prompt);
      if (answer instanceof Error) throw answer;
      return answer === undefined ? { ok: false as const, reason: 'no-room' as const, message: 'out' } : { ok: true as const, value: answer, model: 'opus' };
    },
    find: (id: string) => store.get(id),
    update: (id: string, e: Parameters<typeof store.update>[1]) => store.update(id, e),
    markAutoFilled: (id: string, f: Parameters<typeof store.markAutoFilled>[1]) => store.markAutoFilled(id, f),
    log: nullLogger,
    // A Friday.
    now: () => Date.parse('2026-12-18T12:00:00'),
    projects: () => [],
    tags: () => [],
    alwaysDue: () => on,
  };
  const due = (t: ProjectTask) => store.get(t.id)!.due;

  // No date in the words: the model is told to give one, and its none
  // becomes the coming Saturday, shown as automatic.
  const chore = add('Clean the gutters');
  assert.deepEqual(await fillTask(deps, chore, ['list', 'tags', 'due']), ['due']);
  assert.match(systems.at(-1)!, /due: always a date/);
  assert.match(systems.at(-1)!, /Never guess, except for due/);
  assert.equal(due(chore), '2026-12-19');
  assert.deepEqual((store.forDisplay(store.get(chore.id)!) as { autoFilled?: string[] }).autoFilled, ['due']);

  // The model's own date wins.
  const reply = add('Reply to Sam');
  answer = '{"due":"2026-12-18"}';
  assert.deepEqual(await fillTask(deps, reply, ['list', 'tags', 'due']), ['due']);
  assert.equal(due(reply), '2026-12-18');

  // A title the model doesn't rewrite is read with the details.
  const both = add('Call the plumber', { details: 'about the leak under the sink' });
  await fillTask(deps, both, ['list', 'tags', 'due']);
  assert.match(prompts.at(-1)!, /Call the plumber\n\nabout the leak/);

  // An idea stays undated: put on Ideas by the model, or there already.
  answer = '{"list":"Ideas","due":null}';
  const idea = add('Maybe learn the banjo');
  assert.deepEqual(await fillTask(deps, idea, ['list', 'tags', 'due']), ['list']);
  assert.equal(store.get(idea.id)!.list, 'Ideas');
  assert.equal(due(idea), undefined);
  answer = '{"due":null}';
  const parked = add('A shed with a green roof', { list: 'Ideas' });
  assert.equal(await fillTask(deps, parked, ['tags', 'due']), undefined);
  assert.equal(due(parked), undefined);

  // The model out of room, unreadable, or throwing: still the fallback.
  for (const failure of [undefined, 'Sure! Saturday sounds good.', new Error('cli crashed')]) {
    answer = failure;
    const t = add('Take the bins out');
    assert.deepEqual(await fillTask(deps, t, ['list', 'tags', 'due']), ['due'], String(failure));
    assert.equal(due(t), '2026-12-19');
  }
  // A day that doesn't exist is no date: the fallback.
  answer = '{"due":"2026-02-30"}';
  const odd = add('Fix the fence');
  await fillTask(deps, odd, ['due']);
  assert.equal(due(odd), '2026-12-19');

  // A date set meanwhile stays, and so does one set when it was saved.
  answer = '{"due":null}';
  const mine = add('Book the van');
  store.update(mine.id, { due: '2027-01-05', by: 'you' });
  assert.equal(await fillTask(deps, mine, ['list', 'tags', 'due']), undefined);
  assert.equal(due(mine), '2027-01-05');
  const picked = add('Pay the window cleaner', { due: '2026-12-22', autoFields: ['list', 'tags'] });
  assert.equal(await fillTask(deps, picked, ['list', 'tags']), undefined);
  assert.equal(due(picked), '2026-12-22');

  // A project's task, or the setting off, keeps the plain rule: no date
  // unless the words name one, and a failed model changes nothing.
  const work = add('Tidy the uploader logs', { projectId: 'p1' });
  assert.equal(await fillTask(deps, work, ['list', 'tags', 'due']), undefined);
  assert.doesNotMatch(systems.at(-1)!, /always a date/);
  assert.equal(due(work), undefined);
  on = false;
  const off = add('Mow the lawn');
  assert.equal(await fillTask(deps, off, ['list', 'tags', 'due']), undefined);
  assert.equal(due(off), undefined);
  answer = new Error('cli crashed');
  await assert.rejects(fillTask(deps, add('Wash the car'), ['due']), /cli crashed/, 'with nothing to fall back on, a throw goes to main.ts as before');
});

test('activity uploads with the change once, even across an offline restart', async () => {
  const cx = fakeConvex();
  cx.source.apiVersion = 141;
  const { store, home } = make({ workspace: true, source: () => cx.source });
  store.start();
  await settle();
  cx.fail(true);
  const t = store.create({ projectId: 'p1', title: 'Test', by: 'agent', threadId: 'th' });
  for (let i = 0; i < 24; i++) store.update(t.id, { comment: 'Note ' + i });
  await settle();
  store.stop();
  cx.fail(false);
  const after = make({ workspace: true, home, source: () => cx.source }).store;
  after.start();
  await settle();
  await after.flush();
  const acts = cx.calls.flatMap((c) => c.tasks.flatMap((t) => (t as { activity?: { id: string }[] }).activity ?? []));
  assert.equal(acts.length, 25);
  assert.equal(new Set(acts.map((a) => a.id)).size, 25);
  assert.equal(cx.rows.get(t.id)?.rev, 2);
  after.stop();
});

test('task references use current project membership and refuse ambiguous numbers', () => {
  const { store } = make({ workspace: true });
  const first = store.create({ projectId: 'p1', title: 'First', by: 'you' });
  const second = store.create({ projectId: 'p2', title: 'Second', by: 'you' });
  store.update(first.id, { projectIds: ['p2'] });
  assert.equal(store.find('#1', 'p1'), undefined);
  assert.throws(() => store.find('#1', 'p2'), /Use its id/);
  assert.equal(store.find(second.id, 'p2')?.title, 'Second');
});

test('unlinking a mistaken task match sticks across restarts and automatic edits', async () => {
  const { store, home } = make({ workspace: true });
  const task = store.create({ projectId: 'p1', title: 'Offline capture', by: 'agent', state: 'doing', threadId: 'wrong' });
  taskMethods(store)['tasks.update']({ taskId: task.id, removeThread: 'wrong' });
  const copy = make({ workspace: true, home }).store;
  assert.deepEqual(copy.get(task.id)?.threadIds, []);
  assert.match((await copy.activity({ taskId: task.id })).items.at(-1)!.body, /Unlinked/);
  assert.throws(() => copy.update(task.id, { by: 'librarian', addThread: 'wrong' }), /unlinked/);
  assert.throws(() => copy.update(task.id, { by: 'agent', addThread: 'wrong', state: 'done' }), /unlinked/);
  assert.equal(copy.get(task.id)?.state, 'doing');
  // It can still say something on it, without linking.
  assert.deepEqual(copy.update(task.id, { by: 'agent', addThread: 'wrong', comment: 'Seen' }).threadIds, []);
  assert.deepEqual(copy.update(task.id, { addThread: 'wrong' }).threadIds, ['wrong']);
});

// 23 Dec 2026: a thread about Earshot noted "Give Josh his pocket money" for
// Mike, was linked for it, and its own question about a phone buzz showed on
// that task as if it were about the pocket money.
test('a thread that only writes a task down or comments is in its history, not linked; one that takes it up is', async () => {
  const { store } = make({ workspace: true });
  const errand = store.create({ projectId: 'p1', title: 'Pocket money', by: 'agent', threadId: 'noter', owner: { kind: 'you' } });
  assert.deepEqual(errand.threadIds, []);
  for (const edit of [{ comment: 'For Sunday' }, { due: '2026-12-27' }, { state: 'todo' as const }]) store.update(errand.id, { ...edit, by: 'agent', addThread: 'noter' });
  assert.deepEqual(store.get(errand.id)!.threadIds, []);
  const log = await store.activity({ threadId: 'noter' });
  assert.deepEqual(log.items.map((i) => i.kind), ['created', 'comment', 'updated']);
  assert.ok(!log.items.some((i) => /[Ll]inked/.test(i.body)));

  for (const state of ['doing', 'waiting', 'done'] as const) {
    const t = store.create({ projectId: 'p1', title: `Work ${state}`, by: 'agent', threadId: 'noter' });
    assert.deepEqual(store.update(t.id, { state, by: 'agent', addThread: 'worker' }).threadIds, ['worker'], state);
  }
  assert.deepEqual(store.create({ projectId: 'p1', title: 'Started now', state: 'doing', by: 'agent', threadId: 'worker' }).threadIds, ['worker']);
  // A subtask is a piece of what the thread is on.
  assert.deepEqual(store.create({ projectId: 'p1', title: 'Step', parentId: errand.id, by: 'agent', threadId: 'worker' }).threadIds, ['worker']);
  // Dropping isn't work on it.
  assert.deepEqual(store.update(store.create({ projectId: 'p1', title: 'Drop me', by: 'agent' }).id, { state: 'dropped', by: 'agent', addThread: 'noter' }).threadIds, []);
  // The user's and the librarian's links are links whatever the state.
  assert.deepEqual(store.update(errand.id, { addThread: 'picked' }).threadIds, ['picked']);
  assert.deepEqual(store.update(errand.id, { by: 'librarian', addThread: 'matched' }).threadIds, ['picked', 'matched']);
  // One already linked stays linked through a later comment.
  assert.deepEqual(store.update(errand.id, { by: 'agent', addThread: 'picked', comment: 'Paid' }).threadIds, ['picked', 'matched']);
});

test('a start unlinks the threads that only wrote a task down before 23 Dec 2026, once, and leaves the rest', () => {
  const { store, home } = make({ workspace: true });
  const noted = store.create({ projectId: 'p1', title: 'Pocket money', by: 'agent' });
  const errand = store.create({ projectId: 'p1', title: 'Offline errand', by: 'agent' });
  const mine = store.create({ projectId: 'p1', title: 'Mine', by: 'you', threadId: 'th1' });
  const started = store.create({ projectId: 'p1', title: 'Started', by: 'agent', state: 'doing', threadId: 'th1' });
  const edited = store.create({ projectId: 'p1', title: 'Edited', by: 'agent' });
  store.update(edited.id, { addThread: 'th1' });
  const step = store.create({ projectId: 'p1', title: 'Step', parentId: mine.id, by: 'agent', threadId: 'th1' });
  const file = path.join(home, 'tasks.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { tasks: ProjectTask[]; pending: unknown[] };
  saved.tasks.find((t) => t.id === noted.id)!.threadIds = ['th1'];
  // One not up yet (made offline, or with no sync) counts too.
  const offline = saved.tasks.find((t) => t.title === 'Offline errand')!;
  offline.threadIds = ['th1'];
  saved.pending = [[offline.id, null]];
  fs.writeFileSync(file, JSON.stringify(saved));
  const links = (s: ProjectTaskStore) => [noted, errand, mine, started, edited, step].map((t) => s.get(t.id)!.threadIds);
  for (let n = 0; n < 2; n++) {
    const again = make({ workspace: true, home }).store;
    again.start();
    again.stop();
    assert.deepEqual(links(again), [[], [], ['th1'], ['th1'], ['th1'], ['th1']]);
    assert.equal(again.get(noted.id)!.rev, 2);
  }
});

// docs/protocol/task-workspace.md, "Closing on the done card".
test("an agent's done on the user's task waits on the thread's done card for their tick, which closes it at once", () => {
  const { store, home, sent } = make({ workspace: true });
  const rpc = taskMethods(store);
  const mine = store.create({ projectId: 'p1', title: 'Release notes page', by: 'you', state: 'doing' });
  const asked = store.create({ projectId: 'p1', title: 'Popup pages', by: 'agent', threadId: 'th1' });
  const sub = store.create({ projectId: 'p1', title: 'Check what changed', parentId: mine.id, by: 'agent', threadId: 'th1' });
  const own = store.create({ projectId: 'p1', title: 'Pick the wording', parentId: mine.id, by: 'you' });
  const done = (id: string, threadId = 'th1') => store.update(id, { state: 'done', by: 'agent', addThread: threadId, comment: 'Shipped.' });
  const closing = (id: string, s = store) => (s.forDisplay(s.get(id)!) as { closing?: unknown }).closing;
  const tick = (id: string, on: boolean) => (rpc['tasks.update']({ taskId: id, closing: on }) as { task: { state: string; closing?: unknown } }).task;
  // Its own subtask closes there and then.
  assert.equal(done(sub.id).state, 'done');
  // The user's, and any top-level task, stay open and linked, unticked.
  for (const t of [mine, asked, own]) {
    const after = done(t.id);
    assert.equal(after.state, t.state);
    assert.ok(after.threadIds.includes('th1'));
  }
  assert.deepEqual(store.awaitingTick('th1').map((t) => t.title), ['Release notes page', 'Popup pages', 'Pick the wording']);
  assert.deepEqual(closing(mine.id), { threadId: 'th1', on: false });
  assert.deepEqual((sent.at(-1)!.params as { tasks: { id: string; closing?: unknown }[] }).tasks.find((t) => t.id === own.id)?.closing, { threadId: 'th1', on: false });
  assert.equal((store.get(mine.id) as { closing?: unknown }).closing, undefined, 'never on the stored task, so never sent to Convex');
  assert.match(store.threadBrief('th1')!, /finished, the user's to tick off/);
  // It keeps the thread in their inbox; a follow-up alone doesn't.
  assert.equal(store.waitingWhy('th1'), 'A task of his is finished here, for him to tick off.');
  assert.equal(store.waitingWhy('th2'), undefined);
  // Their tick closes it there and then, as theirs, with no archive. The row
  // stays, ticked, and an untick opens the task again as it was.
  const ticked = tick(mine.id, true);
  assert.deepEqual([ticked.state, ticked.closing], ['done', { threadId: 'th1', on: true, was: 'doing' }]);
  assert.deepEqual(tick(mine.id, true).closing, ticked.closing, 'a second tick changes nothing');
  assert.equal(store.get(mine.id)!.state, 'done');
  assert.deepEqual(store.doneTasks('th1')!.closes.map((c) => [c.title, c.on]), [['Release notes page', true], ['Popup pages', false], ['Pick the wording', false]]);
  assert.deepEqual(store.awaitingTick('th1').map((t) => t.title), ['Popup pages', 'Pick the wording']);
  assert.deepEqual((sent.at(-1)!.params as { tasks: { id: string; closing?: unknown }[] }).tasks.find((t) => t.id === mine.id)?.closing, { threadId: 'th1', on: true, was: 'doing' });
  assert.deepEqual(closing(mine.id, make({ workspace: true, home }).store), { threadId: 'th1', on: true, was: 'doing' }, 'a ticked row survives a restart');
  const back = tick(mine.id, false);
  assert.deepEqual([back.state, back.closing], ['doing', { threadId: 'th1', on: false }]);
  tick(mine.id, true);
  // An untick of one already unticked changes nothing, and a task that
  // isn't on a card has no row to tick.
  assert.deepEqual(tick(asked.id, false).closing, { threadId: 'th1', on: false });
  assert.throws(() => rpc['tasks.update']({ taskId: sub.id, closing: false }), /isn't waiting on a thread's done card/);
  // An agent saying done again on one they ticked leaves the row, ticked.
  done(mine.id);
  assert.deepEqual(closing(mine.id), { threadId: 'th1', on: true, was: 'doing' });
  // Back to work, said by anyone, takes it off the card, even when the
  // task itself doesn't change. So does opening a ticked one again elsewhere.
  store.update(own.id, { state: 'todo', by: 'agent', addThread: 'th1' });
  assert.equal((sent.at(-1)!.params as { tasks: { id: string; closing?: unknown }[] }).tasks.find((t) => t.id === own.id)?.closing, undefined);
  assert.deepEqual(store.awaitingTick('th1').map((t) => t.title), ['Popup pages']);
  store.update(mine.id, { state: 'todo', by: 'you' });
  assert.equal(closing(mine.id), undefined);
  done(mine.id);
  tick(mine.id, true);
  // It survives a restart. Archiving closes nothing: the ticked one is
  // closed already and its row goes; the unticked one stays open, shelved,
  // so Tasks goes on saying an agent finished it (Mike's pick, 20 Dec 2026)
  // but nothing waits on the thread or shows on its card. That survives a
  // restart too, and a second archive changes nothing.
  const again = make({ workspace: true, home }).store;
  again.forgetClosingWith('th1');
  assert.deepEqual([again.get(mine.id)!.state, again.get(asked.id)!.state], ['done', 'todo']);
  assert.deepEqual(closing(asked.id, again), { threadId: 'th1', on: false, shelved: true });
  assert.equal(closing(mine.id, again), undefined);
  assert.equal(again.waitingWhy('th1'), undefined);
  assert.equal(again.doneTasks('th1'), undefined);
  assert.deepEqual(closing(asked.id, make({ workspace: true, home }).store), { threadId: 'th1', on: false, shelved: true });
  again.forgetClosingWith('th1');
  assert.deepEqual(closing(asked.id, again), { threadId: 'th1', on: false, shelved: true });
  // The phone and the website hear of it from the heartbeat, shelved or
  // not; a ticked one is closed and isn't listed.
  assert.deepEqual(again.agentFinished(), [{ taskId: asked.id, threadId: 'th1' }]);
  // The status they pick, even the one it has, says it isn't finished:
  // from the phone or the website, with the thread it waits on named.
  assert.throws(() => again.settleClosing(asked.id, 'th9'), /isn't waiting on that task/);
  assert.throws(() => again.settleClosing(mine.id, 'th1'), /isn't waiting on that task/);
  assert.equal(again.settleClosing(asked.id, 'th1').state, 'todo');
  assert.equal(closing(asked.id, again), undefined);
  assert.deepEqual(again.agentFinished(), []);
  // A tick that reaches the runner after the archive took the row (they
  // ticked, then archived at once) still closes the task; an untick has
  // nothing to open again.
  assert.equal(again.setClosing(asked.id, true, 'th1').state, 'done');
  assert.equal(closing(asked.id, again), undefined);
  assert.throws(() => again.setClosing(asked.id, false, 'th1'), /isn't waiting on a thread's done card/);
  // A deleted thread takes its notes with it, shelved ones too.
  const lost = again.create({ projectId: 'p1', title: 'Thread went', by: 'you' });
  again.update(lost.id, { state: 'done', by: 'agent', addThread: 'th8' });
  again.forgetClosingWith('th8');
  again.forgetClosingWith('th8', true);
  assert.equal(closing(lost.id, again), undefined);
  // The user closing it themselves settles it too.
  done(asked.id, 'th2');
  store.update(asked.id, { state: 'done' });
  assert.deepEqual(store.awaitingTick('th2'), []);
  assert.equal(store.doneTasks('th2'), undefined);
  // Asked by the user to close it, the agent's done is done: nothing waits
  // on the thread, whether or not one was waiting already.
  const errand = store.create({ projectId: 'p1', title: 'Go into Jaycar', by: 'you' });
  assert.equal(store.update(errand.id, { state: 'done', by: 'agent', addThread: 'th3', userAsked: true }).state, 'done');
  const box = store.create({ projectId: 'p1', title: 'Collect the box', by: 'you' });
  done(box.id, 'th3');
  assert.equal(store.waitingWhy('th3'), 'A task of his is finished here, for him to tick off.');
  assert.equal(store.update(box.id, { state: 'done', by: 'agent', addThread: 'th3', userAsked: true }).state, 'done');
  assert.equal(store.waitingWhy('th3'), undefined);
  assert.equal(store.doneTasks('th3'), undefined);
  // Dropping one of theirs is theirs too: an agent's dropped does nothing
  // (the rest of the edit goes through) unless they asked, and puts no row
  // on a card. Its own subtask it can drop.
  const bike = store.create({ projectId: 'p1', title: 'Fix the bike brakes', by: 'you' });
  const part = store.create({ projectId: 'p1', title: 'Price the pads', parentId: bike.id, by: 'agent', threadId: 'th3' });
  const kept = store.update(bike.id, { state: 'dropped', by: 'agent', addThread: 'th3', priority: 'low' });
  assert.deepEqual([kept.state, kept.priority, store.get(part.id)!.state], ['todo', 'low', 'todo']);
  assert.equal(store.doneTasks('th3'), undefined);
  assert.equal(store.update(part.id, { state: 'dropped', by: 'agent', addThread: 'th3' }).state, 'dropped');
  // Nor its own subtask with one of theirs beneath it, which would go too.
  const stage = store.create({ projectId: 'p1', title: 'Order the parts', parentId: bike.id, by: 'agent', threadId: 'th3' });
  const theirs = store.create({ projectId: 'p1', title: 'Ask Josh which pads', parentId: stage.id, by: 'you' });
  assert.equal(store.update(stage.id, { state: 'dropped', by: 'agent', addThread: 'th3' }).state, 'todo');
  assert.equal(store.get(theirs.id)!.state, 'todo');
  assert.equal(store.update(bike.id, { state: 'dropped', by: 'agent', addThread: 'th3', userAsked: true }).state, 'dropped');
  assert.equal(store.get(theirs.id)!.state, 'dropped');
  // An edit the store refuses leaves the row as it was.
  const big = store.create({ projectId: 'p1', title: 'Write it up', by: 'you' });
  done(big.id, 'th4');
  assert.throws(() => store.update(big.id, { state: 'doing', by: 'you', details: 'x'.repeat(200_000) }));
  assert.deepEqual(closing(big.id), { threadId: 'th4', on: false });
  // A tick saved before 20 Dec 2026 meant "closes when they archive": on a
  // task still open it is an unticked row again.
  const old = make({ workspace: true });
  const early = old.store.create({ projectId: 'p1', title: 'From before', by: 'you' });
  old.store.update(early.id, { state: 'done', by: 'agent', addThread: 'th9' });
  const file = path.join(old.home, 'tasks.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { closing: [string, { on: boolean }][] };
  saved.closing[0][1].on = true;
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual(closing(early.id, make({ workspace: true, home: old.home }).store), { threadId: 'th9', on: false });
  // A kept thread's edit during a handover (drain.tasks) carries the old
  // runner's check of their words.
  const drain = drainTaskMethods(store)['drain.tasks'];
  const handed = store.create({ projectId: 'p1', title: 'Hand it over', by: 'you' });
  assert.equal((drain({ op: 'update', args: [handed.id, { state: 'done' }] }) as { result: ProjectTask }).result.state, 'todo');
  assert.equal((drain({ op: 'update', args: [handed.id, { state: 'done', userAsked: true }] }) as { result: ProjectTask }).result.state, 'done');
  // With Tasks off done is done.
  const plain = make({}).store;
  const t = plain.create({ projectId: 'p1', title: 'Old way', by: 'you' });
  assert.equal(plain.update(t.id, { state: 'done', addThread: 'th1' }).state, 'done');
});

// docs/protocol/task-workspace.md, "On the phone and the website".
test("a done card's Tasks strip as the phone and website see it, and their ticks, do what the Mac's do", () => {
  const { store, home } = make({ workspace: true });
  const rpc = taskMethods(store);
  // Nothing to close: no strip, and a "Track: " row (offers were retired,
  // 18 Dec 2026) is only a follow-up.
  assert.equal(store.doneTasks('th1'), undefined);
  // A finished task of the user's waits for their tick, and shows unticked.
  const mine = store.create({ projectId: 'p1', title: 'Release notes page', by: 'you' });
  store.update(mine.id, { state: 'done', by: 'agent', addThread: 'th1' });
  assert.deepEqual(store.doneTasks('th1'), { closes: [{ taskId: mine.id, number: mine.number, title: 'Release notes page', on: false }] });
  assert.deepEqual([...store.doneTaskThreads()], ['th1']);
  // A tick names the thread whose card it was on, and closes the task; the
  // row stays, ticked, for an untick to open it again.
  assert.throws(() => store.setClosing(mine.id, true, 'th2'), /isn't waiting on a thread's done card/);
  assert.equal(store.setClosing(mine.id, true, 'th1').state, 'done');
  assert.equal(store.doneTasks('th1')!.closes[0]!.on, true);
  assert.equal(store.setClosing(mine.id, false, 'th1').state, 'todo');
  assert.equal(store.doneTasks('th1')!.closes[0]!.on, false);
  // Closed some other way, it goes from the strip.
  store.update(mine.id, { state: 'done' });
  assert.equal(store.doneTasks('th1'), undefined);
  assert.equal(make({ workspace: false }).store.doneTasks('th1'), undefined);
  // An older app's tasks.create with an offer makes an ordinary task, and
  // an old tasks.json's offers are read past.
  const { task } = rpc['tasks.create']({ title: 'Turn on import sorting in CI', projectIds: ['p1'], offer: { threadId: 'th1', text: 'Track: Turn on import sorting in CI' } }) as { task: ProjectTask };
  assert.deepEqual([task.list, (task as { offer?: unknown }).offer], ['Backlog', undefined]);
  const file = path.join(home, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), offers: [[task.id, { threadId: 'th1', text: 'Track: Turn on import sorting in CI' }]] }));
  const again = make({ workspace: true, home }).store;
  assert.equal((again.forDisplay(again.get(task.id)!) as { offer?: unknown }).offer, undefined);
});

test('the Tasks brief separates ongoing work from optional suggestions, including when a task is linked', () => {
  const { store } = make({ workspace: true });
  const work = store.create({ projectId: 'p1', title: 'Add offline support', by: 'you', threadId: 'linked' });
  for (const id of ['new', 'linked']) {
    const brief = store.threadBrief(id) ?? '';
    assert.match(brief, /subtasks of an existing task, with why/);
    assert.match(brief, /finished work/);
    assert.match(brief, /top-level task only when the user asks/);
    assert.match(brief, /schedule/);
    assert.match(brief, /otherwise offer it in end_turn\.next\./);
    assert.doesNotMatch(brief, /Track:/);
    assert.match(brief, /list_tasks/);
    assert.equal(brief.includes(work.id), id === 'linked');
  }
});

test("the Tasks brief names the tasks in the user's message, so a chip alone is enough to go on", () => {
  const { store } = make({ workspace: true });
  const task = store.create({ projectId: 'p1', title: 'Decide on hooks', by: 'you' });
  const text = `[#${task.number} Decide on hooks](task:${task.id}) let's settle this, and [#9 Gone](task:t_0000000000)`;
  const brief = store.threadBrief('new', text) ?? '';
  assert.match(brief, new RegExp(`Tasks named in this message: ${task.id} \\(#${task.number}, todo\\)\\. Read each with list_tasks task\\.`));
  assert.doesNotMatch(brief, /t_0000000000/);
  // Once the thread is linked to it, it's named once, as linked.
  store.update(task.id, { addThread: 'new' });
  const linked = store.threadBrief('new', text) ?? '';
  assert.equal(linked.split(task.id).length, 2);
  assert.doesNotMatch(linked, /named in this message/);
  assert.doesNotMatch(store.threadBrief('new') ?? '', /named in this message/);
});

test('deleting a task takes it and its subtasks out for good, here and in Convex, even offline across a restart', async () => {
  const cx = fakeConvex({ apiVersion: 146 });
  const { store, home } = make({ source: () => cx.source });
  store.start();
  await settle();
  const parent = store.create({ projectId: 'p1', title: 'Parent', by: 'you' });
  const child = store.create({ projectId: 'p1', title: 'Child', parentId: parent.id, by: 'you' });
  const other = store.create({ projectId: 'p1', title: 'Stays', by: 'you' });
  await settle();
  assert.ok(cx.rows.has(parent.id) && cx.rows.has(child.id));
  cx.fail(true);
  const deleted = taskMethods(store)['tasks.delete']({ taskId: parent.id }) as { deleted: string[] };
  assert.deepEqual(new Set(deleted.deleted), new Set([parent.id, child.id]));
  assert.equal(store.get(parent.id), undefined);
  assert.equal(store.get(child.id), undefined);
  // Convex still has them, and its snapshot doesn't bring them back.
  await settle();
  cx.notify();
  await settle();
  assert.equal(store.get(parent.id), undefined);
  assert.ok(store.get(other.id));
  // Kept across a restart until Convex has deleted them too.
  store.stop();
  cx.fail(false);
  const again = make({ home, source: () => cx.source });
  again.store.start();
  await settle();
  assert.equal(cx.rows.has(parent.id), false);
  assert.equal(cx.rows.has(child.id), false);
  assert.ok(cx.rows.has(other.id));
  assert.equal(again.store.get(parent.id), undefined);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'tasks.json'), 'utf8')) as { deleting?: string[] };
  assert.equal(saved.deleting, undefined);
  again.store.stop();
});

test("against a backend before API 146 a delete is refused, and the task stays", async () => {
  const cx = fakeConvex();
  const { store } = make({ source: () => cx.source });
  store.start();
  await settle();
  const t = store.create({ projectId: 'p1', title: 'Keep me', by: 'you' });
  assert.throws(() => store.remove(t.id), (e: unknown) => e instanceof RpcError && /drop the task instead/.test(e.message));
  assert.ok(store.get(t.id));
  store.stop();
});

test('a task Convex never had is just deleted, with nothing left to send', () => {
  const { store, home, sent } = make();
  const t = store.create({ projectId: 'p1', title: 'Local only', by: 'you' });
  assert.deepEqual(store.remove(t.id), [t.id]);
  assert.equal(store.get(t.id), undefined);
  assert.throws(() => store.remove(t.id), /No task/);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'tasks.json'), 'utf8')) as { deleting?: string[]; tasks: ProjectTask[] };
  assert.equal(saved.deleting, undefined);
  assert.equal(saved.tasks.length, 0);
  const last = sent.at(-1) as { method: string; params: { tasks: ProjectTask[] } };
  assert.equal(last.method, 'tasks.updated');
  assert.equal(last.params.tasks.length, 0);
});

// docs/protocol/task-workspace.md, "The Tasks badge".
test('the Tasks badge counts overdue, due-today and urgent open tasks once each, red when late', () => {
  const t = (state: string, extra: Partial<ProjectTask>) => ({ id: state + JSON.stringify(extra), state, ...extra }) as unknown as ProjectTask;
  const today = '2026-12-18';
  assert.equal(taskBadge([t('todo', {}), t('done', { due: '2026-12-01' })], today), undefined);
  assert.deepEqual(taskBadge([t('todo', { due: '2026-12-18', priority: 'urgent' }), t('doing', { due: '2026-12-25' })], today), { count: 1, tone: 'amber' });
  assert.deepEqual(
    taskBadge([t('waiting', { due: '2026-12-14' }), t('todo', { priority: 'urgent' }), t('dropped', { priority: 'urgent' })], today),
    { count: 2, tone: 'red' },
  );
  assert.equal(dueDay('2026-12-24'), '2026-12-24');
  assert.equal(dueDay('soon'), undefined);
  // A time is the local day it falls on.
  const at = new Date(2026, 11, 24, 23, 30);
  assert.equal(dueDay(at.toISOString()), '2026-12-24');
});

// docs/protocol/task-workspace.md, "The Tasks badge": a pill per view holding a colour.
test('the Tasks badges count the open tasks each badge view matches, a task in two in both', () => {
  let n = 0;
  const t = (extra: Partial<ProjectTask>) => ({ id: 't' + ++n, number: n, projectId: 'p1', type: 'task', title: 'A task', state: 'todo', threadIds: [], order: n, by: 'you', rev: 1, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...extra }) as ProjectTask;
  const noon = new Date(2026, 11, 18, 12).getTime();
  const today = '2026-12-18';
  const live = new Map<string, ThreadLive>([['th_card', 'needsYou'], ['th_run', 'running']]);
  const views = [
    { id: 'v_needs1', name: 'Needs you', badge: 'blue', filter: { all: [{ field: 'status', op: 'is', values: ['needsYou'] }] } },
    { id: 'v_press1', name: 'Pressing', badge: 'amber', filter: { all: [{ any: [{ field: 'due', op: 'is', values: ['overdue', 'today'] }, { field: 'priority', op: 'is', values: ['urgent'] }] }] } },
    { id: 'v_late01', name: 'Overdue', badge: 'red', filter: { all: [{ field: 'due', op: 'is', values: ['overdue'] }] } },
    { id: 'v_plain1', name: 'Up next', filter: { all: [{ field: 'list', op: 'is', values: ['Up next'] }] } },
  ];
  const tasks = [
    t({ due: '2026-12-10' }), // overdue: red and amber
    t({ due: today, threadIds: ['th_card'] }), // due today, its thread on a card: amber and blue
    t({ priority: 'urgent', state: 'done' }), // closed: never counts
    t({ due: '2026-12-01', state: 'dropped' }), // closed, even overdue
    t({ type: 'question' }), // a question needs the user: blue
    t({ owner: { kind: 'you' }, threadIds: ['th_run'] }), // on him but running: doing, not counted
  ];
  const got = taskBadges(views, tasks, (id) => live.get(id), noon);
  assert.deepEqual(got, [
    { color: 'red', count: 1, view: 'Overdue' },
    { color: 'amber', count: 2, view: 'Pressing' },
    { color: 'blue', count: 2, view: 'Needs you' },
  ]);
  // Only the colours with a count, still in red, amber, blue order.
  assert.deepEqual(taskBadges(views, tasks.slice(4), (id) => live.get(id), noon), [{ color: 'blue', count: 1, view: 'Needs you' }]);
  // A view whose filter it can't read all of: the unknown clause is ignored,
  // in a group it never holds, and a group of only unknown ones is ignored.
  const odd = [
    { id: 'v_odd001', name: 'Odd', badge: 'red', filter: { all: [{ field: 'estimate', op: 'is', values: ['small'] }, { field: 'priority', op: 'is', values: ['urgent', 'someday'] }] } },
    { id: 'v_odd002', name: 'Grouped', badge: 'amber', filter: { all: [{ any: [{ field: 'estimate', op: 'is', values: ['s'] }, { field: 'due', op: 'is', values: ['overdue'] }] }, { any: [{ field: 'mood', op: 'is', values: ['x'] }] }], mode: 'new' } },
    { id: 'v_odd003', name: 'Green', badge: 'green', filter: { all: [] } },
  ];
  assert.deepEqual(taskBadges(odd, [t({ priority: 'urgent' }), t({ due: '2026-12-02' }), t({})], () => undefined, noon), [
    { color: 'red', count: 1, view: 'Odd' },
    { color: 'amber', count: 1, view: 'Grouped' },
  ]);
  // A second view with a colour already held is ignored; a long name is cut to 40.
  const long = 'L'.repeat(50);
  assert.deepEqual(
    taskBadges([{ id: 'v_all001', name: long, badge: 'red', filter: { all: [] } }, { id: 'v_all002', name: 'Second', badge: 'red', filter: { all: [] } }], [t({}), t({})], () => undefined, noon),
    [{ color: 'red', count: 2, view: 'L'.repeat(40) }],
  );
  // Badge views that count nothing: [] (the apps show no pill, not the old count).
  assert.deepEqual(taskBadges(views, [t({ state: 'done', due: '2026-12-01' })], () => undefined, noon), []);
  // No view holds a colour: no pills, so [] too.
  assert.deepEqual(taskBadges([views[3]], tasks, (id) => live.get(id), noon), []);
  assert.deepEqual(taskBadges([], tasks, (id) => live.get(id), noon), []);
  // No views heard, or a list not yet moved onto badges (the retired
  // Pressing still in it, no colour anywhere): left off, for the old badge.
  assert.equal(taskBadges(undefined, tasks, () => undefined, noon), undefined);
  const before = [{ id: 'v_press1', name: 'Pressing', builtin: 'pressing', filter: { all: [] } }, views[3]];
  assert.equal(taskBadges(before, tasks, () => undefined, noon), undefined);
  // Once a view holds a colour, a leftover Pressing counts as its old rule.
  assert.deepEqual(taskBadges([{ ...before[0], badge: 'amber' }], tasks, () => undefined, noon), [{ color: 'amber', count: 2, view: 'Pressing' }]);
  assert.deepEqual(taskBadge(tasks, today), { count: 2, tone: 'red' }, 'the old badge goes on as it was');
});

// The Mac's, the website's and the iPhone's too (docs/protocol/task-workspace.md, "Status, and whether it needs you").
test('the shared task status cases', () => {
  type Case = { name: string; task: ProjectTask; threads: Record<string, ThreadLive>; expect: Shown };
  const file = path.join(import.meta.dirname, '../../..', 'shared/cases/task-status.json');
  const { cases } = JSON.parse(fs.readFileSync(file, 'utf8')) as { cases: Case[] };
  for (const c of cases) {
    const live = (id: string) => c.threads[id];
    assert.deepEqual({ status: statusOf(c.task, live), needsYou: needsYouOf(c.task, live) }, c.expect, c.name);
  }
  assert.ok(cases.length >= 30);
});

test("a thread's wait state says whether it runs or needs the user", () => {
  assert.deepEqual(
    (['card', 'review', 'needsYou', 'working', 'job', 'landing', 'done', 'hibernating', 'archived', undefined] as const).map(threadLive),
    ['needsYou', 'needsYou', 'needsYou', 'running', 'running', 'running', 'idle', 'idle', 'idle', undefined],
  );
});

// The website's and the Mac's saved view cases, through the runner's copy of
// the matcher (task-view-match.ts), which the badges count with.
test('the shared saved view cases', () => {
  type Case = { name: string; view: unknown; task?: ProjectTask; status?: ShownStatus; needsYou?: boolean; now?: string; expect: unknown };
  const file = path.join(import.meta.dirname, '../../..', 'shared/cases/task-views.json');
  const { cases } = JSON.parse(fs.readFileSync(file, 'utf8')) as { cases: Case[] };
  const clockAt = (now: string): ViewClock => {
    const m = /([+-])(\d{2}):(\d{2})$/.exec(now);
    return { nowMs: Date.parse(now), offsetMinutes: m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0 };
  };
  let ran = 0;
  for (const c of cases) {
    if (!c.task) continue;
    const view = readMatchView(c.view);
    assert.ok(view, `${c.name}: the view reads`);
    assert.equal(matchesView(view, c.task, { status: c.status!, needsYou: c.needsYou === true }, clockAt(c.now!)), c.expect, c.name);
    ran++;
  }
  assert.ok(ran >= 200);
});

// What the model is told today is, when it reads a view's sentence.
const TUESDAY = { iso: '2026-12-22', weekday: 'Tuesday' };
const tuesday = () => new Date(2026, 11, 22, 9).getTime();

// docs/protocol/task-workspace.md, "Saved views (desktop)": tasks.parseView.
test("a saved view's sentence becomes a filter the model can't stretch past the contract", async () => {
  const ctx = {
    projects: [{ id: 'p1', title: 'Threadbear' }, { id: 'p2', title: 'Garden' }],
    lists: listViewLists(['Backlog', 'errands', undefined, 'Errands']),
    tags: ['weekend', 'video'],
    tagExamples: { weekend: ['Put up the pegboard wall'] },
  };
  assert.deepEqual(ctx.lists, ['Backlog', 'Up next', 'Ideas', 'errands'], 'the standard lists and the user\'s own, once each');
  let answer: string | undefined;
  const calls: { system?: string; prompt: string; strong?: boolean }[] = [];
  const deps: ViewParseDeps = {
    generate: async (p) => (calls.push(p), answer === undefined ? { ok: false as const, reason: 'no-room' as const, message: 'out' } : { ok: true as const, value: answer, model: 'opus' }),
    log: nullLogger,
    now: tuesday,
    context: () => ctx,
  };

  // A good answer, fenced, comes back as it was.
  answer = '```json\n{"name":"Urgent, no due date","filter":{"all":[{"field":"priority","op":"is","values":["urgent","high"]},{"field":"due","op":"is","values":["none"]}]},"sort":"priority","group":null,"unused":[]}\n```';
  assert.deepEqual(await parseView(deps, 'hi priority no do date'), {
    view: { name: 'Urgent, no due date', filter: { all: [{ field: 'priority', op: 'is', values: ['urgent', 'high'] }, { field: 'due', op: 'is', values: ['none'] }] }, sort: 'priority' },
    unused: [],
  });
  assert.equal(calls[0].strong, true, 'Opus reads it, as the New task box is filled');
  assert.match(calls[0].prompt, /hi priority no do date/);
  assert.match(calls[0].system ?? '', /^p1: Threadbear$/m);
  assert.match(calls[0].system ?? '', /^Lists: Backlog, Up next, Ideas, errands$/m);
  assert.match(calls[0].system ?? '', /- weekend: "Put up the pegboard wall"/);
  assert.match(calls[0].system ?? '', /- video$/m);
  assert.equal(buildViewSystem(ctx, TUESDAY), calls[0].system);

  // Unknown fields and ops, bad values and unknown ids are dropped; a
  // clause left with nothing goes; names and lists are matched without case.
  answer = JSON.stringify({
    name: '"Bugs in Threadbear."',
    filter: { all: [
      { field: 'colour', op: 'is', values: ['red'] },
      { field: 'kind', op: 'contains', values: ['bug'] },
      { field: 'kind', op: 'is', values: ['bug', 'bugs', 7] },
      { field: 'project', op: 'is', values: ['p1', 'p9', 'Threadbear'] },
      { field: 'project', op: 'isNot', values: ['nope'] },
      { field: 'list', op: 'isNot', values: ['backlog', 'Someday'] },
      { field: 'tag', op: 'is', values: ['#Weekend', 'made-up'] },
      { field: 'due', op: 'is', values: ['2026-12-20'] },
      { field: 'title', op: 'is', values: ['x'.repeat(201)] },
      { field: 'status', op: 'is', values: 'done' },
      'not a clause',
    ] },
    sort: 'size',
    group: 'project',
    extra: true,
    unused: ['sorted by size', '', 3, 'sorted by size', ...Array.from({ length: 12 }, (_, i) => `part ${i} ${'y'.repeat(200)}`)],
  });
  const got = await parseView(deps, 'bugs in thread bare');
  assert.deepEqual(got.view, {
    name: 'Bugs in Threadbear',
    filter: { all: [
      { field: 'kind', op: 'is', values: ['bug'] },
      { field: 'project', op: 'is', values: ['p1'] },
      { field: 'list', op: 'isNot', values: ['Backlog'] },
      { field: 'tag', op: 'is', values: ['weekend'] },
    ] },
    group: 'project',
  });
  assert.equal(got.unused[0], 'sorted by size', 'unused passed on, once each');
  assert.equal(got.unused.length, 8, 'and capped');
  assert.ok(got.unused.every((u) => u.length <= 120));
  assert.equal(got.reason, undefined);

  // Over the caps: 12 clauses of 20 values, a 40-character name cut at a word.
  answer = JSON.stringify({ name: 'A very long name for a view that keeps going on and on', filter: { all: Array.from({ length: 15 }, () => ({ field: 'title', op: 'is', values: Array.from({ length: 25 }, (_, i) => `w${i}`) })) } });
  const capped = (await parseView(deps, 'lots')).view!;
  assert.ok('all' in capped.filter);
  assert.equal(capped.filter.all.length, 12);
  const first = capped.filter.all[0];
  assert.equal('values' in first ? first.values.length : 0, 20);
  assert.equal(capped.name, 'A very long name for a view that keeps');
  assert.deepEqual((await parseView(deps, 'lots')).unused, [], 'no unused key reads as none');

  // A name it can't use is made from the sentence.
  answer = '{"name":7,"filter":{"all":[{"field":"due","op":"is","values":["overdue"]}]}}';
  assert.equal((await parseView(deps, 'overdue stuff')).view?.name, 'Overdue stuff');

  // Nothing usable: no view, a reason, and what it couldn't use.
  answer = '{"name":"Cats","filter":{"all":[{"field":"tag","op":"is","values":["cats"]}]},"unused":["about cats"]}';
  assert.deepEqual(await parseView(deps, 'about cats'), { unused: ['about cats'], reason: 'Nothing in that could be made into a filter.' });
  // A day that isn't real takes its condition out, and is said to have been.
  answer = JSON.stringify({ name: 'Urgent', filter: { all: [{ field: 'priority', op: 'is', values: ['urgent'] }, { any: [{ field: 'due', op: 'on', values: ['2027-02-29'] }, { field: 'due', op: 'between', values: ['2027-01-01'] }, { field: 'due', op: 'on', values: [' '] }] }] }, unused: [] });
  assert.deepEqual((await parseView(deps, 'urgent, on 29 feb')).unused, ['2027-02-29', '2027-01-01', 'the due date']);

  // An unreadable reply, a model out of room, and no model at all.
  answer = 'Sure! Here is your view: high priority';
  assert.deepEqual(await parseView(deps, 'high priority'), { unused: [], reason: "The model's answer couldn't be read." });
  answer = '[1, 2]';
  assert.equal((await parseView(deps, 'high priority')).view, undefined);
  answer = undefined;
  const out = await parseView(deps, 'high priority');
  assert.equal(out.view, undefined);
  assert.match(out.reason ?? '', /no room/);
  assert.deepEqual(await parseView({ ...deps, generate: undefined }, 'high priority'), { unused: [], reason: 'No model is set up on this runner to read that.' });
  assert.equal(readViewAnswer({ filter: { all: [] }, group: 'status' }, 'by status', ctx).view?.group, 'status', 'a grouping alone is a view');
});

test('"or" between fields reads as a group inside all, checked like any clause, and a malformed group comes to what holds up', () => {
  const ctx = { projects: [{ id: 'p1', title: 'Threadbear' }], lists: listViewLists([]), tags: ['weekend'] };
  const due = { field: 'due', op: 'is', values: ['overdue', 'today'] };
  const urgent = { field: 'priority', op: 'is', values: ['urgent'] };
  const weekend = { field: 'tag', op: 'is', values: ['weekend'] };
  const said = 'urgent tasks, so things due today or overdue or with the urgent priority flag';
  assert.match(buildViewSystem(ctx, TUESDAY), /"or" between conditions on different fields makes one group/);
  assert.deepEqual(readViewAnswer({ name: 'Urgent', filter: { all: [{ any: [due, urgent] }] }, unused: [] }, said, ctx), {
    view: { name: 'Urgent', filter: { all: [{ any: [due, urgent] }] } },
    unused: [],
  });
  // A group beside a plain clause: (overdue or urgent) and weekend.
  assert.deepEqual(readViewAnswer({ name: 'W', filter: { all: [{ any: [due, urgent] }, weekend] } }, 'overdue or urgent, but only weekend ones', ctx).view?.filter, { all: [{ any: [due, urgent] }, weekend] });
  // Its clauses are checked as plain ones are, and a group keeps 6.
  const bad = { field: 'colour', op: 'is', values: ['red'] };
  const checkedFilter = readViewAnswer({ name: 'U', filter: { all: [{ any: [bad, { ...urgent, values: ['urgent', 'critical'] }, due, ...Array.from({ length: 8 }, () => weekend)] }] } }, said, ctx).view?.filter;
  assert.ok(checkedFilter && 'all' in checkedFilter);
  const checked = checkedFilter.all[0];
  assert.ok('any' in checked);
  assert.deepEqual(checked.any.slice(0, 2), [urgent, due]);
  assert.equal(checked.any.length, 6);
  // One clause left is that clause; none, or not a list, is nothing; a group in a group doesn't hold up.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { all: [{ any: [urgent, { field: 'due', op: 'is', values: ['someday'] }] }, { any: 'x' }, { any: [{ any: [due, urgent] }] }, weekend] } }, said, ctx).view?.filter, { all: [urgent, weekend] });
  // A whole filter of {"any": [...]} is an "or" filter, written with no `all`.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { any: [due, urgent] } }, said, ctx).view?.filter, { any: [due, urgent] });
  // Nothing usable: no view.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { all: [{ any: ['x', { field: 'tag', op: 'is', values: ['cats'] }] }] }, unused: ['cats'] }, said, ctx), { unused: ['cats'], reason: 'Nothing in that could be made into a filter.' });
});

test('a mostly-"or" sentence reads as an any filter of and-groups; groups joining the filter\'s way are spread into it', () => {
  const ctx = { projects: [{ id: 'p1', title: 'Threadbear' }], lists: listViewLists([]), tags: ['weekday', 'weekend'] };
  const weekday = { field: 'tag', op: 'is', values: ['weekday'] };
  const urgent = { field: 'priority', op: 'is', values: ['urgent'] };
  const upNext = { field: 'status', op: 'is', values: ['upNext'] };
  const bug = { field: 'kind', op: 'is', values: ['bug'] };
  const said = 'tagged weekday, or urgent and up next';
  const system = buildViewSystem(ctx, TUESDAY);
  assert.ok(system.includes('"tagged weekday, or urgent and up next" is any: [tag is [weekday], {"all": [priority is [urgent], status is [upNext]]}]'), 'the prompt shows an or filter of and-groups');
  assert.match(system, /"has a due date" is due is \[any\]/, 'and how to say "has one"');
  assert.match(system, /isNot \[none\]/);
  // An "or" filter with an and-group, written with no `all` key.
  const got = readViewAnswer({ name: 'Weekday or urgent next', filter: { any: [weekday, { all: [urgent, upNext] }] }, unused: [] }, said, ctx);
  assert.deepEqual(got, { view: { name: 'Weekday or urgent next', filter: { any: [weekday, { all: [urgent, upNext] }] } }, unused: [] });
  assert.ok(got.view && !('all' in got.view.filter));
  // A non-empty any wins over an all beside it; an empty one is no "or".
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { all: [bug], any: [weekday, urgent] } }, said, ctx).view?.filter, { any: [weekday, urgent] });
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { all: [bug, urgent], any: [] } }, said, ctx).view?.filter, { all: [bug, urgent] });
  // An and-group's clauses are checked like any; one left is that clause, a group in it doesn't hold up, and it keeps 6.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { any: [weekday, { all: [urgent, { field: 'kind', op: 'is', values: ['epic'] }] }, { all: [bug, { any: [urgent, upNext] }] }] } }, said, ctx).view?.filter, { any: [weekday, urgent, bug] });
  const six = readViewAnswer({ name: 'U', filter: { any: [weekday, { all: Array.from({ length: 8 }, (_, i) => ({ field: 'title', op: 'is', values: [`w${i}`] })) }] } }, said, ctx).view?.filter;
  assert.ok(six && 'any' in six);
  const group = six.any[1];
  assert.ok('all' in group && group.all.length === 6);
  // A group joining the same way as its filter is spread into it, unless that
  // would go past the 12: then it stays a group, which matches the same.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { any: [{ any: [weekday, urgent] }, { all: [bug, upNext] }] } }, said, ctx).view?.filter, { any: [weekday, urgent, { all: [bug, upNext] }] });
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { all: [{ all: [weekday, urgent] }, { any: [bug, upNext] }] } }, said, ctx).view?.filter, { all: [weekday, urgent, { any: [bug, upNext] }] });
  const titles = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ field: 'title', op: 'is', values: [`t${from + i}`] }));
  const spread = readViewAnswer({ name: 'U', filter: { any: [...titles(10), { any: titles(4, 10) }] } }, said, ctx).view?.filter;
  assert.ok(spread && 'any' in spread);
  assert.deepEqual(spread.any, [...titles(10), { any: titles(4, 10) }]);
  // An "or" of one entry is no "or": written as all, a lone and-group spread.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { any: [weekday, { field: 'colour', op: 'is', values: ['red'] }] } }, said, ctx).view?.filter, { all: [weekday] });
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { any: [{ all: [urgent, upNext] }] } }, said, ctx).view?.filter, { all: [urgent, upNext] });
  // Nothing usable in an "or" filter: no view.
  assert.deepEqual(readViewAnswer({ name: 'U', filter: { any: [{ field: 'tag', op: 'is', values: ['cats'] }, { all: ['x'] }] } }, said, ctx), { unused: [], reason: 'Nothing in that could be made into a filter.' });
});

test('with `current` a change can switch the open view to "or", and a view that comes back the same either way is not read', async () => {
  const ctx = { projects: [], lists: listViewLists([]), tags: ['weekday'] };
  let answer = '';
  const calls: { system?: string; prompt: string }[] = [];
  const deps: ViewParseDeps = { generate: async (p) => (calls.push(p), { ok: true as const, value: answer, model: 'opus' }), log: nullLogger, now: tuesday, context: () => ctx };
  const weekday = { field: 'tag', op: 'is' as const, values: ['weekday'] };
  const urgent = { field: 'priority', op: 'is' as const, values: ['urgent'] };
  const upNext = { field: 'list', op: 'is' as const, values: ['Up next'] };
  // A list only the view's and-group names still counts as known.
  const someday = { field: 'list', op: 'is' as const, values: ['Someday'] };
  const andLine = { name: 'Mine', filter: { all: [weekday, urgent] } };
  answer = JSON.stringify({ name: 'Mine', filter: { any: [weekday, urgent] }, sort: null, group: null, unused: [] });
  assert.deepEqual(await parseView(deps, 'make it any of them', andLine), { view: { name: 'Mine', filter: { any: [weekday, urgent] } }, unused: [], changed: true });
  assert.match(calls[0].system ?? '', /"make it any of these"/);
  // An "or" view in, with an and-group naming a list no task is on.
  const orLine = { name: 'Either', filter: { any: [weekday, { all: [urgent, someday] }] } };
  answer = JSON.stringify({ name: 'Either', filter: { any: [weekday, { all: [urgent, someday] }, upNext] } });
  assert.deepEqual(await parseView(deps, 'or on up next', orLine), { view: { name: 'Either', filter: { any: [weekday, { all: [urgent, someday] }, upNext] } }, unused: [], changed: true });
  assert.ok(calls[1].prompt.includes(JSON.stringify(orLine)));
  assert.equal(calls[1].system, buildViewSystem({ ...ctx, lists: [...ctx.lists, 'Someday'] }, TUESDAY, true));
  // Back as it was, written either way round, is no change.
  answer = JSON.stringify({ name: 'Either', filter: { all: [], any: [weekday, { all: [urgent, someday] }] } });
  assert.deepEqual(await parseView(deps, 'hmm', orLine), { unused: [], reason: "That didn't change anything in this view.", changed: true });
  // Switching back to "and" spreads the and-group into the line.
  answer = JSON.stringify({ name: 'Either', filter: { all: [weekday, { all: [urgent, someday] }] } });
  assert.deepEqual((await parseView(deps, 'make it all of them', orLine)).view?.filter, { all: [weekday, urgent, someday] });
});

test('with `current` the model changes the open view: it sees the view, keeps the name, and every reply says changed', async () => {
  const ctx = { projects: [{ id: 'p1', title: 'Threadbear' }], lists: listViewLists([]), tags: ['weekend'] };
  let answer: string | undefined;
  const calls: { system?: string; prompt: string }[] = [];
  const deps: ViewParseDeps = {
    generate: async (p) => (calls.push(p), answer === undefined ? { ok: false as const, reason: 'no-room' as const, message: 'out' } : { ok: true as const, value: answer, model: 'opus' }),
    log: nullLogger,
    now: tuesday,
    context: () => ctx,
  };
  const due = { field: 'due', op: 'is' as const, values: ['overdue', 'today'] };
  const urgent = { field: 'priority', op: 'is' as const, values: ['urgent'] };
  // A tag no task has any more still stays on the view.
  const old = { field: 'tag', op: 'is' as const, values: ['someday'] };
  const current = { name: 'Due soon', filter: { all: [due, old] }, sort: 'due' as const };

  // "also anything urgent": an or-group, checked like any clause; the name and sort stay.
  answer = JSON.stringify({ name: 'Due soon', filter: { all: [{ any: [due, urgent] }, old] }, sort: 'due', group: null, unused: [] });
  assert.deepEqual(await parseView(deps, 'also anything urgent', current), {
    view: { name: 'Due soon', filter: { all: [{ any: [due, urgent] }, old] }, sort: 'due' },
    unused: [],
    changed: true,
  });
  assert.match(calls[0].prompt, /also anything urgent/);
  assert.ok(calls[0].prompt.includes(JSON.stringify(current)), 'the view goes to the model as JSON in its own shape');
  assert.match(calls[0].system ?? '', /"also X"/);
  assert.equal(calls[0].system, buildViewSystem({ ...ctx, tags: ['weekend', 'someday'] }, TUESDAY, true));

  // No name, or one it can't use, keeps the view's; asking for one renames it.
  answer = JSON.stringify({ filter: { all: [due] } });
  assert.equal((await parseView(deps, 'drop the someday part', current)).view?.name, 'Due soon');
  answer = JSON.stringify({ name: 'Overdue or today', filter: { all: [due, old] }, sort: 'due' });
  assert.equal((await parseView(deps, 'call it overdue or today', current)).view?.name, 'Overdue or today');

  // Every condition taken out is still a view.
  answer = JSON.stringify({ name: 'Due soon', filter: { all: [] }, sort: 'due' });
  assert.deepEqual((await parseView(deps, 'drop all of it', current)).view?.filter, { all: [] });

  // The same view back (group none is no group) is not read.
  answer = JSON.stringify({ name: 'Due soon', filter: { all: [due, old] }, sort: 'due', group: 'none', unused: ['purple ones'] });
  assert.deepEqual(await parseView(deps, 'only purple ones', current), { unused: ['purple ones'], reason: "That didn't change anything in this view.", changed: true });

  // Not read for any other reason still says changed.
  answer = JSON.stringify({ name: 'Due soon', filter: { all: [{ field: 'colour', op: 'is', values: ['red'] }] } });
  assert.deepEqual(await parseView(deps, 'red ones', current), { unused: [], reason: 'Nothing in that could be made into a filter.', changed: true });
  answer = 'no idea';
  assert.equal((await parseView(deps, 'x', current)).changed, true);
  answer = undefined;
  assert.equal((await parseView(deps, 'x', current)).changed, true);
  assert.deepEqual(await parseView({ ...deps, generate: undefined }, 'x', current), { unused: [], reason: 'No model is set up on this runner to read that.', changed: true });

  // Without current, no changed and the prompt as before.
  answer = JSON.stringify({ name: 'Urgent', filter: { all: [urgent] } });
  const before = calls.length;
  assert.deepEqual(await parseView(deps, 'urgent'), { view: { name: 'Urgent', filter: { all: [urgent] } }, unused: [] });
  assert.equal(calls[before].prompt, 'They said: urgent');
  assert.equal(calls[before].system, buildViewSystem(ctx, TUESDAY));
  assert.doesNotMatch(calls[before].system ?? '', /"also X"/);
});

test('`current` is read as strictly as a view the model writes: anything off is an error', async () => {
  const due = { field: 'due', op: 'is', values: ['overdue'] };
  const urgent = { field: 'priority', op: 'is', values: ['urgent'] };
  assert.deepEqual(readCurrentView({ name: ' Mine ', filter: { all: [{ any: [due, urgent] }, { field: 'project', op: 'isNot', values: ['p9'] }] }, group: 'none', extra: 1 }), {
    name: 'Mine', filter: { all: [{ any: [due, urgent] }, { field: 'project', op: 'isNot', values: ['p9'] }] }, group: 'none',
  });
  assert.deepEqual(readCurrentView({ name: 'Empty', filter: { all: [] }, sort: null }), { name: 'Empty', filter: { all: [] } });
  // An "or" filter, an and-group in it, and an older writer's empty `all` beside it.
  const orView = { name: 'Or', filter: { any: [due, { all: [urgent, { field: 'list', op: 'is', values: ['Someday'] }] }] } };
  assert.deepEqual(readCurrentView(orView), orView);
  assert.deepEqual(readCurrentView({ ...orView, filter: { ...orView.filter, all: [] } }), orView);
  assert.deepEqual(readCurrentView({ name: 'A', filter: { all: [due], any: [] } }), { name: 'A', filter: { all: [due] } });
  assert.deepEqual(readCurrentView({ name: 'A', filter: { any: [] } }), { name: 'A', filter: { all: [] } });
  // A group joining the filter's way is on the wire too: read as it is.
  assert.deepEqual(readCurrentView({ name: 'A', filter: { all: [{ all: [due, urgent] }] } }), { name: 'A', filter: { all: [{ all: [due, urgent] }] } });
  for (const bad of [
    undefined, 'view', [],
    { filter: { all: [] } },
    { name: 'x'.repeat(41), filter: { all: [] } },
    { name: 'A', filter: {} },
    { name: 'A', filter: { all: Array.from({ length: 13 }, () => due) } },
    { name: 'A', filter: { all: [{ field: 'colour', op: 'is', values: ['red'] }] } },
    { name: 'A', filter: { all: [{ field: 'due', op: 'contains', values: ['today'] }] } },
    { name: 'A', filter: { all: [{ field: 'due', op: 'is', values: ['someday'] }] } },
    { name: 'A', filter: { all: [{ field: 'due', op: 'is', values: ['today', 'today'] }] } },
    { name: 'A', filter: { all: [{ field: 'title', op: 'is', values: Array.from({ length: 21 }, (_, i) => `w${i}`) }] } },
    { name: 'A', filter: { all: [{ any: [due] }] } },
    { name: 'A', filter: { all: [{ any: Array.from({ length: 7 }, () => due) }] } },
    { name: 'A', filter: { all: [{ any: [due, { any: [due, urgent] }] }] } },
    { name: 'A', filter: { any: Array.from({ length: 13 }, () => due) } },
    { name: 'A', filter: { any: [due, { field: 'colour', op: 'is', values: ['red'] }] } },
    { name: 'A', filter: { any: [due, { all: [urgent] }] } },
    { name: 'A', filter: { any: [due, { all: Array.from({ length: 7 }, () => urgent) }] } },
    { name: 'A', filter: { any: [due, { all: [urgent, { all: [due, urgent] }] }] } },
    { name: 'A', filter: { any: [due, { all: [urgent, { field: 'due', op: 'is', values: ['today', 'today'] }] }] } },
    { name: 'A', filter: { any: [due, { all: [urgent, due], any: [urgent, due] }] } },
    { name: 'A', filter: { any: [due], all: [urgent] } },
    { name: 'A', filter: { any: 'x' } },
    { name: 'A', filter: { all: [] }, sort: 'size' },
    { name: 'A', filter: { all: [] }, group: 'tag' },
  ]) assert.equal(typeof readCurrentView(bad), 'string', JSON.stringify(bad));
  // A name of 40 characters counts characters, as the saved list's limit does, not UTF-16 units.
  assert.equal(typeof readCurrentView({ name: '🐻'.repeat(21), filter: { all: [] } }), 'object');
  assert.equal(typeof readCurrentView({ name: 'A', filter: { all: [{ field: 'title', op: 'is', values: ['🔥'.repeat(150)] }] } }), 'object');
  assert.equal(readViewAnswer({ name: 'a'.repeat(39) + '🔥🔥', filter: { all: [] }, group: 'status' }, 'x', { projects: [], lists: [], tags: [] }).view?.name, 'a'.repeat(39) + '🔥');

  // Spreading a group into its filter never pushes conditions past the 12:
  // three same-way groups of five echoed back with only the sort changed keep
  // every condition, and taking one condition out is a change.
  const ctxCap = { projects: [], lists: listViewLists([]), tags: Array.from({ length: 15 }, (_, i) => `t${i}`) };
  const tagged = (i: number) => ({ field: 'tag', op: 'is', values: [`t${i}`] });
  const groups = [0, 1, 2].map((g) => ({ any: Array.from({ length: 5 }, (_, i) => tagged(g * 5 + i)) }));
  const big = readCurrentView({ name: 'Big', filter: { any: groups } });
  assert.equal(typeof big, 'object');
  const echoed = readViewAnswer({ name: 'Big', filter: { any: groups }, sort: 'due' }, 'sort by due', ctxCap, big as never);
  assert.deepEqual(echoed.view?.filter, { any: groups });
  const fewer = readViewAnswer({ name: 'Big', filter: { any: [groups[0], groups[1], { any: groups[2].any.slice(0, 4) }] } }, 'drop t14', ctxCap, big as never);
  assert.equal(fewer.view?.filter && 'any' in fewer.view.filter ? fewer.view.filter.any.length : 0, 3);

  const { store } = make({ workspace: true });
  const seen: unknown[] = [];
  const rpc = taskMethods(store, { parseView: async (_text, current) => (seen.push(current), { unused: [], reason: 'no', ...(current ? { changed: true as const } : {}) }) });
  await assert.rejects(async () => rpc['tasks.parseView']({ text: 'also urgent', current: { name: 'A', filter: { all: [{ field: 'due', op: 'is', values: ['someday'] }] } } }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.badParams);
  assert.deepEqual(seen, [], 'a bad view never reaches the model');
  assert.deepEqual(await rpc['tasks.parseView']({ text: 'also urgent', current: { name: 'A', filter: { all: [due] } } }), { unused: [], reason: 'no', changed: true });
  assert.deepEqual(await rpc['tasks.parseView']({ text: 'urgent', current: null }), { unused: [], reason: 'no' });
  assert.deepEqual(seen, [{ name: 'A', filter: { all: [due] } }, undefined]);
  assert.deepEqual(await taskMethods(store)['tasks.parseView']({ text: 'x', current: { name: 'A', filter: { all: [] } } }), { unused: [], reason: 'No model is set up on this runner to read that.', changed: true });
});

test('a due clause takes days with a date op, exactly as the contract has them, and between is written earliest first', async () => {
  const ctx = { projects: [], lists: listViewLists([]), tags: ['weekday'] };
  const urgent = { field: 'priority', op: 'is' as const, values: ['urgent'] };
  const dueOn = (op: string, ...values: unknown[]) => ({ field: 'due', op, values });
  const january = dueOn('between', '2027-01-01', '2027-01-31');
  const flipped = dueOn('between', '2027-01-31', '2027-01-01');
  const oneDay = dueOn('between', '2026-12-25', '2026-12-25');
  const answered = (filter: unknown) => readViewAnswer({ name: 'V', filter }, 'v', ctx).view?.filter;

  const kept = [...['on', 'before', 'after', 'onOrBefore', 'onOrAfter'].map((op) => dueOn(op, '2026-12-25')), january, oneDay];
  assert.deepEqual(answered({ all: kept }), { all: kept });
  assert.deepEqual(answered({ all: [flipped, { any: [flipped, urgent] }] }), { all: [january, { any: [january, urgent] }] });
  assert.deepEqual(answered({ any: [{ all: [flipped, urgent] }, oneDay] }), { any: [{ all: [january, urgent] }, oneDay] });

  // Anything else is dropped from an answer, and refused in the open view.
  for (const bad of [
    dueOn('before'), dueOn('before', '2026-12-25', '2026-12-26'), dueOn('before', 'today'), dueOn('before', '2026-12-25T00:00:00Z'),
    dueOn('on', '2026-02-31'), dueOn('on', ' 2026-12-25 '), dueOn('on', 20261225), dueOn('Before', '2026-12-25'),
    dueOn('between', '2026-12-25'), dueOn('between', '2026-12-25', '2026-13-01'), dueOn('between', '2026-12-25', '2026-12-26', '2026-12-27'),
    { field: 'due', op: 'on', values: '2026-12-25' }, { field: 'due', op: 'on' }, dueOn('is', '2026-12-25'), dueOn('isNot', '2026-12-25'),
    { field: 'added', op: 'before', values: ['2026-12-01'] }, { field: 'title', op: 'on', values: ['2026-12-25'] },
  ]) {
    assert.deepEqual(answered({ all: [bad, urgent] }), { all: [urgent] }, JSON.stringify(bad));
    assert.equal(typeof readCurrentView({ name: 'A', filter: { all: [bad] } }), 'string', JSON.stringify(bad));
    assert.equal(typeof readCurrentView({ name: 'A', filter: { any: [urgent, { all: [bad, urgent] }] } }), 'string', JSON.stringify(bad));
  }

  // The open view is taken as saved, its days either way round.
  for (const clause of [...kept, flipped]) {
    for (const filter of [{ all: [clause] }, { any: [urgent, { all: [clause, urgent] }] }]) assert.deepEqual(readCurrentView({ name: 'A', filter }), { name: 'A', filter });
  }
  // The same days the other way round are no change; other days are.
  let answer = '';
  const calls: { system?: string }[] = [];
  const deps: ViewParseDeps = { generate: async (p) => (calls.push(p), { ok: true as const, value: answer, model: 'opus' }), log: nullLogger, now: tuesday, context: () => ctx };
  const current = readCurrentView({ name: 'A', filter: { all: [flipped] } });
  assert.ok(typeof current !== 'string');
  answer = JSON.stringify({ name: 'A', filter: { all: [january] } });
  assert.deepEqual(await parseView(deps, 'hmm', current), { unused: [], reason: "That didn't change anything in this view.", changed: true });
  answer = JSON.stringify({ name: 'A', filter: { all: [{ any: [flipped, dueOn('is', 'overdue')] }] } });
  assert.deepEqual((await parseView(deps, 'also overdue', current)).view?.filter, { all: [{ any: [january, dueOn('is', 'overdue')] }] });

  // The local day and its weekday, so the model can work days out.
  assert.match(calls[0].system ?? '', /^Today is Tuesday 2026-12-22\.$/m);
  assert.match(buildViewSystem(ctx, TUESDAY), /onOrBefore/);
});

test('tasks.parseView refuses empty or overlong text, says when there is no model, and is unknown with Tasks off', async () => {
  const { store } = make({ workspace: true });
  const seen: string[] = [];
  const rpc = taskMethods(store, { parseView: async (text) => (seen.push(text), { view: { name: 'High', filter: { all: [{ field: 'priority', op: 'is' as const, values: ['high'] }] } }, unused: [] }) });
  assert.deepEqual(await rpc['tasks.parseView']({ text: '  high priority ' }), { view: { name: 'High', filter: { all: [{ field: 'priority', op: 'is', values: ['high'] }] } }, unused: [] });
  assert.deepEqual(seen, ['high priority']);
  for (const text of ['', '   ', 'x'.repeat(501), 7, undefined]) {
    await assert.rejects(async () => rpc['tasks.parseView']({ text }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.badParams);
  }
  assert.equal(store.list().length, 0, 'it changes nothing');
  assert.deepEqual(await taskMethods(store)['tasks.parseView']({ text: 'high' }), { unused: [], reason: 'No model is set up on this runner to read that.' });
  for (const off of [make({ workspace: false }).store, make({ on: false, workspace: true }).store]) {
    await assert.rejects(async () => taskMethods(off, { parseView: async () => ({ unused: [] }) })['tasks.parseView']({ text: 'high' }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.methodNotFound);
  }
});

// The Mac's tasks.parseView and the website's parseView command read the
// same context: a project in a private folder, and its tasks' titles, never
// reach the model.
test("a view's sentence is read without private projects or their tasks' titles", async () => {
  const row = (id: string, extra: Partial<ProjectTask>) => ({ id, number: 1, projectId: 'p1', projectIds: [], tags: [], list: 'Backlog', type: 'task', title: id, state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...extra }) as ProjectTask;
  const tasks = [
    row('t1', { title: 'Plant the bulbs', tags: ['garden'], list: 'errands' }),
    row('t2', { projectId: 'secret', title: 'Draft the offer letter', tags: ['garden', 'hiring'] }),
    row('t3', { projectId: 'p1', projectIds: ['secret'], title: 'Ask about the salary band', tags: ['hiring'] }),
  ];
  const projects = [{ id: 'p1', title: 'Home' }, { id: 'secret', title: 'Acme acquisition' }];
  const ctx = viewContext(projects, tasks, (id) => id === 'secret');
  assert.deepEqual(ctx, { projects: [{ id: 'p1', title: 'Home' }], lists: ['Backlog', 'Up next', 'Ideas', 'errands'], tags: ['garden', 'hiring'], tagExamples: { garden: ['Plant the bulbs'] } });

  // Through answerParseView, as the command calls it, to the model's prompt.
  const { store } = make({ workspace: true });
  const prompts: string[] = [];
  const read = (text: string) => parseView({ generate: async (p) => (prompts.push(`${p.system}\n${p.prompt}`), { ok: true as const, value: '{"name":"Garden","filter":{"all":[{"field":"tag","op":"is","values":["garden"]}]}}', model: 'opus' }), log: nullLogger, now: tuesday, context: () => ctx }, text);
  assert.deepEqual(await answerParseView(store, read, { text: ' garden things ' }), { view: { name: 'Garden', filter: { all: [{ field: 'tag', op: 'is', values: ['garden'] }] } }, unused: [] });
  assert.match(prompts[0]!, /Home/);
  assert.match(prompts[0]!, /Plant the bulbs/);
  for (const hidden of ['secret', 'Acme', 'offer letter', 'salary band']) assert.doesNotMatch(prompts[0]!, new RegExp(hidden));
});

// docs/protocol/updates.md, "Handovers": a write on its way when the
// runner froze is answered and saved before the new runner starts, so a
// change after it goes from Convex's new rev; later than that, nothing here
// writes tasks.json.
test('a handover lets a write on its way land first, then never writes over the new runner\'s tasks.json', async () => {
  const home = tmpDir();
  const cx = fakeConvex();
  const slow = slowly(cx);
  const old = make({ home, source: () => slow.source });
  old.store.start();
  await settle();
  const t = old.store.create({ projectId: 'p1', title: 'Original task', by: 'agent' });
  await settle();
  slow.hold();
  old.store.update(t.id, { state: 'doing' });
  void old.store.flush();
  await settle();
  // Changed again while that's out, then the handover.
  old.store.update(t.id, { state: 'done' });
  const freezing = old.store.freeze();
  slow.go();
  await freezing;
  // The new runner starts from the file and sends the second change.
  const fresh = make({ home, source: () => cx.source });
  fresh.store.start();
  await settle();
  await fresh.store.flush();
  await settle();
  assert.equal(cx.rows.get(t.id)?.state, 'done', 'not lost as a conflict');
  assert.equal(fresh.store.get(t.id)?.state, 'done');
  fresh.store.stop();

  // An answer later than the wait: dropped, the new runner's file kept.
  const home2 = tmpDir();
  const cx2 = fakeConvex();
  const slow2 = slowly(cx2);
  const old2 = make({ home: home2, source: () => slow2.source });
  old2.store.start();
  await settle();
  const u = old2.store.create({ projectId: 'p1', title: 'Original task', by: 'agent' });
  await settle();
  slow2.hold();
  old2.store.update(u.id, { state: 'doing' });
  void old2.store.flush();
  await settle();
  await old2.store.freeze(5);
  const fresh2 = make({ home: home2 });
  fresh2.store.create({ projectId: 'p1', title: 'New pending task', by: 'agent' });
  slow2.go();
  await settle();
  assert.deepEqual(make({ home: home2 }).store.list({ projectId: 'p1' }).map((x) => x.title).sort(), ['New pending task', 'Original task']);
});

// A restart while the model fills a phone's task in (autoFill): the fill
// starts again on the next start, rather than the row being dropped as
// filled with nothing set.
test('a phone task whose fill a restart cut short is filled in after it', async () => {
  const cx = fakeConvex({ apiVersion: 153 });
  const home = tmpDir();
  const first = make({ home, workspace: true, source: () => cx.source });
  const asked: string[] = [];
  first.store.setAutoFill((t) => {
    asked.push(t.id);
    return new Promise<void>(() => {});
  });
  const at = new Date(first.clock.now() - 60_000).toISOString();
  cx.rows.set('t_phone00001', { id: 't_phone00001', number: 1, projectId: 'unfiled', projectIds: [], tags: [], list: 'Backlog', type: 'task', title: 'Book the dentist', state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: at, updatedAt: at, autoFill: ['due', 'priority'] } as ProjectTask);
  first.store.start();
  await settle();
  assert.deepEqual(asked, ['t_phone00001']);
  first.store.stop();
  // Restarted with the model still on it: it's asked again, and the row
  // still asks meanwhile.
  const again = make({ home, workspace: true, source: () => cx.source });
  let done!: () => void;
  again.store.setAutoFill((t) => {
    asked.push(t.id);
    return new Promise<void>((r) => (done = r));
  });
  again.store.start();
  await settle();
  assert.deepEqual(asked, ['t_phone00001', 't_phone00001']);
  assert.equal('autoFill' in cx.rows.get('t_phone00001')!, true);
  again.store.update('t_phone00001', { priority: 'high', by: 'librarian' });
  done();
  await settle();
  await again.store.flush();
  await settle();
  assert.equal(cx.rows.get('t_phone00001')!.priority, 'high');
  assert.equal('autoFill' in cx.rows.get('t_phone00001')!, false);
  again.store.stop();
  // Finished: a later restart doesn't start it again.
  cx.rows.set('t_phone00001', { ...cx.rows.get('t_phone00001')!, autoFill: ['due'] } as ProjectTask);
  const third = make({ home, workspace: true, source: () => cx.source });
  third.store.setAutoFill((t) => void asked.push(t.id));
  third.store.start();
  await settle();
  assert.equal(asked.length, 2);
  third.store.stop();
});

// A kept thread finishing one of the user's tasks during a handover: the
// note is on the new runner, so the old one asks it before archiving.
test('a draining runner keeps a thread whose task now waits for the user on the new runner', async () => {
  const primary = make({ workspace: true });
  const old = make({ workspace: true });
  const theirs = primary.store.create({ projectId: 'p1', title: 'Mine to tick', by: 'you' });
  old.store.freeze();
  const methods = drainTaskMethods(primary.store);
  const wire = <T>(v: unknown): T => JSON.parse(JSON.stringify(v)) as T;
  const link = { call: async <T>(method: string, params: Record<string, unknown> = {}) => wire<T>(await methods[method](wire(params))) };
  const tasks = taskRouter(old.store, () => link, { draining: () => true });
  assert.equal(tasks.waitingWhy?.('th1'), undefined);
  await tasks.update(theirs.id, { state: 'done', by: 'agent', addThread: 'th1' });
  assert.equal(primary.store.get(theirs.id)?.state, 'todo', 'waits for the user');
  assert.match(tasks.waitingWhy?.('th1') ?? '', /tick/);
  assert.equal(old.store.waitingWhy('th1'), undefined, "the frozen copy never heard of it");
});

// The cut-short fill again, with changes made here not up yet: a rename
// still gets due and priority filled, and a field the user set is theirs.
test('a fill restarted after a restart fills what nobody set here, and leaves what someone did', async () => {
  const cx = fakeConvex({ apiVersion: 153 });
  const home = tmpDir();
  const first = make({ home, workspace: true, source: () => cx.source });
  first.store.setAutoFill(() => new Promise<void>(() => {}));
  const at = new Date(first.clock.now() - 60_000).toISOString();
  cx.rows.set('t_phone00002', { id: 't_phone00002', number: 1, projectId: 'unfiled', projectIds: [], tags: [], list: 'Backlog', type: 'task', title: 'Book the dentist', state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: at, updatedAt: at, autoFill: ['due', 'priority'] } as ProjectTask);
  first.store.start();
  await settle();
  // Offline now: a rename and a priority of the user's, not up before the restart.
  cx.fail(true);
  first.store.update('t_phone00002', { title: 'Book the dentist for Ada', priority: 'low', by: 'you' });
  first.store.stop();
  cx.fail(false);
  const again = make({ home, workspace: true, source: () => cx.source });
  const asked: string[][] = [];
  again.store.setAutoFill((_t, f) => void asked.push([...f]));
  again.store.start();
  await settle();
  assert.deepEqual(asked, [['due']], 'priority is theirs; due still gets filled');
  again.store.stop();
});

test('a draining runner whose new runner predates waitingWhy still keeps a thread its agent finished a task of the user\'s in', async () => {
  const primary = make({ workspace: true });
  const old = make({ workspace: true });
  const theirs = primary.store.create({ projectId: 'p1', title: 'Mine to tick', by: 'you' });
  old.store.freeze();
  const methods = drainTaskMethods(primary.store);
  const wire = <T>(v: unknown): T => JSON.parse(JSON.stringify(v)) as T;
  const ops: string[] = [];
  const link = {
    call: async <T>(method: string, params: Record<string, unknown> = {}) => {
      ops.push(String(params.op));
      if (params.op !== 'update') throw new RpcError(ErrorCode.badParams, `drain.tasks has no ${String(params.op)}`);
      return wire<T>(await methods[method](wire(params)));
    },
  };
  const tasks = taskRouter(old.store, () => link, { draining: () => true });
  await tasks.update(theirs.id, { state: 'done', by: 'agent', addThread: 'th1' });
  assert.match(tasks.waitingWhy?.('th1') ?? '', /tick/);
  // Archiving it goes to the new runner too, and lets it go here.
  await tasks.forgetClosingWith?.('th1');
  assert.equal(tasks.waitingWhy?.('th1'), undefined);
  assert.deepEqual(ops, ['update', 'waitingWhy', 'forgetClosingWith']);
});

test("a kept thread archived during a handover shelves its task's note on the new runner", async () => {
  const primary = make({ workspace: true });
  const old = make({ workspace: true });
  const theirs = primary.store.create({ projectId: 'p1', title: 'Mine to tick', by: 'you' });
  old.store.freeze();
  const methods = drainTaskMethods(primary.store);
  const wire = <T>(v: unknown): T => JSON.parse(JSON.stringify(v)) as T;
  const link = { call: async <T>(method: string, params: Record<string, unknown> = {}) => wire<T>(await methods[method](wire(params))) };
  const tasks = taskRouter(old.store, () => link, { draining: () => true });
  await tasks.update(theirs.id, { state: 'done', by: 'agent', addThread: 'th1' });
  assert.ok(primary.store.waitingWhy('th1'));
  await tasks.forgetClosingWith?.('th1', true);
  assert.equal(primary.store.waitingWhy('th1'), undefined);
  assert.deepEqual(primary.store.agentFinished(), []);
});

// A fill cut short by a restart, where the phone set one of its fields
// meanwhile (Convex took it off autoFill): only the rest is filled, on
// Convex's copy. And a model answering while the runner hands over leaves
// the fill listed for the new runner.
test('a resumed fill leaves a field the phone set while the Mac was down, and one answered during a handover is started again', async () => {
  const cx = fakeConvex({ apiVersion: 153 });
  const home = tmpDir();
  const first = make({ home, workspace: true, source: () => cx.source });
  first.store.setAutoFill(() => new Promise<void>(() => {}));
  const at = new Date(first.clock.now() - 60_000).toISOString();
  cx.rows.set('t_phone00003', { id: 't_phone00003', number: 1, projectId: 'unfiled', projectIds: [], tags: [], list: 'Backlog', type: 'task', title: 'Book the dentist', state: 'todo', threadIds: [], order: 1, by: 'you', rev: 1, createdAt: at, updatedAt: at, autoFill: ['due', 'priority'] } as ProjectTask);
  first.store.start();
  await settle();
  first.store.stop();
  // The phone picks a priority while the Mac is down.
  const { autoFill: _a, ...row } = cx.rows.get('t_phone00003')! as ProjectTask & { autoFill?: string[] };
  cx.rows.set('t_phone00003', { ...row, priority: 'high', rev: 2, autoFill: ['due'] } as ProjectTask);
  const again = make({ home, workspace: true, source: () => cx.source });
  const asked: [number, string[]][] = [];
  let answer!: () => void;
  again.store.setAutoFill((t, f) => {
    asked.push([t.rev, [...f]]);
    return new Promise<void>((r) => (answer = r));
  });
  assert.equal(asked.length, 0, 'not before Convex is heard');
  again.store.start();
  await settle();
  assert.deepEqual(asked, [[2, ['due']]]);
  // Handing over as the model answers: listed for the next runner.
  await again.store.freeze();
  answer();
  await settle();
  const third = make({ home, workspace: true, source: () => cx.source });
  third.store.setAutoFill((t, f) => void asked.push([t.rev, [...f]]));
  third.store.start();
  await settle();
  assert.deepEqual(asked, [[2, ['due']], [2, ['due']]]);
  third.store.stop();
});

// docs/protocol/task-workspace.md, "Asking the librarian about a task".
function askBox(opts: { private?: string; ready?: boolean; alwaysDue?: boolean } = {}) {
  const made = make({ workspace: true });
  const { store } = made;
  const prompts: string[] = [];
  let answer: unknown = { say: 'Hello.' };
  const deps: TaskAskDeps = {
    generate: async (p) => {
      prompts.push(p.prompt);
      const value = typeof answer === 'function' ? (answer as () => unknown)() : answer;
      return { ok: true as const, value: typeof value === 'string' ? value : JSON.stringify(value), model: 'opus' };
    },
    log: nullLogger,
    now: tuesday,
    tasks: () => store.list({ all: true }),
    projects: () => [{ id: 'p1', title: 'Videos' }, { id: 'p2', title: 'Acme acquisition' }],
    isPrivate: (id) => id === opts.private,
    comments: async () => ['Waiting on the thumbnail'],
    apply: (changes) => store.applyChanges(changes, 'librarian'),
    ready: () => opts.ready === true,
    alwaysDue: () => opts.alwaysDue === true,
  };
  return { ...made, deps, prompts, say: (a: unknown) => (answer = a), rpc: taskMethods(store, { ask: { warm: () => undefined, ask: (id, text, turns) => askAboutTask(deps, id, text, turns) } }) };
}

test('telling the librarian to change the open task does it at once, says who asked, and undoes only what it changed', async () => {
  const { store, rpc, say, prompts } = askBox();
  const video = store.create({ projectId: 'p1', title: 'Publish the launch video', due: '2027-01-08', by: 'you' });
  const t = store.create({ projectId: 'p1', title: 'Look at the Cascade video', due: '2026-12-23', list: 'Backlog', by: 'you' });
  say({ say: `Done. {{${video.id}}} is due 8 January, so this is now due on the 9th.`, set: { due: '2027-01-09' } });
  const got = await rpc['tasks.ask']!({ taskId: t.id, text: ' move this back until the launch video is out ' }) as { say: string; undo: unknown[] };
  assert.equal(got.say, `Done. [#1 Publish the launch video](task:${video.id}) is due 8 January, so this is now due on the 9th.`);
  assert.equal(store.get(t.id)?.due, '2027-01-09');
  assert.match(prompts[0]!, /Publish the launch video/);
  assert.match(prompts[0]!, /Waiting on the thumbnail/);
  assert.match(prompts[0]!, /They say now: move this back until the launch video is out/);
  const { items } = await store.activity({ taskId: t.id });
  assert.deepEqual([items.at(-1)?.by, items.at(-1)?.body], ['librarian', 'due 2026-12-23 → 2027-01-09 · Asked by you']);
  // Another field changed since doesn't stop Undo, or go with it.
  store.update(t.id, { priority: 'high' });
  await rpc['tasks.apply']!({ changes: JSON.parse(JSON.stringify(got.undo)) as unknown, undo: true });
  assert.deepEqual([store.get(t.id)?.due, store.get(t.id)?.priority], ['2026-12-23', 'high']);
  // The same one twice, or after the date itself moved: left alone.
  await assert.rejects(async () => rpc['tasks.apply']!({ changes: got.undo, undo: true }), /#2 has changed since/);
});

test('a duplicate is a button: pressing it moves what was on the other task here, and Undo puts both back', async () => {
  const { store, rpc, say } = askBox();
  const t = store.create({ projectId: 'p1', title: 'Look at the Cascade video', details: 'My X post is here.', tags: ['video'], by: 'you' });
  const other = store.create({ projectId: 'p1', title: 'Decide on [Cascade]', details: 'Ask Liz first.', tags: ['Video', 'weekday'], due: '2026-12-25', links: [{ url: 'https://a.co', title: 'Doc' }], threadId: 'th1', by: 'you' });
  const sub = store.create({ projectId: 'p1', title: 'Find the script', parentId: other.id, by: 'agent' });
  say({ say: `Yes, it is the same as {{${other.id}}}.`, set: null, offers: [{ label: 'Merge #2 into this', merge: { keep: t.id, drop: other.id } }, { label: 'Merge nothing', merge: { keep: t.id, drop: 't_madeupid00' } }] });
  const got = await rpc['tasks.ask']!({ taskId: t.id, text: "isn't this a duplicate?" }) as { say: string; undo?: unknown; offers: { label: string; done: string; changes: unknown[] }[] };
  assert.equal(got.undo, undefined);
  assert.equal(store.get(other.id)?.state, 'todo', 'nothing happens until it is pressed');
  assert.deepEqual(got.offers.map((o) => o.label), ['Merge #2 into this']);
  assert.match(got.say, /\[#2 Decide on \\\[Cascade\\\]\]\(task:t_/, 'brackets in a title keep the chip whole');
  // Moving the date in the same box meanwhile doesn't spoil the button.
  store.update(t.id, { priority: 'low' });
  const before = [t, other, sub].map((x) => { const { rev: _r, updatedAt: _u, closedAt: _c, ...rest } = store.get(x.id)!; return { ...rest, projectIds: rest.projectIds ?? ['p1'] }; });
  // Keys in another order, as the app's JSON sends them.
  const flip = (v: unknown): unknown => Array.isArray(v) ? v.map(flip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, flip(x)])) : v;
  const done = await rpc['tasks.apply']!({ changes: flip(got.offers[0]!.changes) }) as { undo: unknown[] };
  const kept = store.get(t.id)!;
  assert.equal(kept.details, 'My X post is here.\n\nFrom #2 (Decide on [Cascade]): Ask Liz first.');
  assert.deepEqual([kept.tags, kept.due, kept.links, kept.threadIds], [['video', 'weekday'], '2026-12-25', [{ url: 'https://a.co', title: 'Doc' }], ['th1']]);
  assert.deepEqual([store.get(other.id)?.state, store.get(sub.id)?.state, store.get(sub.id)?.parentId], ['dropped', 'todo', t.id], 'its subtask came along rather than being dropped');
  assert.equal((await store.activity({ taskId: other.id })).items.at(-1)?.body, 'Merged into #1: Look at the Cascade video');
  await rpc['tasks.apply']!({ changes: flip(done.undo), undo: true });
  const after = [t, other, sub].map((x) => { const { rev: _r, updatedAt: _u, closedAt: _c, ...rest } = store.get(x.id)!; return { ...rest, projectIds: rest.projectIds ?? ['p1'], ...(rest.tags?.length ? {} : { tags: undefined }) }; });
  assert.deepEqual(after.map((x) => JSON.parse(JSON.stringify(x)) as unknown), before.map((x) => JSON.parse(JSON.stringify(x)) as unknown));
});

test('tasks that sit under each other, or whose open subtasks could not follow, are not merged', () => {
  const { store } = make({ workspace: true });
  const a = store.create({ projectId: 'p1', title: 'A', by: 'you' });
  const under = store.create({ projectId: 'p1', title: 'Under A', parentId: a.id, by: 'you' });
  const away = store.create({ projectId: 'p2', title: 'Elsewhere', by: 'you' });
  store.create({ projectId: 'p2', title: 'Its subtask', parentId: away.id, by: 'you' });
  const tasks = new Map(store.list().map((t) => [t.id, t]));
  assert.equal(mergeChanges(under, a, tasks), undefined);
  assert.equal(mergeChanges(a, away, tasks), undefined);
  assert.equal(mergeChanges(a, a, tasks), undefined);
  assert.ok(mergeChanges(a, under, tasks), 'a subtask can go into its parent');
  // More words than a task holds: cut, saying where the rest is.
  const long = store.create({ projectId: 'p1', title: 'Long', details: 'word '.repeat(395), by: 'you' });
  store.update(a.id, { details: 'Mine. '.repeat(50) });
  const [first] = mergeChanges(store.get(a.id)!, long, new Map(store.list().map((t) => [t.id, t])))!;
  assert.ok(first!.set.details!.length <= 2000);
  assert.match(first!.set.details!, /The rest is on #\d+\.$/);
});

test('dropping always waits for a press, takes open subtasks with it, and Undo brings them back', async () => {
  const { store, rpc, say } = askBox();
  const t = store.create({ projectId: 'p1', title: 'Old idea', by: 'you' });
  const sub = store.create({ projectId: 'p1', title: 'Part of it', state: 'doing', parentId: t.id, by: 'agent' });
  say({ say: 'Done, dropped it.', set: { state: 'dropped' } });
  const got = await rpc['tasks.ask']!({ taskId: t.id, text: 'bin this' }) as { say: string; offers: { label: string; changes: unknown[] }[] };
  assert.equal(store.get(t.id)?.state, 'todo');
  assert.doesNotMatch(got.say, /dropped it/, "it doesn't claim what hasn't happened");
  const { undo } = await rpc['tasks.apply']!({ changes: got.offers[0]!.changes }) as { undo: unknown[] };
  assert.deepEqual([store.get(t.id)?.state, store.get(sub.id)?.state], ['dropped', 'dropped']);
  await rpc['tasks.apply']!({ changes: undo, undo: true });
  assert.deepEqual([store.get(t.id)?.state, store.get(sub.id)?.state], ['todo', 'doing']);
});

test("an answer never claims a change that wasn't made", async () => {
  const { store, rpc, say, prompts } = askBox();
  const t = store.create({ projectId: 'p1', title: 'Look at it', due: '2026-12-23', list: 'Backlog', by: 'you' });
  const ask = async (a: unknown) => (say(a), await rpc['tasks.ask']!({ taskId: t.id, text: 'change it' }) as { say?: string; undo?: unknown; reason?: string; offers?: unknown });
  assert.deepEqual(await ask({ say: 'Done.', set: { due: '2026-02-30' } }), { say: "I couldn't set the due date, so nothing changed. Try saying it another way." });
  assert.deepEqual(await ask({ say: 'Done.', set: { list: 'Backlog' } }), { say: "It's already like that, so nothing changed." });
  assert.deepEqual(await ask({ say: 'Moved.', set: { parent: t.id } }), { say: "I couldn't set the task it sits under, so nothing changed. Try saying it another way." });
  const half = await ask({ say: 'Done.', set: { priority: 'high', kind: 'epic', projects: ['nope'] } });
  assert.equal(half.say, "I couldn't set the type or projects, so nothing changed. Try saying it another way.");
  assert.equal(store.get(t.id)?.priority, undefined, 'all of it or none');
  // Told what was wrong, it gets one more go. Until then nothing's made: a
  // task sent to Backlog without its "once ..." would never come back.
  prompts.length = 0;
  const long = `Look at it once ${'the launch '.repeat(9)}is out`;
  const set = { due: null, list: 'Up next' };
  const again = await ask(() => (prompts.length === 1 ? { say: 'Done.', set: { ...set, title: long } } : { say: 'Done, for once it is out.', set: { ...set, title: "Look at it once it's out" } }));
  assert.equal(again.say, 'Done, for once it is out.');
  assert.deepEqual([store.get(t.id)?.title, store.get(t.id)?.due, prompts.length], ["Look at it once it's out", undefined, 2]);
  assert.match(prompts[1]!, /title \(1 to 80 characters\)/);
  assert.ok(again.undo);
  store.update(t.id, { due: '2026-12-23', list: 'Backlog' });
  // An offer that's only half right isn't one.
  assert.equal((await ask({ say: 'Maybe.', offers: [{ label: 'Tidy', task: t.id, set: { due: 'soon', priority: 'low' } }] })).offers, undefined);
  // The date moved while it was thinking: theirs stays.
  const raced = await ask(() => (store.update(t.id, { due: '2026-12-30' }), { say: 'Done.', set: { due: '2027-01-05' } }));
  assert.match(raced.reason ?? '', /changed while/);
  assert.equal(store.get(t.id)?.due, '2026-12-30');
  assert.match((await ask('no idea')).reason ?? '', /couldn't be read/);
  // Starting it takes it off Backlog, as picking In progress does.
  await ask({ say: 'Done.', set: { state: 'doing' } });
  assert.deepEqual([store.get(t.id)?.state, store.get(t.id)?.list], ['doing', undefined]);
  await ask({ say: 'Done.', set: { list: 'Up next' } });
  assert.deepEqual([store.get(t.id)?.state, store.get(t.id)?.list], ['todo', 'Up next']);
});

test('private projects never reach the librarian box, and it follows the date setting for undated conditions', async () => {
  const { store, rpc, deps, prompts, say } = askBox({ private: 'p2', alwaysDue: true });
  const t = store.create({ projectId: 'p1', title: 'Look at the salary video', by: 'you' });
  const secret = store.create({ projectId: 'p2', title: 'Salary band for Acme', by: 'you' });
  const both = store.create({ projectId: 'p1', projectIds: ['p1', 'p2'], title: 'Salary offer letter', by: 'you' });
  say({ say: `Like {{${secret.id}}}.`, offers: [{ label: 'Merge', merge: { keep: t.id, drop: both.id } }, { label: 'Drop', task: secret.id, set: { state: 'dropped' } }] });
  assert.deepEqual(await rpc['tasks.ask']!({ taskId: t.id, text: 'salary duplicate?' }), { say: 'Like another task.' });
  for (const hidden of ['Acme', 'offer letter', secret.id, both.id]) assert.doesNotMatch(prompts[0]!, new RegExp(hidden));
  assert.match((await rpc['tasks.ask']!({ taskId: secret.id, text: 'hi' }) as { reason: string }).reason, /private/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /two to four weeks/);
  assert.match(buildTaskAskPrompt({ ...deps, alwaysDue: () => false }, t, 'x', [{ asked: 'a dup?', said: 'No.' }], []), /Set due to null[\s\S]*They said: a dup\?\nYou said: No\./);
  assert.doesNotMatch(TASK_ASK_SYSTEM, /undefined|\[object/);
});

test('tasks.ask and tasks.apply refuse what they should, and all of a group is made or none', async () => {
  const { store, rpc } = askBox();
  const a = store.create({ projectId: 'p1', title: 'A', by: 'you' });
  const b = store.create({ projectId: 'p1', title: 'B', by: 'you' });
  const refused = (e: unknown) => e instanceof RpcError && e.code === ErrorCode.badParams;
  for (const text of ['', '  ', 'x'.repeat(1001), 4]) await assert.rejects(async () => rpc['tasks.ask']!({ taskId: a.id, text }), refused);
  for (const changes of [undefined, [], [{ taskId: a.id, set: {}, was: {} }], [{ taskId: a.id, set: { rev: 9 }, was: { rev: 1 } }], [{ taskId: a.id, set: { title: 'x' }, was: { due: null } }], [{ taskId: 't_gone000000', set: { title: 'x' }, was: { title: 'A' } }]]) {
    await assert.rejects(async () => rpc['tasks.apply']!({ changes }), refused, JSON.stringify(changes));
  }
  // The second is refused by the store itself, after the first went in.
  await assert.rejects(async () => rpc['tasks.apply']!({ changes: [{ taskId: a.id, set: { title: 'New' }, was: { title: 'A' } }, { taskId: b.id, set: { due: 'whenever' }, was: { due: null } }] }), /ISO date/);
  assert.deepEqual([store.get(a.id)?.title, store.get(b.id)?.due], ['A', undefined]);
  assert.deepEqual(await taskMethods(store)['tasks.ask']!({ taskId: a.id, text: 'hi' }), { reason: 'No model is set up on this runner to answer that.' });
  const off = taskMethods(make({ workspace: false }).store);
  for (const m of ['tasks.ask', 'tasks.askWarm', 'tasks.apply']) await assert.rejects(async () => off[m]!({ taskId: a.id, text: 'hi' }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.methodNotFound);
});
