// A project task's limits (docs/protocol/projects.md, "Tasks"), checked by
// convex/sync.ts putProjectTasks and by the runner before it writes. Plain
// TypeScript with no imports, so the backend can import it as it does
// schedule-authority.ts.
export const MAX_TASKS_PER_CALL = 50;
// What sync:projectTasks reads at most.
export const MAX_TASKS_PER_RUNNER = 4000;
export const TASK_TITLE_MAX = 80;
export const TASK_TEXT_MAX = 2000;
export const TASK_OPTIONS_MAX = 8;
export const TASK_THREADS_MAX = 20;

type Task = { id: string; title: string; details?: string; answer?: string; options?: { label: string; does?: string }[]; threadIds: string[]; parentId?: string; number: number; rev: number };

export function badProjectTask(t: Task): string | undefined {
  if (!/^t_[a-z0-9]{6,20}$/.test(t.id)) return 'bad id';
  if (!t.title.trim() || t.title.length > TASK_TITLE_MAX) return `the title must be 1 to ${TASK_TITLE_MAX} characters`;
  if ((t.details?.length ?? 0) > TASK_TEXT_MAX || (t.answer?.length ?? 0) > TASK_TEXT_MAX) return `details and answer are at most ${TASK_TEXT_MAX} characters`;
  if ((t.options?.length ?? 0) > TASK_OPTIONS_MAX || t.options?.some((o) => !o.label.trim() || o.label.length > 240 || (o.does?.length ?? 0) > 1000)) return `at most ${TASK_OPTIONS_MAX} options, each a label of up to 240 characters`;
  if (t.threadIds.length > TASK_THREADS_MAX) return `at most ${TASK_THREADS_MAX} threads`;
  if (t.parentId === t.id) return 'a task cannot be its own parent';
  if (!Number.isInteger(t.number) || t.number < 1 || !Number.isInteger(t.rev) || t.rev < 1) return 'bad number or rev';
  return undefined;
}
