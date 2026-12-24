// A project's tasks and open questions on its page (docs/protocol/projects.md,
// "Tasks"), grouped as the Mac's project page has them
// (desktop/core/src/project_tasks.rs, `grouped`): In progress first, then To
// do, and the closed ones last, each top-level task with its subtasks nested
// under it whatever their own status. No React here, so the tests can run it
// bare.
import { linkWords } from './format.ts';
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
  projectId?: string;
  projectIds?: string[];
  list?: string;
  tags?: string[];
  details?: string;
  answer?: string;
  threadIds: string[];
  order: number;
  rev: number;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  // The work it is, unlike `type`.
  kind?: 'feature' | 'bug' | 'chore';
  due?: string;
  // Who added it.
  by?: 'you' | 'agent' | 'librarian';
  createdAt?: string;
  updatedAt?: string;
};

// How far a task is, and apart from that whether it's the user's turn
// (docs/protocol/task-workspace.md, "Status, and whether it needs you").
export type Status = 'upNext' | 'todo' | 'backlog' | 'doing' | 'waiting' | 'done' | 'dropped';
export type Shown = { status: Status; needsYou: boolean };

export const STATUS_LABELS: Record<Status, string> = {
  upNext: 'Up next',
  todo: 'To do',
  backlog: 'Backlog',
  doing: 'In progress',
  waiting: 'Waiting',
  done: 'Done',
  dropped: 'Dropped',
};

// The three groups the statuses come in, each in order, as menus list them.
type StatusGroup = { title: string; statuses: Status[] };
const TODO: StatusGroup = { title: 'To do', statuses: ['upNext', 'todo', 'backlog'] };
const IN_PROGRESS: StatusGroup = { title: 'In progress', statuses: ['doing', 'waiting'] };
const COMPLETE: StatusGroup = { title: 'Complete', statuses: ['done', 'dropped'] };
export const STATUS_GROUPS = [TODO, IN_PROGRESS, COMPLETE];
// A list's headings: what's under way before what's still to do.
export const HEADED_GROUPS = [IN_PROGRESS, TODO, COMPLETE];

export const isToDo = (s: Status) => TODO.statuses.includes(s);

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

// The status a list stands for: Backlog and Up next are kept as lists.
export function statusOfList(list: string | undefined): 'backlog' | 'upNext' | undefined {
  const name = list?.trim().toLowerCase();
  return name === 'backlog' ? 'backlog' : name === 'up next' ? 'upNext' : undefined;
}

// Its stored state, in progress while a thread of its runs, and a to do in
// the Backlog or Up next list named after it.
function statusOf(t: ProjectTask, live: (threadId: string) => ThreadLive | undefined): Status {
  if (isClosed(t.state)) return t.state;
  if (t.state === 'doing' || t.threadIds.some((id) => live(id) === 'running')) return 'doing';
  if (t.state === 'waiting') return 'waiting';
  return statusOfList(t.list) ?? 'todo';
}

// Whether it's Mike's turn, whatever its status: a thread of its waits on
// him, or, with none running, it's a question or a job somebody else left him
// that isn't started or put in the Backlog.
function needsYouOf(t: ProjectTask, live: (threadId: string) => ThreadLive | undefined): boolean {
  if (isClosed(t.state)) return false;
  const lives = t.threadIds.map(live);
  if (lives.includes('needsYou')) return true;
  if (lives.includes('running')) return false;
  if (t.type === 'question') return true;
  const leftHim = t.owner?.kind === 'you' && (t.by ?? 'you') !== 'you';
  return leftHim && ['upNext', 'todo', 'waiting'].includes(statusOf(t, live));
}

export const shownOf = (t: ProjectTask, live: (threadId: string) => ThreadLive | undefined): Shown => ({ status: statusOf(t, live), needsYou: needsYouOf(t, live) });

type TaskRow = Shown & { task: ProjectTask; depth: number };
export type TaskGroup = { group: StatusGroup; rows: TaskRow[] };

const byOrder = (a: ProjectTask, b: ProjectTask) => a.order - b.order || a.number - b.number;

export function grouped(tasks: ProjectTask[], live: (threadId: string) => ThreadLive | undefined): TaskGroup[] {
  const shown = new Map(tasks.map((t) => [t.id, shownOf(t, live)]));
  const children = new Map<string, ProjectTask[]>();
  const tops: ProjectTask[] = [];
  for (const t of tasks) {
    // A parent that isn't in the list (closed long ago) leaves it on top.
    if (t.parentId !== undefined && t.parentId !== t.id && shown.has(t.parentId)) {
      const list = children.get(t.parentId) ?? [];
      list.push(t);
      children.set(t.parentId, list);
    } else {
      tops.push(t);
    }
  }
  tops.sort(byOrder);
  for (const list of children.values()) list.sort(byOrder);
  const under = (top: ProjectTask): TaskRow[] => {
    const rows: TaskRow[] = [];
    const stack: [ProjectTask, number][] = [[top, 0]];
    let seen = 0;
    while (stack.length) {
      const [t, depth] = stack.pop()!;
      // A loop in parentIds can't spin forever.
      if (++seen > tasks.length) break;
      rows.push({ task: t, depth, ...shown.get(t.id)! });
      const kids = children.get(t.id) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], depth + 1]);
    }
    return rows;
  };
  return HEADED_GROUPS.map((group) => ({
    group,
    rows: group.statuses.flatMap((status) => tops.filter((t) => shown.get(t.id)!.status === status).flatMap(under)),
  })).filter((g) => g.rows.length);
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
const CREATE_TASK_API = 126;
export const canAddTasks = (apiVersion: number | undefined) => apiVersion !== undefined && apiVersion >= CREATE_TASK_API;

// The server's limit (runner/src/project-task-limits.ts, TASK_TITLE_MAX).
export const TASK_TITLE_MAX = 80;

// A title as the server keeps it: one line, no closing full stop.
export const cleanTitle = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\.$/, '');

// Save as task on a Done card's follow-up (phone:createTask's details and
// threadId, API 147): a backend before it would refuse them, so the button
// shows only from 147.
const SAVE_FOLLOW_UP_API = 147;
export const canSaveFollowUps = (apiVersion: number | undefined) => apiVersion !== undefined && apiVersion >= SAVE_FOLLOW_UP_API;

// A follow-up's title as Save as task fills it in: its link words on one
// line, cut at the last word that fits the title's limit, without the
// comma or dash it ended on. One word longer than the limit is cut short.
export function followUpTitle(text: string): string {
  const words = cleanTitle(linkWords(text));
  if (words.length <= TASK_TITLE_MAX) return words;
  const bare = (s: string) => s.replace(/[\s,;:.\u2013\u2014-]+$/, '');
  // The word before each space, from the last that could fit back.
  for (let space = words.lastIndexOf(' ', TASK_TITLE_MAX + 1); space > 0; space = words.lastIndexOf(' ', space - 1)) {
    const cut = bare(words.slice(0, space));
    if (cut && cut.length <= TASK_TITLE_MAX) return cut;
  }
  return words.slice(0, TASK_TITLE_MAX);
}

// Start it in a new thread on a Done card's follow-up (phone:carryOn, API
// 166): a backend before it has no such mutation, so the item shows only
// from 166.
const CARRY_ON_API_VERSION = 166;
export const canCarryOn = (apiVersion: number | undefined) => apiVersion !== undefined && apiVersion >= CARRY_ON_API_VERSION;

// A thread's runner may start one from it: not one thread's box on a
// virtual runner (phone:carryOn refuses those). Reads runner rows' `box`,
// which Convex doesn't send yet (absent is not a box); nothing until the
// runners have loaded.
export function mayCarryOnFrom(runners: readonly { runnerId: string; box?: boolean }[] | undefined, runnerId: string | undefined): boolean {
  return !!runners && !!runnerId && !runners.some((r) => r.runnerId === runnerId && r.box === true);
}

// A Done card's ticked or asked-about rows, for the card (its seq) they
// were made on.
export type RowMarks = { seq?: number; set: Set<number> };
// What starting a row in a new thread took off it, to give back if the
// start fails.
export type TakenRow = { card?: number; index: number; ticked: boolean; explained: boolean };

// A row being started in a new thread comes off the ticks and asks as it's
// sent, so the next message can't hand the same work to this agent while
// the start is on its way (or no longer watched). Only marks on this card
// count; the rest stay as they are.
export function takeRow(ticked: RowMarks, explained: RowMarks, card: number | undefined, index: number): { ticked: RowMarks; explained: RowMarks; taken: TakenRow } {
  const off = (m: RowMarks) => {
    if (m.seq !== card || !m.set.has(index)) return { marks: m, had: false };
    const set = new Set(m.set);
    set.delete(index);
    return { marks: { ...m, set }, had: true };
  };
  const t = off(ticked);
  const e = off(explained);
  return { ticked: t.marks, explained: e.marks, taken: { card, index, ticked: t.had, explained: e.had } };
}

// A failed start gives a mark back (`had`), only while its card is still
// the current one and only on its row. On a pick-one card a tick goes back
// only when nothing else has been picked since.
export function giveBackRow(marks: RowMarks, had: boolean, taken: TakenRow, current: number | undefined, pickOne: boolean): RowMarks {
  if (!had || current !== taken.card) return marks;
  if (marks.seq !== taken.card) return { seq: taken.card, set: new Set([taken.index]) };
  if (marks.set.has(taken.index) || (pickOne && marks.set.size)) return marks;
  return { ...marks, set: new Set([...marks.set, taken.index]) };
}

// The message a Done card sends, as the Mac's (desktop/core composer.rs
// follow_up_message): the ticked rows (one on its own, several as a list),
// then the ones to explain as a question (one quoted, several as a list),
// then anything else typed, each part a blank line apart.
export function followUpMessage(follow: readonly string[], explain: readonly string[], extra: string): string {
  const parts: string[] = [];
  if (follow.length) parts.push(follow.length === 1 ? follow[0]! : follow.map((f) => `- ${f}`).join('\n'));
  if (explain.length === 1) parts.push(`What do you mean by "${explain[0]}"? Please explain.`);
  else if (explain.length) parts.push(`What do you mean by these? Please explain.\n${explain.map((f) => `- ${f}`).join('\n')}`);
  const more = extra.trim();
  if (more) parts.push(more);
  return parts.join('\n\n');
}

// Save as task's details for a follow-up: the whole row, as link words, as
// the title may have had to cut it.
export function followUpDetails(text: string): string {
  return linkWords(text).trim();
}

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

// The projects a task is in, by name.
export const memberships = (t: ProjectTask): string[] => t.projectIds ?? (t.projectId && t.projectId !== 'unfiled' ? [t.projectId] : []);
export const projectLabel = (t: ProjectTask, projects: ReadonlyMap<string, string>): string => memberships(t).map((id) => projects.get(id) ?? 'Archived project').join(' · ') || 'No project';

export const isPending = (t: ProjectTask) => t.id.startsWith('pending:');
