// A project's tasks and open questions on its page (docs/protocol/projects.md,
// "Tasks"), grouped as the Mac's project page has them
// (desktop/core/src/project_tasks.rs, `grouped`): Needs you first, then In
// progress, Waiting, To do, and the closed ones last, each top-level task
// with its subtasks nested under it whatever their own status. No React
// here, so the tests can run it bare.
import { showsWorking, waitStateOf, type ThreadRow } from './sections.ts';

export type TaskState = 'todo' | 'doing' | 'waiting' | 'done' | 'dropped';
export type TaskOwner = { kind: 'you' } | { kind: 'agent' } | { kind: 'person'; name: string };

// The fields of a phone:projectTasks row this page reads.
export type ProjectTask = {
  id: string;
  number: number;
  type: 'task' | 'question';
  title: string;
  state: TaskState;
  owner?: TaskOwner;
  parentId?: string;
  details?: string;
  answer?: string;
  threadIds: string[];
  order: number;
  rev: number;
};

export type Status = 'needsYou' | 'doing' | 'waiting' | 'todo' | 'done' | 'dropped';
const STATUS_ORDER: Status[] = ['needsYou', 'doing', 'waiting', 'todo', 'done', 'dropped'];

export const HEADINGS: Record<Status, string> = {
  needsYou: 'Needs you',
  doing: 'In progress',
  waiting: 'Waiting',
  todo: 'To do',
  done: 'Done',
  dropped: 'Dropped',
};

export const isClosed = (s: TaskState | Status) => s === 'done' || s === 'dropped';

// What a linked thread is doing, as far as a task's status cares.
export type ThreadLive = 'running' | 'needsYou' | 'idle';

// As the Mac's thread_live: stuck on a card or review, or asking Mike, needs
// him; still at its own work runs.
export function threadLive(r: ThreadRow): ThreadLive {
  const state = waitStateOf(r);
  const needs = state !== undefined ? state === 'card' || state === 'review' || state === 'needsYou' : r.needsYou || r.status === 'waiting' || !!r.pendingApproval;
  if (needs) return 'needsYou';
  return showsWorking(r) ? 'running' : 'idle';
}

// How a task shows: its stored state, raised by what its threads are doing. A
// question, a task on Mike, or one whose thread waits on him, needs him.
export function statusOf(t: ProjectTask, live: (threadId: string) => ThreadLive | undefined): Status {
  if (t.state === 'done' || t.state === 'dropped') return t.state;
  const lives = t.threadIds.map(live);
  if (t.type === 'question' || t.owner?.kind === 'you' || lives.includes('needsYou')) return 'needsYou';
  if (t.state === 'doing' || lives.includes('running')) return 'doing';
  if (t.state === 'waiting') return 'waiting';
  return 'todo';
}

export type TaskRow = { task: ProjectTask; depth: number; status: Status };
export type TaskGroup = { status: Status; rows: TaskRow[] };

const byOrder = (a: ProjectTask, b: ProjectTask) => a.order - b.order || a.number - b.number;

export function grouped(tasks: ProjectTask[], live: (threadId: string) => ThreadLive | undefined): TaskGroup[] {
  const statuses = new Map(tasks.map((t) => [t.id, statusOf(t, live)]));
  const children = new Map<string, ProjectTask[]>();
  const tops: ProjectTask[] = [];
  for (const t of tasks) {
    // A parent that isn't in the list (closed long ago) leaves it on top.
    if (t.parentId !== undefined && t.parentId !== t.id && statuses.has(t.parentId)) {
      const list = children.get(t.parentId) ?? [];
      list.push(t);
      children.set(t.parentId, list);
    } else {
      tops.push(t);
    }
  }
  tops.sort(byOrder);
  for (const list of children.values()) list.sort(byOrder);
  const groups = new Map<Status, TaskRow[]>();
  for (const top of tops) {
    const status = statuses.get(top.id)!;
    const rows = groups.get(status) ?? [];
    groups.set(status, rows);
    const stack: [ProjectTask, number][] = [[top, 0]];
    let seen = 0;
    while (stack.length) {
      const [t, depth] = stack.pop()!;
      // A loop in parentIds can't spin forever.
      if (++seen > tasks.length) break;
      rows.push({ task: t, depth, status: statuses.get(t.id)! });
      const kids = children.get(t.id) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], depth + 1]);
    }
  }
  return STATUS_ORDER.filter((s) => groups.has(s)).map((status) => ({ status, rows: groups.get(status)! }));
}

export const ownerLabel = (o: TaskOwner | undefined): string | undefined => (o === undefined ? undefined : o.kind === 'you' ? 'You' : o.kind === 'person' ? o.name : 'Agent');

// What a tick does: a closed one opens again, an open one is done.
export const nextState = (t: ProjectTask): 'todo' | 'done' => (isClosed(t.state) ? 'todo' : 'done');

// A tick waiting to land: the state it sets, from the rev it was made on.
export type Tick = { rev: number; state: 'todo' | 'done' };

// The tasks with the ticks still on their way laid over them. A tick whose
// task has moved on from the rev it was made on is spent: the live list has
// the landed one, or a newer one from somewhere else.
export function withTicks(tasks: ProjectTask[], ticks: ReadonlyMap<string, Tick>): ProjectTask[] {
  if (!ticks.size) return tasks;
  return tasks.map((t) => {
    const tick = ticks.get(t.id);
    return tick && tick.rev === t.rev ? { ...t, state: tick.state } : t;
  });
}

// Adding one (phone:createTask, API 126): a backend older than that has no way
// to, so the section stays hidden there until a project has tasks.
export const CREATE_TASK_API = 126;
export const canAddTasks = (apiVersion: number | undefined) => apiVersion !== undefined && apiVersion >= CREATE_TASK_API;

// The server's limit (runner/src/project-task-limits.ts, TASK_TITLE_MAX).
export const TASK_TITLE_MAX = 80;

// A title as the server keeps it: one line, no closing full stop.
export const cleanTitle = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\.$/, '');

// A task on its way: shown at once as a row with no number, until the live
// list has the one the server made (`id`, once it answers).
export type Adding = { key: string; title: string; id?: string };

// The tasks with the ones still being added at the end of the top level. One
// whose id the live list has is there already, so it isn't shown twice.
export function withAdding(tasks: ProjectTask[], adding: readonly Adding[]): ProjectTask[] {
  const ids = new Set(tasks.map((t) => t.id));
  const waiting = adding.filter((a) => a.id === undefined || !ids.has(a.id));
  if (!waiting.length) return tasks;
  const last = Math.max(0, ...tasks.filter((t) => t.parentId === undefined).map((t) => t.order));
  return [...tasks, ...waiting.map((a, i): ProjectTask => ({ id: `pending:${a.key}`, number: 0, type: 'task', title: a.title, state: 'todo', threadIds: [], order: last + 1 + i, rev: 0 }))];
}

export const isPending = (t: ProjectTask) => t.id.startsWith('pending:');
