// A change and its explanation are separate, so comments can be read on
// their own. The id survives retries and joins local and cloud pages.
import { randomUUID } from 'node:crypto';
import type { ProjectTask, TaskEdit } from './project-tasks-store.ts';
import { describeTaskChanges, listTaskChanges } from './task-changes.ts';

export type TaskActivity = {
  id: string;
  taskId: string;
  kind: 'created' | 'updated' | 'comment';
  body: string;
  by: ProjectTask['by'];
  createdAt: string;
  threadId?: string;
  // Which agent made it (`by: 'agent'` only): its provider and the model
  // its turn was running, so the timeline can say "Opus 5.5" not "Agent".
  provider?: string;
  model?: string;
};

export type ActivityQuery = { taskId?: string; threadId?: string; before?: string };
export type ActivityPage = { items: TaskActivity[]; before?: string };

export function listMemberships(t: Pick<ProjectTask, 'projectId' | 'projectIds'>): string[] {
  return t.projectIds ?? (t.projectId === 'unfiled' ? [] : [t.projectId]);
}

export function createActivity(t: ProjectTask, before: ProjectTask | undefined, edit: Pick<TaskEdit, 'by' | 'addThread' | 'comment' | 'agent' | 'userAsked'>): TaskActivity[] {
  const threadId = edit.addThread;
  const by = edit.by ?? 'you';
  const agent = by === 'agent' && edit.agent?.provider ? { provider: edit.agent.provider.slice(0, 40), ...(edit.agent.model ? { model: edit.agent.model.slice(0, 100) } : {}) } : {};
  const base = { taskId: t.id, createdAt: t.updatedAt, by, ...(threadId ? { threadId } : {}), ...agent };
  const result: TaskActivity[] = [];
  const changes = listTaskChanges(t, before);
  // Told to in the task's Ask librarian box (task-ask.ts), so the history
  // doesn't read as the librarian's own idea. An app that doesn't know the
  // words shows them as they are.
  if (changes.length && by === 'librarian' && edit.userAsked) changes.push('Asked by you');
  if (changes.length) result.push({ ...base, id: randomUUID(), kind: before ? 'updated' : 'created', body: describeTaskChanges(changes) });
  if (edit.comment) result.push({ ...base, id: randomUUID(), kind: 'comment', body: edit.comment.trim() });
  return result;
}
