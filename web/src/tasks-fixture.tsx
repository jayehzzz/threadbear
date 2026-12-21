// The Tasks page on sample tasks with no backend (web/tasks-fixture.html), for
// checking its list, menus and folds with no runner. Ticks and saves go
// nowhere. ?dark=1 for the dark look, ?activity=1 for a task's activity
// timeline on its own, ?views=1 for the Mac's synced saved views. Dev only.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConvexProvider, ConvexReactClient } from 'convex/react';
import { TasksPage } from './task-workspace';
import { ActivityTimeline } from './task-activity-view';
import type { ProjectTask } from './project-tasks';
import { readTaskViews } from './task-views';
import './styles.css';

const HOUR = 3_600_000;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
let n = 0;
const task = (title: string, hoursAgo: number, over: Partial<ProjectTask> = {}): ProjectTask => {
  n += 1;
  return { id: `t${n}`, number: n, type: 'task', title, state: 'todo', projectId: 'p_app', threadIds: [], order: n, rev: 1, by: 'you', createdAt: iso(hoursAgo), updatedAt: iso(hoursAgo), ...over };
};

const tasks: ProjectTask[] = [
  task('Make uploads resume after a crash', 8, { owner: { kind: 'you' }, threadIds: ['th1'], details: 'Resume chunked uploads from the last good chunk.' }),
  task('Retry with backoff', 7, { parentId: 't1', state: 'done', by: 'agent' }),
  task('Keep the chunk map on disk', 6, { parentId: 't1', by: 'agent', details: 'Why: a crash loses the map today.' }),
  task('Log every retry', 600, { parentId: 't1', by: 'agent' }),
  task('Compare SQLite and plain files', 4, { list: 'Backlog', priority: 'high', threadIds: ['th2'] }),
  task('Relay keys', 5, { state: 'waiting', due: '2026-12-22' }),
  task('Pick a sidebar layout for tasks', 9, { type: 'question', projectIds: ['p_app', 'p_site'] }),
  task('Write the release notes', 30, { state: 'done', projectId: 'p_site' }),
  task('Order more compost', 2, { projectId: 'unfiled', tags: ['garden'] }),
];

const views = readTaskViews([
  { id: 'v_needs', name: 'Needs you', filter: { all: [{ field: 'status', op: 'is', values: ['needsYou'] }] } },
  { id: 'v_pressing', name: 'Pressing', builtin: 'pressing', filter: { all: [] } },
  { id: 'v_backlog', name: 'Backlog', filter: { all: [{ field: 'status', op: 'is', values: ['todo'] }, { field: 'list', op: 'is', values: ['Backlog'] }] } },
  { id: 'v_garden', name: 'garden', filter: { all: [{ field: 'tag', op: 'is', values: ['garden'] }] } },
  { id: 'v_done', name: 'Done this week', sort: 'changed', filter: { all: [{ field: 'status', op: 'is', values: ['done'] }, { field: 'changed', op: 'is', values: ['last7Days'] }] } },
]);

if (new URLSearchParams(location.search).get('dark') === '1') document.documentElement.dataset.theme = 'dark';

// A task's history, as the runner writes it: the one with no model is from
// before models were recorded.
const by = { by: 'agent' as const, provider: 'claude', model: 'claude-opus-5-5', threadId: 'th1' };
const activity = [
  { id: 'a1', taskId: 't1', kind: 'created' as const, body: 'Created Make uploads resume after a crash', by: 'you' as const, createdAt: iso(30) },
  { id: 'a2', taskId: 't1', kind: 'updated' as const, body: 'To do → In progress', by: 'agent' as const, createdAt: iso(26), threadId: 'th1' },
  { id: 'a3', taskId: 't1', kind: 'updated' as const, body: 'priority medium → high · due 2026-12-14 → 2026-12-21', ...by, createdAt: iso(9) },
  { id: 'a4', taskId: 't1', kind: 'updated' as const, body: 'In progress → Waiting · Linked thread', ...by, createdAt: iso(8) },
  { id: 'a5', taskId: 't1', kind: 'comment' as const, body: 'Waiting on the relay keys before the resume path can be tested end to end.', ...by, createdAt: iso(8) },
  { id: 'a6', taskId: 't1', kind: 'comment' as const, body: 'Keys are in, go ahead.', by: 'you' as const, createdAt: iso(3) },
  { id: 'a7', taskId: 't1', kind: 'updated' as const, body: 'Waiting → Done', by: 'agent' as const, provider: 'codex', model: 'gpt-6.2-sol', threadId: 'th2', createdAt: iso(1) },
  { id: 'a8', taskId: 't1', kind: 'comment' as const, body: 'Resumes from the last good chunk now.', by: 'agent' as const, provider: 'codex', model: 'gpt-6.2-sol', threadId: 'th2', createdAt: iso(1) },
];

// A client that never connects: the page's ticks and saves need one to exist.
const client = new ConvexReactClient('https://fixture.invalid', { skipConvexDeploymentUrlCheck: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConvexProvider client={client}>
      {new URLSearchParams(location.search).get('activity') === '1' ? (
        <aside className="task-history">
          <ActivityTimeline items={activity} />
        </aside>
      ) : <main className="workspace">
        <TasksPage token="fixture" runnerId="mac" live={tasks} names={new Map([['p_app', 'Uploader'], ['p_site', 'Website']])} threads={[]} views={new URLSearchParams(location.search).get('views') === '1' ? views : undefined} />
      </main>}
    </ConvexProvider>
  </StrictMode>,
);
