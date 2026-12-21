// The Tasks page's one list, as the Mac has it (desktop/core/src/task_view.rs):
// which tasks show, in what order, under which headings, and how subtasks
// fold under their parent. Newest added first with no headings until the
// sort or group menu says otherwise. No React here, so the tests run it bare.
import { HEADINGS, isClosed, STATUS_ORDER, type ProjectTask, type Status } from './project-tasks.ts';

export type TaskSort = 'added' | 'oldest' | 'changed' | 'priority' | 'due';
export type TaskGroup = 'none' | 'status' | 'project' | 'priority';

export const SORTS: { sort: TaskSort; label: string }[] = [
  { sort: 'added', label: 'Newest added' },
  { sort: 'oldest', label: 'Oldest added' },
  { sort: 'changed', label: 'Recently changed' },
  { sort: 'priority', label: 'Priority' },
  { sort: 'due', label: 'Due date' },
];

export const GROUPS: { group: TaskGroup; label: string }[] = [
  { group: 'none', label: 'No grouping' },
  { group: 'status', label: 'Status' },
  { group: 'project', label: 'Project' },
  { group: 'priority', label: 'Priority' },
];

// The filter menu's switches.
export type Show = {
  // Done and dropped tasks.
  closed: boolean;
  // Subtasks as rows of their own, not counted on their parent's row.
  subtaskRows: boolean;
  // Tasks an agent or the librarian added.
  agentAdded: boolean;
};

export const SHOW_DEFAULT: Show = { closed: false, subtaskRows: false, agentAdded: true };

export type View = { sort: TaskSort; group: TaskGroup; show: Show };
export const VIEW_DEFAULT: View = { sort: 'added', group: 'none', show: SHOW_DEFAULT };

// What the web app remembers, as the Mac keeps its choices in its settings.
const KEY = 'threadbear.taskView';

export function readView(raw: string | null): View {
  try {
    const saved = raw ? (JSON.parse(raw) as Partial<View>) : {};
    return {
      sort: SORTS.some((s) => s.sort === saved.sort) ? saved.sort! : VIEW_DEFAULT.sort,
      group: GROUPS.some((g) => g.group === saved.group) ? saved.group! : VIEW_DEFAULT.group,
      show: { ...SHOW_DEFAULT, ...Object.fromEntries(Object.entries(saved.show ?? {}).filter(([k, v]) => k in SHOW_DEFAULT && typeof v === 'boolean')) },
    };
  } catch {
    return VIEW_DEFAULT;
  }
}

export const loadView = (): View => readView(typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY));
export const saveView = (v: View) => localStorage.setItem(KEY, JSON.stringify(v));

// One row of the list. `subtasks`: the ones folded into it, done of total.
export type Line = { task: ProjectTask; status: Status; subtasks?: [number, number] };
// The rows under one heading. `title` is empty when nothing is grouped.
export type Section = { key: string; title: string; lines: Line[] };
export type Counts = { open: number; needsYou: number; addedThisWeek: number };

const WEEK_MS = 7 * 86_400_000;
// How long an agent's subtask goes untouched before it sinks into its
// parent's one quiet line.
const QUIET_MS = 2 * WEEK_MS;
// Deeper than this nothing unfolds, should tasks ever nest in a ring.
const DEPTH_MAX = 12;

// A row once the folds are applied (`rows`).
export type Row =
  | { kind: 'task'; line: Line; depth: number; open?: boolean; quiet: boolean }
  | { kind: 'quiet'; parent: ProjectTask; count: number; depth: number; open: boolean };

// What `unfolded` holds for a task's quiet line (the task's own id opens its subtasks).
export const quietKey = (taskId: string) => `quiet:${taskId}`;

const ms = (iso: string | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

// When it was added. A task from before the runner stamped that falls back
// to its last change, so it still has a place in the order.
const addedMs = (t: ProjectTask) => ms(t.createdAt) ?? ms(t.updatedAt) ?? 0;
const changedMs = (t: ProjectTask) => ms(t.updatedAt) ?? addedMs(t);

// Urgent first and no priority last, as Linear has it.
const PRIORITY_TITLES = ['Urgent', 'High', 'Medium', 'Low', 'No priority'];
const priorityRank = (p: ProjectTask['priority']) => (p === 'urgent' ? 0 : p === 'high' ? 1 : p === 'medium' ? 2 : p === 'low' ? 3 : p ? 2 : 4);

const cmp = (a: number | string, b: number | string) => (a < b ? -1 : a > b ? 1 : 0);
const newestFirst = (a: ProjectTask, b: ProjectTask) => cmp(addedMs(b), addedMs(a)) || cmp(b.number, a.number) || cmp(a.id, b.id);

function compare(sort: TaskSort, a: ProjectTask, b: ProjectTask): number {
  switch (sort) {
    case 'added':
      return newestFirst(a, b);
    case 'oldest':
      return newestFirst(b, a);
    case 'changed':
      return cmp(changedMs(b), changedMs(a)) || newestFirst(a, b);
    case 'priority':
      return cmp(priorityRank(a.priority), priorityRank(b.priority)) || newestFirst(a, b);
    case 'due':
      // Dates are ISO, so they order as text. Undated tasks come after.
      if (a.due && b.due) return cmp(a.due, b.due) || newestFirst(a, b);
      if (a.due) return -1;
      if (b.due) return 1;
      return newestFirst(a, b);
  }
}

function memberships(t: ProjectTask): string[] {
  return t.projectIds ?? (t.projectId && t.projectId !== 'unfiled' ? [t.projectId] : []);
}

// The status heading a task sits under: a To do one by its list.
export function workspaceGroup(t: ProjectTask, status: Status): string {
  if (status === 'todo' && t.list === 'Backlog') return HEADINGS.backlog;
  if (status === 'todo' && t.list === 'Up next') return HEADINGS.upNext;
  return HEADINGS[status];
}

type Pair = [ProjectTask, Status];

const isChildOf = (child: ProjectTask, parent: ProjectTask) => child.projectId === parent.projectId && child.parentId === parent.id;

// A task's subtasks as its row counts them: how many are done, of how many
// that weren't dropped.
function folded(task: ProjectTask, all: Pair[]): [number, number] | undefined {
  let done = 0;
  let total = 0;
  for (const [kid, status] of all) {
    if (!isChildOf(kid, task) || status === 'dropped') continue;
    total += 1;
    if (status === 'done') done += 1;
  }
  return total ? [done, total] : undefined;
}

// An agent's subtask that is open, isn't waiting on the user or being worked
// on, has nothing open under it, and nobody has touched for two weeks.
function isQuiet(task: ProjectTask, status: Status, all: Pair[], now: number): boolean {
  return (
    task.by !== undefined &&
    task.by !== 'you' &&
    (status === 'todo' || status === 'waiting') &&
    now - changedMs(task) > QUIET_MS &&
    !all.some(([kid, s]) => isChildOf(kid, task) && !isClosed(s))
  );
}

// The list's rows in order. `matching` is what the page's filter lets through
// and `all` is every task, so a folded parent counts subtasks the filter or
// the switches hide. A subtask that needs you keeps its own row: folded away,
// nothing on the page would say so.
export function lines(matching: Pair[], all: Pair[], show: Show, sort: TaskSort): Line[] {
  const visible = matching.filter(([t, s]) => (show.closed || !isClosed(s)) && (show.agentAdded || t.by === undefined || t.by === 'you'));
  const shown = new Set(visible.map(([t]) => `${t.projectId}\n${t.id}`));
  const out = visible
    .filter(([t, s]) => show.subtaskRows || s === 'needsYou' || t.parentId === undefined || !shown.has(`${t.projectId}\n${t.parentId}`))
    .map(([task, status]): Line => {
      const subtasks = show.subtaskRows ? undefined : folded(task, all);
      return subtasks ? { task, status, subtasks } : { task, status };
    });
  return out.sort((a, b) => compare(sort, a.task, b.task));
}

// The lines under their headings. `projects` gives each project's name, in
// the order the headings take; a task in two projects shows under both.
export function sections(list: Line[], group: TaskGroup, projects: [string, string][]): Section[] {
  let out: Section[];
  switch (group) {
    case 'none':
      return [{ key: '', title: '', lines: list }];
    case 'status': {
      const titles = STATUS_ORDER.map((s) => HEADINGS[s]);
      out = titles.map((title) => ({ key: `status:${title}`, title, lines: list.filter((l) => workspaceGroup(l.task, l.status) === title) }));
      break;
    }
    case 'priority':
      out = PRIORITY_TITLES.map((title, rank) => ({ key: `priority:${title}`, title, lines: list.filter((l) => priorityRank(l.task.priority) === rank) }));
      break;
    case 'project': {
      const known = new Map(projects);
      for (const l of list) for (const id of memberships(l.task)) if (!known.has(id)) known.set(id, id);
      out = [...known].map(([id, title]) => ({ key: `project:${id}`, title, lines: list.filter((l) => memberships(l.task).includes(id)) }));
      out.push({ key: 'project:', title: 'No project', lines: list.filter((l) => !memberships(l.task).length) });
      break;
    }
  }
  return out.filter((s) => s.lines.length);
}

// One heading's rows with each unfolded task's subtasks under it, every level
// folding on its own. `unfolded` holds the ids of the tasks opened, and a
// `quietKey` for each quiet line opened. Open subtasks come first in their own
// order, then finished ones, then the quiet line. Dropped ones show only with
// done and dropped tasks switched on.
export function rows(list: Line[], all: Pair[], unfolded: ReadonlySet<string>, show: Show, now: number): Row[] {
  const out: Row[] = [];
  const under = ([task, status]: Pair): Line => {
    const subtasks = folded(task, all);
    return subtasks ? { task, status, subtasks } : { task, status };
  };
  const push = (line: Line, depth: number, quiet: boolean) => {
    const open = line.subtasks ? depth < DEPTH_MAX && unfolded.has(line.task.id) : undefined;
    out.push({ kind: 'task', line, depth, open, quiet });
    if (!open) return;
    const kids = all
      .filter(([kid, s]) => isChildOf(kid, line.task) && (show.closed || s !== 'dropped'))
      .sort((a, b) => Number(isClosed(a[1])) - Number(isClosed(b[1])) || a[0].order - b[0].order || a[0].number - b[0].number);
    const sunk = kids.filter(([kid, s]) => isQuiet(kid, s, all, now));
    for (const kid of kids) if (!sunk.includes(kid)) push(under(kid), depth + 1, false);
    if (!sunk.length) return;
    const quietOpen = unfolded.has(quietKey(line.task.id));
    out.push({ kind: 'quiet', parent: line.task, count: sunk.length, depth: depth + 1, open: quietOpen });
    if (quietOpen) for (const kid of sunk) push(under(kid), depth + 1, true);
  };
  for (const line of list) push(line, 0, false);
  return out;
}

// The numbers beside the title.
export function counts(matching: Pair[], now: number): Counts {
  const c: Counts = { open: 0, needsYou: 0, addedThisWeek: 0 };
  for (const [t, s] of matching) {
    if (!isClosed(s)) c.open += 1;
    if (s === 'needsYou') c.needsYou += 1;
    const added = addedMs(t);
    if (added > 0 && now - added < WEEK_MS) c.addedThisWeek += 1;
  }
  return c;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "21 Dec" from an ISO date.
function dueDay(due: string): string | undefined {
  const month = Number(due.slice(5, 7));
  const day = Number(due.slice(8, 10));
  return month >= 1 && month <= 12 && day ? `${day} ${MONTHS[month - 1]}` : undefined;
}

// "now", "5m", "3h", "2d", "3w", as the Mac's rows have it.
function since(then: number, now: number): string {
  if (!then) return '';
  const s = Math.max(0, Math.floor((now - then) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / (86400 * 7))}w`;
}

// The time on a row, following the sort: when it changed, its due day, or
// when it was added.
export function when(t: ProjectTask, sort: TaskSort, now: number): string {
  if (sort === 'changed') return since(changedMs(t), now);
  if (sort === 'due' && t.due) return dueDay(t.due) ?? since(addedMs(t), now);
  return since(addedMs(t), now);
}
