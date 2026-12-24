// A project task's limits (docs/protocol/projects.md, "Tasks"), checked by
// convex/sync.ts putProjectTasks and by the runner before it writes. Plain
// TypeScript with no imports, so the backend can import it as it does
// schedule-authority.ts.
export const MAX_TASKS_PER_CALL = 50;
// What one runner key may keep (convex/sync.ts putProjectTasks counts them as
// they're written, Daybreak 231), and what sync:projectTasks reads at most:
// rows, and their bytes as taskBytes counts them.
export const MAX_TASKS_PER_RUNNER = 4000;
export const MAX_TASK_BYTES_PER_RUNNER = 4 * 1024 * 1024;
export const TASK_TITLE_MAX = 80;
export const TASK_TEXT_MAX = 2000;
export const TASK_OPTIONS_MAX = 8;
export const TASK_THREADS_MAX = 20;
export const TASK_LIST_MAX = 40;
export const TASK_LINKS_MAX = 8;
export const TASK_LINK_TITLE_MAX = 120;
export const TASK_LINK_URL_MAX = 500;
export const TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export const TASK_KINDS = ['feature', 'bug', 'chore'] as const;
// The fields the New task box can leave for the runner's model to fill in
// (tasks.create's and phone:createTask's autoFields, task-autofill.ts).
export const TASK_AUTO_FIELDS = ['title', 'list', 'priority', 'projects', 'tags', 'due', 'kind'] as const;
// What's asked in a task's Ask librarian box (tasks.ask, task-ask.ts), and
// how many earlier questions and answers in the box go with it.
export const TASK_ASK_TEXT_MAX = 1000;
export const TASK_ASK_TURNS_MAX = 6;
// An answer kept for a follow-up, and what a button's or an Undo's changes
// may come to as JSON from a phone or the website (phone:applyTaskChanges).
export const TASK_ASK_SAID_MAX = 2000;
export const TASK_CHANGES_MAX = 60;
const TASK_CHANGES_BYTES_MAX = 128 * 1024;
// A project's or a thread's id, or a person owner's name.
export const TASK_REF_MAX = 200;
// createdAt, updatedAt, closedAt and due: ISO times.
export const TASK_TIME_MAX = 40;
// A task in all, as stored: far past what the limits above make of plain
// text, so only one stuffed with multi-byte characters gets near it.
export const TASK_DOC_MAX = 24 * 1024;
export const TASK_NUMBER_MAX = 1_000_000_000;
const TASK_ID = /^t_[a-z0-9]{6,20}$/;
const TASK_LINK_URL = /^https?:\/\/\S+$/i;

/** Why a question for a task's Ask librarian box can't be queued (phone:askTask), in words for the error; undefined when it can. */
export function findAskTaskProblem(taskId: string, text: string, turns: readonly { asked: string; said: string }[]): string | undefined {
  if (!TASK_ID.test(taskId)) return 'no such task';
  if (!text.trim() || text.length > TASK_ASK_TEXT_MAX) return `text must be 1 to ${TASK_ASK_TEXT_MAX} characters`;
  if (turns.length > TASK_ASK_TURNS_MAX) return `turns must be at most ${TASK_ASK_TURNS_MAX}`;
  if (turns.some((t) => t.asked.length > TASK_ASK_TEXT_MAX || t.said.length > TASK_ASK_SAID_MAX)) return 'an earlier question or answer is too long';
  return undefined;
}

/** The same for a button's or an Undo's changes (phone:applyTaskChanges). The runner reads what's in them. */
export function findTaskChangesProblem(changes: readonly unknown[]): string | undefined {
  if (!changes.length || changes.length > TASK_CHANGES_MAX) return `changes must be 1 to ${TASK_CHANGES_MAX} changes`;
  if (new TextEncoder().encode(JSON.stringify(changes)).length > TASK_CHANGES_BYTES_MAX) return `changes are over ${TASK_CHANGES_BYTES_MAX / 1024} KB`;
  return undefined;
}

type Task = {
  id: string;
  title: string;
  projectId?: string;
  projectIds?: string[];
  tags?: string[];
  owner?: { kind: string; name?: string };
  details?: string;
  answer?: string;
  options?: { label: string; does?: string }[];
  due?: string;
  list?: string;
  priority?: string;
  kind?: string;
  links?: { title?: string; url: string }[];
  threadIds: string[];
  unlinkedThreadIds?: string[];
  parentId?: string;
  number: number;
  order?: number;
  rev: number;
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string;
};

const encoder = new TextEncoder();
// A task's size as a row holds it (its fields, not runnerId), in UTF-8 bytes.
export function taskBytes(t: object): number {
  return encoder.encode(JSON.stringify(t)).length;
}

export function badProjectTask(t: Task): string | undefined {
  if (!TASK_ID.test(t.id)) return 'bad id';
  if (!t.title.trim() || t.title.length > TASK_TITLE_MAX) return `the title must be 1 to ${TASK_TITLE_MAX} characters`;
  if (t.projectId !== undefined && (!t.projectId || t.projectId.length > TASK_REF_MAX)) return `the project id must be 1 to ${TASK_REF_MAX} characters`;
  if (t.projectIds && (t.projectIds.length > 12 || t.projectIds.some((id) => !id.trim() || id === 'unfiled' || id.length > TASK_REF_MAX) || new Set(t.projectIds).size !== t.projectIds.length)) return 'at most 12 distinct projects';
  if (t.tags && (t.tags.length > 12 || t.tags.some((tag) => !tag.trim() || tag.length > 40) || new Set(t.tags.map((tag) => tag.trim().toLowerCase())).size !== t.tags.length)) return 'at most 12 distinct tags of 1 to 40 characters';
  if ((t.details?.length ?? 0) > TASK_TEXT_MAX || (t.answer?.length ?? 0) > TASK_TEXT_MAX) return `details and answer are at most ${TASK_TEXT_MAX} characters`;
  if ((t.options?.length ?? 0) > TASK_OPTIONS_MAX || t.options?.some((o) => !o.label.trim() || o.label.length > 240 || (o.does?.length ?? 0) > 1000)) return `at most ${TASK_OPTIONS_MAX} options, each a label of up to 240 characters`;
  if (t.list !== undefined && (!t.list.trim() || t.list.length > TASK_LIST_MAX)) return `a list name must be 1 to ${TASK_LIST_MAX} characters`;
  if (t.priority !== undefined && !(TASK_PRIORITIES as readonly string[]).includes(t.priority)) return `priority must be one of ${TASK_PRIORITIES.join(', ')}`;
  if (t.kind !== undefined && !(TASK_KINDS as readonly string[]).includes(t.kind)) return `kind must be one of ${TASK_KINDS.join(', ')}`;
  if ((t.links?.length ?? 0) > TASK_LINKS_MAX || t.links?.some((l) => !TASK_LINK_URL.test(l.url) || l.url.length > TASK_LINK_URL_MAX || (l.title !== undefined && l.title.length > TASK_LINK_TITLE_MAX))) {
    return `at most ${TASK_LINKS_MAX} links, each an http(s) url up to ${TASK_LINK_URL_MAX} characters`;
  }
  if (t.unlinkedThreadIds && (t.unlinkedThreadIds.length > TASK_THREADS_MAX || t.unlinkedThreadIds.some((id) => !id || id.length > TASK_REF_MAX || t.threadIds.includes(id)))) return 'invalid unlinked threads';
  if (t.threadIds.length > TASK_THREADS_MAX) return `at most ${TASK_THREADS_MAX} threads`;
  if (t.threadIds.some((id) => !id || id.length > TASK_REF_MAX)) return `a thread id is 1 to ${TASK_REF_MAX} characters`;
  if ((t.owner?.name?.length ?? 0) > TASK_REF_MAX) return `an owner's name is at most ${TASK_REF_MAX} characters`;
  if (t.parentId !== undefined && !TASK_ID.test(t.parentId)) return 'bad parent id';
  if (t.parentId === t.id) return 'a task cannot be its own parent';
  if ([t.due, t.createdAt, t.updatedAt, t.closedAt].some((s) => (s?.length ?? 0) > TASK_TIME_MAX)) return `times are at most ${TASK_TIME_MAX} characters`;
  // Whole numbers the apps can hold (the desktop's u32, the phones' Int).
  if (!Number.isInteger(t.number) || t.number < 1 || t.number > TASK_NUMBER_MAX || !Number.isSafeInteger(t.rev) || t.rev < 1) return 'bad number or rev';
  if (t.order !== undefined && !Number.isFinite(t.order)) return 'bad order';
  if (taskBytes(t) > TASK_DOC_MAX) return `a task is at most ${TASK_DOC_MAX} bytes in all`;
  return undefined;
}
