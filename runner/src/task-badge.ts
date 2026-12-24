// The Tasks badges for the iPhone and the website (docs/protocol/task-workspace.md,
// "The Tasks badge"), counted here with this machine's local date and sent on
// the runner's heartbeat, so a phone needn't read every task to show a number.
//
// `taskBadges` (API 164): a pill for each saved view holding a colour (red,
// amber, blue), counting the open tasks it matches, as the Mac's Tasks button.
// `taskBadge` (API 148), for apps from before: how many open tasks are
// overdue, due today or urgent, each once, and red when any is overdue, else
// amber, the desktop's old default rules.
import type { ProjectTask } from './project-tasks-store.ts';
import type { WaitState } from './wait-state.ts';
import { getViewClock, matchesView, readMatchView, type Shown, type ShownStatus } from './task-view-match.ts';

export type TaskBadge = { count: number; tone: 'amber' | 'red' };

const closed = (t: ProjectTask) => t.state === 'done' || t.state === 'dropped';
const pad = (n: number) => String(n).padStart(2, '0');

// A Date's day here, as "YYYY-MM-DD".
export function localDay(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

// The local day a due date falls on: a plain date is that day; a time (UTC
// or with an offset) is the day it is here, not its first ten letters.
export function dueDay(due: string): string | undefined {
  const plain = /^\d{4}-\d{2}-\d{2}$/.exec(due.trim());
  if (plain) return plain[0];
  const at = Date.parse(due);
  return Number.isNaN(at) ? undefined : localDay(new Date(at));
}

// Undefined when nothing's pressing, so the heartbeat leaves the field off.
export function taskBadge(tasks: Iterable<ProjectTask>, today: string): TaskBadge | undefined {
  let count = 0;
  let late = false;
  for (const t of tasks) {
    if (closed(t)) continue;
    const day = t.due ? dueDay(t.due) : undefined;
    const overdue = day !== undefined && day < today;
    if (overdue || day === today || t.priority === 'urgent') count++;
    late ||= overdue;
  }
  return count ? { count, tone: late ? 'red' : 'amber' } : undefined;
}

const BADGE_COLORS = ['red', 'amber', 'blue'] as const;
type BadgeColor = (typeof BADGE_COLORS)[number];
export type TaskBadgeCount = { color: BadgeColor; count: number; view: string };
// The longest view name a badge carries (a view's own limit, task-view-limits.ts).
const BADGE_VIEW_NAME_MAX = 40;

// What a linked thread is doing, as far as a task's status cares: the Mac's
// thread_live (desktop/core/src/project_tasks.rs) from the thread's wait state.
export type ThreadLive = 'running' | 'needsYou' | 'idle';

export function threadLive(state: WaitState | undefined): ThreadLive | undefined {
  if (state === undefined) return undefined;
  if (state === 'card' || state === 'review' || state === 'needsYou') return 'needsYou';
  if (state === 'working' || state === 'job' || state === 'onThreads' || state === 'landing' || state === 'appRestart' || state === 'sending') return 'running';
  return 'idle';
}

// The status the Tasks list shows (docs/protocol/task-workspace.md, "Status,
// and whether it needs you"), as the Mac's ProjectTask::status and the
// website's statusOf: its stored state, in progress while a thread of its
// runs, and a to do in the Backlog or Up next list named after it.
export function statusOf(t: ProjectTask, live: (threadId: string) => ThreadLive | undefined): ShownStatus {
  if (closed(t)) return t.state;
  if (t.state === 'doing' || t.threadIds.some((id) => live(id) === 'running')) return 'doing';
  if (t.state === 'waiting') return 'waiting';
  const list = t.list?.trim().toLowerCase();
  return list === 'backlog' ? 'backlog' : list === 'up next' ? 'upNext' : 'todo';
}

// Whether it's the user's turn, whatever its status: a thread of its waits on
// him, or, with none running, it's a question or a job somebody else left him
// that isn't started or put in the Backlog.
export function needsYouOf(t: ProjectTask, live: (threadId: string) => ThreadLive | undefined): boolean {
  if (closed(t)) return false;
  const lives = t.threadIds.map(live);
  if (lives.includes('needsYou')) return true;
  if (lives.includes('running')) return false;
  if (t.type === 'question') return true;
  const leftHim = t.owner?.kind === 'you' && (t.by ?? 'you') !== 'you';
  return leftHim && ['upNext', 'todo', 'waiting'].includes(statusOf(t, live));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Each colour's pill from the synced saved views: the open tasks its view
// matches (a task in two badge views counts in both), only the colours with
// a count, in red, amber, blue order. A colour no readable view holds, or
// one a second view also holds, is the first view's. Undefined, so the
// heartbeat leaves the field off and the apps show the old single badge,
// when the views aren't known, and while the list still holds the retired
// Pressing view (`builtin: 'pressing'`) with no view holding a colour: a Mac
// not yet moved onto views, whose own button still counts by its old rules.
export function taskBadges(
  views: readonly unknown[] | undefined,
  tasks: Iterable<ProjectTask>,
  live: (threadId: string) => ThreadLive | undefined,
  nowMs: number,
): TaskBadgeCount[] | undefined {
  if (!views) return undefined;
  const held = new Map<BadgeColor, { name: string; view: NonNullable<ReturnType<typeof readMatchView>> }>();
  for (const raw of views) {
    if (!isObject(raw) || !(BADGE_COLORS as readonly unknown[]).includes(raw.badge)) continue;
    const color = raw.badge as BadgeColor;
    const view = readMatchView(raw);
    if (view && !held.has(color)) held.set(color, { name: String(raw.name), view });
  }
  if (!held.size && views.some((v) => isObject(v) && v.builtin === 'pressing')) return undefined;
  if (!held.size) return [];
  const clock = getViewClock(nowMs);
  const counts = new Map<BadgeColor, number>();
  for (const t of tasks) {
    if (closed(t)) continue;
    const shown: Shown = { status: statusOf(t, live), needsYou: needsYouOf(t, live) };
    for (const [color, { view }] of held) if (matchesView(view, t, shown, clock)) counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  return BADGE_COLORS.flatMap((color) => {
    const count = counts.get(color) ?? 0;
    const name = held.get(color)?.name;
    return count && name !== undefined ? [{ color, count, view: [...name].slice(0, BADGE_VIEW_NAME_MAX).join('') }] : [];
  });
}
