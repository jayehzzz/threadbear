// What a task change says in its history (task-activity.ts), in the words
// the runner and the backend's phone:updateTask both use, so the timeline
// reads the same whoever made the change. Plain TypeScript with no imports,
// so the backend can import it as it does project-task-limits.ts.
type TaskState = 'todo' | 'doing' | 'waiting' | 'done' | 'dropped';
type ChangedTask = {
  title: string;
  state: TaskState;
  threadIds: string[];
  priority?: string;
  list?: string;
  due?: string;
  kind?: string;
  type?: string;
  owner?: { kind: string; name?: string };
  projectIds?: string[];
  tags?: string[];
  details?: string;
  parentId?: string;
  answer?: string;
  options?: unknown;
  links?: unknown;
  order?: number;
};

const labels: Record<TaskState, string> = { todo: 'To do', doing: 'In progress', waiting: 'Waiting', done: 'Done', dropped: 'Dropped' };

export function listTaskChanges(t: ChangedTask, before?: ChangedTask): string[] {
  if (!before) return ['Created ' + t.title];
  const changes: string[] = [];
  if (before.state !== t.state) changes.push(labels[before.state] + ' → ' + labels[t.state]);
  if (before.title !== t.title) changes.push('Renamed “' + before.title + '” to “' + t.title + '”');
  if (before.threadIds.some((id) => !t.threadIds.includes(id))) changes.push('Unlinked thread');
  if (t.threadIds.some((id) => !before.threadIds.includes(id))) changes.push('Linked thread');
  for (const key of ['priority', 'list', 'due', 'kind', 'type'] as const) {
    if (t[key] !== before[key]) changes.push(key + ' ' + (before[key] ?? 'none') + ' → ' + (t[key] ?? 'none'));
  }
  const owner = (task: ChangedTask) => (task.owner?.kind === 'person' ? task.owner.name : (task.owner?.kind ?? 'unassigned'));
  if (owner(t) !== owner(before)) changes.push('Owner ' + owner(before) + ' → ' + owner(t));
  for (const [key, label] of [
    ['projectIds', 'projects'],
    ['tags', 'tags'],
    ['details', 'description'],
    ['parentId', 'parent'],
    ['answer', 'answer'],
    ['options', 'options'],
    ['links', 'links'],
    ['order', 'order'],
  ] as const) {
    if (JSON.stringify(t[key]) !== JSON.stringify(before[key])) changes.push('Changed ' + label);
  }
  return changes;
}

// One history entry's body for all of a change's parts, as the runner joins them.
export function describeTaskChanges(changes: string[]): string {
  return changes.join(' · ').slice(0, 2000);
}
