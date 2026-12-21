// The Tasks badge for the iPhone and the website (docs/protocol/task-workspace.md,
// "The Tasks badge"): how many open tasks are overdue, due today or urgent,
// each once, and red when any is overdue, else amber. The same default rules
// as the desktop's (desktop/core/src/task_badge.rs), counted here with this
// machine's local date and sent on the runner's heartbeat, so a phone needn't
// read every task to show a number.
import type { ProjectTask } from './project-tasks-store.ts';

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
