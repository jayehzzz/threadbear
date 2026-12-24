// Tasks in the Inbox (docs/protocol/task-workspace.md, "Tasks in the Inbox"):
// the open tasks of every saved view with `inbox: true`, over its threads.
// Each is listed once however many of those views show it, and not at all
// while the row of a thread that's in the Inbox already stands for it. A copy
// of desktop/core/src/inbox_tasks.rs and inbox_priority.rs, held to the same
// cases (shared/cases/inbox-tasks.json) as the iPhone's. No React here, so
// the tests run it bare.
import { dayNumber, findPlainDay, getToday } from './days.ts';
import { isClosed, type ProjectTask, type Shown } from './project-tasks.ts';
import { matchesView, type TaskView, type ViewClock } from './task-views.ts';

// How many show before "Show 4 more tasks", so a broad view can't push the
// threads out of sight.
const TASKS_SHOWN = 5;

// How many days out a due date still counts as soon.
const SOON_DAYS = 3;

export type Finished = readonly { taskId: string; threadId: string }[];

type Priority = ProjectTask['priority'];

// The day a task is due as it's written, the time of one with a time left off.
const dueDay = (due: string | undefined) => (due === undefined ? undefined : findPlainDay(due.slice(0, 10)));

const rank = (p: Priority) => (p === undefined || p === null ? 4 : p === 'urgent' ? 0 : p === 'high' ? 1 : p === 'low' ? 3 : 2);

function tier(priority: Priority, due: number | undefined, today: number): number {
  const days = due === undefined ? Infinity : due - today;
  if (rank(priority) === 0 || days <= 0) return 0;
  if (rank(priority) === 1) return 1;
  if (days <= SOON_DAYS) return 2;
  return rank(priority) === 2 ? 3 : 4;
}

// By each number in turn, the lower first.
function compare(a: readonly number[], b: readonly number[]): number {
  const i = a.findIndex((n, at) => n !== b[at]);
  return i < 0 ? 0 : a[i]! < b[i]! ? -1 : 1;
}

// A task's priority and due day, each its own or its nearest parent's.
function inherited(task: ProjectTask, byId: ReadonlyMap<string, ProjectTask>): { priority: Priority; due: number | undefined } {
  let priority = task.priority;
  let due = dueDay(task.due);
  let parent = task.parentId;
  // Deep enough for any real tree, and a loop can't go on for ever.
  for (let depth = 0; depth < 16 && (!priority || due === undefined); depth += 1) {
    const above = parent === undefined ? undefined : byId.get(parent);
    if (!above) break;
    priority ??= above.priority;
    due ??= dueDay(above.due);
    parent = above.parentId;
  }
  return { priority, due };
}

// The task each thread stands for: its most pressing open one, leaving out one
// an agent finished in that thread (it waits there for a tick, not more work).
function threadTasks(tasks: readonly ProjectTask[], finished: Finished, today: number): Map<string, string> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const best = new Map<string, { id: string; key: number[] }>();
  for (const t of tasks) {
    if (isClosed(t.state) || !t.threadIds.length) continue;
    const { priority, due } = inherited(t, byId);
    const key = [tier(priority, due, today), rank(priority), due ?? Infinity, priority || due !== undefined ? 0 : 1, t.number];
    for (const thread of t.threadIds) {
      if (finished.some((f) => f.taskId === t.id && f.threadId === thread)) continue;
      const held = best.get(thread);
      if (!held || compare(key, held.key) < 0) best.set(thread, { id: t.id, key });
    }
  }
  return new Map([...best].map(([thread, { id }]) => [thread, id]));
}

export const showsInInbox = (view: TaskView) => view.inbox === true;

// The tasks to list, most pressing first. `inbox` is the threads in the Inbox.
export function listInboxTasks(views: readonly TaskView[], tasks: readonly ProjectTask[], shown: (t: ProjectTask) => Shown, finished: Finished, inbox: Iterable<string>, clock: ViewClock): ProjectTask[] {
  const feeding = views.filter(showsInInbox);
  if (!feeding.length) return [];
  const today = Math.floor((clock.nowMs + clock.offsetMinutes * 60_000) / 86_400_000);
  const stands = threadTasks(tasks, finished, today);
  const taken = new Set([...inbox].map((thread) => stands.get(thread)));
  const key = (t: ProjectTask) => {
    const due = dueDay(t.due);
    return [tier(t.priority, due, today), due ?? Infinity, rank(t.priority), t.number];
  };
  return tasks
    .filter((t) => !isClosed(t.state) && !taken.has(t.id) && feeding.some((v) => matchesView(v, t, shown(t), clock)))
    .map((task) => ({ task, key: key(task) }))
    .sort((a, b) => compare(a.key, b.key))
    .map(({ task }) => task);
}

// How many of `total` are drawn, and how many the line under them offers.
export function countShown(total: number, all: boolean): { shown: number; more: number } {
  // A line for just one more would take the room that one would.
  return all || total <= TASKS_SHOWN + 1 ? { shown: total, more: 0 } : { shown: TASKS_SHOWN, more: total - TASKS_SHOWN };
}

// The runner whose tasks show, here and on the Tasks page: the main Mac, else
// the first with Tasks on.
export function findTasksRunner<R extends { main?: boolean; taskWorkspace?: boolean }>(runners: readonly R[] | undefined): R | undefined {
  const tasked = runners?.filter((r) => r.taskWorkspace) ?? [];
  return tasked.find((r) => r.main) ?? tasked[0];
}

// A due date as a row says it: "Yesterday", "2 days late", "Today", "Mon 21"
// within the week ahead, else "24 Dec" (with the year when it isn't this
// one's), as the iPhone's TaskDates.
export function describeDue(due: string | undefined, nowMs: number): { text: string; tone: 'late' | 'today' | '' } | undefined {
  const day = dueDay(due);
  if (day === undefined) return undefined;
  const now = getToday(nowMs);
  const [y, m, d] = now.split('-').map(Number) as [number, number, number];
  const ahead = day - dayNumber(y, m, d);
  if (ahead < 0) return { text: ahead === -1 ? 'Yesterday' : `${-ahead} days late`, tone: 'late' };
  if (ahead === 0) return { text: 'Today', tone: 'today' };
  const at = new Date(day * 86_400_000);
  const say = (options: Intl.DateTimeFormatOptions) => at.toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
  if (ahead < 7) return { text: `${say({ weekday: 'short' })} ${at.getUTCDate()}`, tone: '' };
  return { text: say({ day: 'numeric', month: 'short', ...(at.getUTCFullYear() === y ? {} : { year: 'numeric' }) }), tone: '' };
}
