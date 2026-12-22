// The Tasks page on sample tasks with no backend (web/tasks-fixture.html), for
// checking its list, menus and folds with no runner. Ticks and saves go
// nowhere. ?dark=1 for the dark look, ?activity=1 for a task's activity
// timeline on its own, ?views=1 for the Mac's synced saved views, changed
// here with a pretend save (?savefail=1 refuses it) and a pretend Mac that
// reads a few sentences (?reading=offline or old for one that can't). What
// it would have saved is in window.__viewsSaved. Dev only.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConvexProvider, ConvexReactClient } from 'convex/react';
import { TasksPage } from './task-workspace';
import { ActivityTimeline } from './task-activity-view';
import type { ProjectTask } from './project-tasks';
import type { ParseReply } from './task-view-edit';
import type { Reading, ViewParser } from './view-parse';
import type { SavedViews } from './view-top';
import './styles.css';

const HOUR = 3_600_000;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
// A local day, `days` from today, as a due date.
const day = (days: number) => {
  const d = new Date(Date.now() + days * 24 * HOUR);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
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
  task('Renew the domain for the blog', 1, { projectId: 'unfiled', priority: 'urgent', list: 'Up next' }),
  task('Book the car in for a service', 1, { projectId: 'unfiled', priority: 'medium', tags: ['weekday'], due: day(0) }),
  task('Export the walkthrough video', 1, { tags: ['video'], due: day(0), priority: 'medium' }),
  task('Get the bike brakes fixed', 1, { projectId: 'unfiled', priority: 'high', tags: ['weekend'], due: day(0) }),
  task('Go into Jaycar for the gift', 1, { projectId: 'unfiled', priority: 'medium', tags: ['weekend'], due: day(-1) }),
  task('Plant lettuce seeds in the beds outside', 1, { projectId: 'unfiled', priority: 'high', tags: ['weekend'], due: day(-2), list: 'Backlog' }),
];

const params = new URLSearchParams(location.search);

// The Mac's list as it syncs it, with a view and clauses from a newer app
// that the page keeps as they are.
const viewList: unknown[] = [
  { id: 'v_needsyou', name: 'Needs you', filter: { all: [{ field: 'status', op: 'is', values: ['needsYou'] }] } },
  { id: 'v_pressing', name: 'Pressing', builtin: 'pressing', filter: { all: [] } },
  { id: 'v_upnext', name: 'Up next', filter: { all: [{ field: 'status', op: 'is', values: ['todo'] }, { field: 'list', op: 'is', values: ['Up next'] }] } },
  { id: 'v_backlog', name: 'Backlog', filter: { all: [{ field: 'status', op: 'is', values: ['todo'] }, { field: 'list', op: 'is', values: ['Backlog'] }] } },
  { id: 'v_noproject', name: 'No project', filter: { all: [{ field: 'project', op: 'is', values: ['none'] }] } },
  { id: 'v_duenow', name: 'Due now', layout: 'columns', filter: { all: [{ any: [{ field: 'due', op: 'is', values: ['overdue', 'today'] }, { field: 'priority', op: 'is', values: ['urgent'] }] }, { field: 'estimate', op: 'is', values: ['small'] }] } },
  { id: 'v_garden', name: 'garden', filter: { all: [{ field: 'tag', op: 'is', values: ['garden'] }] } },
  { id: 'v_weekday', name: 'weekday', filter: { all: [{ field: 'status', op: 'isNot', values: ['done'] }, { any: [{ field: 'due', op: 'is', values: ['overdue', 'today'] }, { field: 'priority', op: 'is', values: ['urgent'] }] }, { field: 'tag', op: 'is', values: ['weekday'] }] } },
  { id: 'v_either', name: 'Weekday or urgent', filter: { any: [{ field: 'tag', op: 'is', values: ['weekday'] }, { all: [{ field: 'priority', op: 'is', values: ['high'] }, { field: 'due', op: 'is', values: ['any'] }] }] } },
  { id: 'v_done', name: 'Done this week', sort: 'changed', filter: { all: [{ field: 'status', op: 'is', values: ['done'] }, { field: 'changed', op: 'is', values: ['last7Days'] }] } },
  { id: 'v_newer', name: 'From a newer app', kind: 'board', filter: 'not a filter yet' },
];

const urgentClause = { field: 'priority', op: 'is', values: ['urgent'] };
const notBacklog = { field: 'list', op: 'isNot', values: ['Backlog'] };
const filterOf = (current?: Record<string, unknown>) => {
  const filter = current?.filter as { all?: unknown[]; any?: unknown[] } | undefined;
  return filter?.any?.length ? filter.any : (filter?.all ?? []);
};

// What the pretend Mac makes of a sentence.
function answer(text: string, current?: Record<string, unknown>): ParseReply {
  const said = text.trim().toLowerCase();
  if (current) {
    const all = filterOf(current);
    const name = String(current.name);
    if (said.startsWith('also anything urgent')) return { view: { name, filter: { all: [{ any: [...all, urgentClause] }] } }, unused: [], changed: true };
    if (said.startsWith('not in the backlog')) return { view: { name, filter: { all: [...all, notBacklog] } }, unused: said.includes('by friday') ? ['by friday'] : [], changed: true };
    if (said.startsWith('sort by priority')) return { view: { name, filter: { all }, sort: 'priority' }, unused: [], changed: true };
    return { unused: [text], reason: 'Couldn’t tell what to change from that.', changed: true };
  }
  if (said.startsWith('high priority with no due date')) return { view: { name: 'High, no date', filter: { all: [{ field: 'priority', op: 'is', values: ['high'] }, { field: 'due', op: 'is', values: ['none'] }] } }, unused: [] };
  if (said.startsWith('overdue or due this week')) return { view: { name: 'Due this week', filter: { all: [{ field: 'due', op: 'is', values: ['overdue', 'thisWeek'] }, notBacklog] } }, unused: [] };
  if (said.startsWith('things agents added')) return { view: { name: 'Quiet agent tasks', filter: { all: [{ field: 'addedBy', op: 'is', values: ['agent'] }, { field: 'changed', op: 'isNot', values: ['last30Days'] }] } }, unused: [] };
  return { unused: [text], reason: 'Couldn’t tell which tasks that means.' };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reading = (params.get('reading') ?? 'yes') as Reading;
const parser: ViewParser = {
  reading,
  async parse(text, current) {
    await sleep(900);
    return answer(text, current);
  },
};
let rev = 1;
const saved: SavedViews = {
  list: viewList,
  rev,
  async save(list) {
    await sleep(250);
    if (params.get('savefail') === '1') throw new Error('the backend refused it');
    (window as unknown as { __viewsSaved: unknown[] }).__viewsSaved = list;
    return (rev += 1);
  },
  parser,
};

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
        <TasksPage token="fixture" runnerId="mac" live={tasks} names={new Map([['p_app', 'Uploader'], ['p_site', 'Website']])} threads={[]} saved={params.get('views') === '1' ? saved : undefined} finished={[{ taskId: 't5', threadId: 'th2' }]} />
      </main>}
    </ConvexProvider>
  </StrictMode>,
);
