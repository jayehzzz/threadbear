// The saved views list's limits as the user's synced preferences keep it
// (`userPrefs.taskViews`), as docs/protocol/task-workspace.md, "Saved views (desktop)" says:
// checked by convex/lib.ts saveUserPrefs and by the runner before it sends a
// patch. And a sentence for a view the website asks a runner to read
// (convex/phone.ts parseView, the runner's tasks.parseView). Only the shape and the size: what's inside a view stays
// open, so one a newer app wrote (keys it added, clauses or groups this
// version can't read, a layout) is stored as it came. Plain TypeScript with no
// imports, so the backend can import it as it does project-task-limits.ts.
const TASK_VIEWS_MAX = 50;
const TASK_VIEW_NAME_MAX = 40;
const TASK_VIEW_BYTES_MAX = 16 * 1024;
// A view's sentence, as tasks.parseView takes it.
export const VIEW_TEXT_MAX = 500;
const TASK_VIEWS_BYTES_MAX = 256 * 1024;
const TASK_VIEW_ID = /^v_[a-z0-9]{6,20}$/;
const encoder = new TextEncoder();

export type TaskViewPref = { id: string; name: string; [key: string]: unknown };

function jsonBytes(v: unknown): number {
  return encoder.encode(JSON.stringify(v)).length;
}

/** Why a saved views list can't be kept, in words for the error; undefined when it can. Never trims: a list over a limit is refused whole. */
export function findTaskViewsProblem(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return 'taskViews must be a list of views';
  if (raw.length > TASK_VIEWS_MAX) return `taskViews must have at most ${TASK_VIEWS_MAX} views, not ${raw.length}`;
  const ids = new Set<string>();
  for (const [i, view] of raw.entries()) {
    if (!view || typeof view !== 'object' || Array.isArray(view)) return `taskViews[${i}] must be an object`;
    const { id, name } = view as Record<string, unknown>;
    if (typeof id !== 'string' || !TASK_VIEW_ID.test(id)) return `taskViews[${i}].id must be "v_" and 6 to 20 of a-z0-9`;
    if (ids.has(id)) return `taskViews has two views with the id ${id}`;
    ids.add(id);
    const chars = typeof name === 'string' ? [...name].length : 0;
    if (chars < 1 || chars > TASK_VIEW_NAME_MAX) return `taskViews[${i}].name must be 1 to ${TASK_VIEW_NAME_MAX} characters`;
    if (jsonBytes(view) > TASK_VIEW_BYTES_MAX) return `the view ${id} is over ${TASK_VIEW_BYTES_MAX / 1024} KB`;
  }
  if (jsonBytes(raw) > TASK_VIEWS_BYTES_MAX) return `taskViews is over ${TASK_VIEWS_BYTES_MAX / 1024} KB`;
  return undefined;
}

/** Why the website's parseView can't be queued, in words for the error; undefined when it can. Only the size here: the runner reads `current` strictly itself (task-views.ts readCurrentView). */
export function findParseViewProblem(text: string, current: unknown): string | undefined {
  if (!text.trim() || text.length > VIEW_TEXT_MAX) return `text must be 1 to ${VIEW_TEXT_MAX} characters`;
  if (current === undefined || current === null) return undefined;
  if (typeof current !== 'object' || Array.isArray(current)) return 'current must be a view: { name, filter, sort?, group? }';
  if (jsonBytes(current) > TASK_VIEW_BYTES_MAX) return `current is over ${TASK_VIEW_BYTES_MAX / 1024} KB`;
  return undefined;
}
