// Moves each coordinator's Tasks board into the project's tasks, once, so a
// project has one list (docs/protocol/coordinators.md, "Tasks and work
// items"; Mike, 2 Dec 2026: "Move the old coordinator task boards into
// project tasks so there's one list"). With the projectTasks experiment on,
// the board's task actions point the coordinator at update_tasks instead.
//
// Open tasks only: done ones stay in the board's history. A work item
// becomes a parent task with its tasks under it; doneWhen and now go into
// details; postponed and ready_to_close become waiting (ready_to_close owned
// by Mike, to sign off); a decision becomes a question with its options.
// What moved is kept in coordinator-tasks-moved.json, board id to task id,
// so a restart never adds them twice.
import path from 'node:path';
import { atomicWriteFileSync, readJsonSync } from './fsutil.ts';
import type { boardView } from './coordinator-desk.ts';
import type { Logger } from './log.ts';
import type { NewTask, ProjectTask, TaskOwner, TaskState } from './project-tasks-store.ts';
import { TASK_TITLE_MAX } from './project-task-limits.ts';

type Board = ReturnType<typeof boardView>;
type BoardTask = Board['tasks'][number];
export type BoardToMove = { projectId: string; threadId: string; board: Board };
type Store = { create(p: NewTask): ProjectTask; get(id: string): ProjectTask | undefined };
// Per project, board task or work item id to project task id.
type Moved = Record<string, Record<string, string>>;

export const MOVED_FILE = 'coordinator-tasks-moved.json';

function short(title: string): { title: string; rest?: string } {
  const t = title.replace(/\s+/g, ' ').trim().replace(/\.$/, '') || 'Untitled';
  return t.length <= TASK_TITLE_MAX ? { title: t } : { title: `${t.slice(0, TASK_TITLE_MAX - 1).trimEnd()}…`, rest: t };
}

function ownerOf(t: BoardTask): TaskOwner | undefined {
  if (t.state === 'ready_to_close') return { kind: 'you' };
  const o = t.owner as { kind: string; name?: string } | undefined;
  if (o?.kind === 'user') return { kind: 'you' };
  if (o?.kind === 'agent') return { kind: 'agent' };
  if (o?.kind === 'person' && o.name?.trim()) return { kind: 'person', name: o.name.trim() };
  return undefined;
}

function stateOf(t: BoardTask): TaskState {
  if (t.state === 'working') return 'doing';
  if (t.state === 'waiting' || t.state === 'postponed' || t.state === 'ready_to_close') return 'waiting';
  return 'todo';
}

function detailsOf(t: BoardTask, rest: string | undefined, titleOf: (id: string) => string | undefined): string | undefined {
  const due = t.due as { type: string; at?: string; taskId?: string } | undefined;
  const lines = [
    rest,
    t.doneWhen && `Done when: ${t.doneWhen}`,
    t.now && `Now: ${t.now}`,
    t.state === 'ready_to_close' && 'Ready to close: finished, waiting for your sign-off.',
    due?.type === 'after_task' && `After: ${titleOf(due.taskId ?? '') ?? 'another task'}`,
    t.decision?.recommendation && `Recommended: ${t.decision.recommendation}`,
  ].filter((l): l is string => Boolean(l));
  const text = lines.join('\n\n');
  return text ? text.slice(0, 2000) : undefined;
}

/** Copies what's open on each board into its project's tasks. Answers the
 * soonest due date it moved for each project, for the coordinator's wake. */
export function moveBoards(opts: { home: string; boards: BoardToMove[]; store: Store; projectExists: (id: string) => boolean; log: Logger }): Map<string, string> {
  const file = path.join(opts.home, MOVED_FILE);
  const moved = (readJsonSync(file) as Moved | undefined) ?? {};
  const soonest = new Map<string, string>();
  let changed = false;
  for (const { projectId, threadId, board } of opts.boards) {
    if (!opts.projectExists(projectId)) continue;
    const done = (moved[projectId] ??= {});
    const save = () => {
      changed = true;
      atomicWriteFileSync(file, JSON.stringify(moved, null, 2));
    };
    const open = board.tasks.filter((t) => t.state !== 'done');
    const byId = new Map(board.tasks.map((t) => [t.id, t]));
    const titleOf = (id: string) => byId.get(id)?.title;
    // Groups with open work first, as parents.
    for (const item of board.workItems) {
      if (done[item.id] || !open.some((t) => !t.parentTaskId && t.workItemId === item.id)) continue;
      const { title, rest } = short(item.title);
      const working = open.some((t) => t.workItemId === item.id && t.state === 'working');
      const made = opts.store.create({ projectId, title, ...(rest ? { details: rest } : {}), state: working ? 'doing' : 'todo', threadId, by: 'agent' });
      done[item.id] = made.id;
      save();
    }
    // Parents before children, so a child finds where its parent went.
    const depth = (t: BoardTask, seen = 0): number => (t.parentTaskId && byId.has(t.parentTaskId) && seen < 20 ? 1 + depth(byId.get(t.parentTaskId)!, seen + 1) : 0);
    for (const t of [...open].sort((a, b) => depth(a) - depth(b))) {
      if (done[t.id]) continue;
      const { title, rest } = short(t.title);
      const parentId = (t.parentTaskId && done[t.parentTaskId]) || (!t.parentTaskId && t.workItemId && done[t.workItemId]) || undefined;
      const due = t.due as { type: string; at?: string } | undefined;
      const at = due?.type === 'at' && due.at && Number.isFinite(Date.parse(due.at)) ? due.at : undefined;
      const question = t.kind === 'decision';
      const options = question ? (t.decision?.options ?? []).filter((o) => o.label?.trim()).slice(0, 8) : [];
      const threadIds = [...new Set([t.source?.threadId, threadId].filter((id): id is string => Boolean(id)))];
      const details = detailsOf(t, rest, titleOf);
      try {
        const made = opts.store.create({
          projectId,
          title,
          type: question ? 'question' : 'task',
          state: stateOf(t),
          ...(ownerOf(t) ? { owner: ownerOf(t) } : {}),
          ...(parentId && opts.store.get(parentId) ? { parentId } : {}),
          ...(details ? { details } : {}),
          ...(options.length ? { options } : {}),
          ...(at ? { due: at } : {}),
          threadId: threadIds[0],
          by: 'agent',
        });
        done[t.id] = made.id;
        save();
        if (at && at > new Date().toISOString() && (!soonest.has(projectId) || at < soonest.get(projectId)!)) soonest.set(projectId, at);
      } catch (e) {
        opts.log.warn('coordinator task not moved', { projectId, taskId: t.id, err: String(e) });
      }
    }
  }
  if (changed) opts.log.info('coordinator boards moved into project tasks', { projects: Object.keys(moved).length });
  return soonest;
}
