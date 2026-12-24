// The signed-in website on sample threads and tasks with no backend
// (web/inbox-fixture.html), for checking tasks in the Inbox: their rows, the
// counts, a tick and the link to the Tasks page. A pretend client answers the
// queries below and nothing else (the rest stay loading). ?dark=1 for the
// dark look, ?refuse=1 to refuse a tick, ?few=1 for three tasks, ?off=1 for
// no view ticked for the Inbox, ?quiet=1 for no threads in it. Dev only.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ConvexProvider, type ConvexReactClient } from 'convex/react';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { App } from './App';
import type { ProjectTask, TaskState } from './project-tasks';
import './styles.css';

const params = new URLSearchParams(location.search);
const on = (name: string) => params.get(name) === '1';
if (on('dark')) document.documentElement.dataset.theme = 'dark';
// What the sign-in would have kept (token.ts), for this dev server's address only.
localStorage.setItem('threadbear.token', 'fixture');

const day = (days: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
let number = 40;
const task = (title: string, over: Partial<ProjectTask> = {}): ProjectTask => {
  number += 1;
  return { id: `t_${number}`, number, type: 'task', title, state: 'todo', projectId: 'p_app', threadIds: [], order: number, rev: 1, by: 'you', ...over };
};
let tasks = [
  task('Book the car in for a service', { projectId: 'unfiled', due: day(0) }),
  task('Renew the domain for the blog before it lapses at the end of the month', { projectId: 'p_site', priority: 'urgent', due: day(-3) }),
  task('Make uploads resume after a crash', { state: 'doing', priority: 'high', threadIds: ['th1'] }),
  task('Pick a sidebar layout for tasks', { type: 'question', priority: 'high', projectIds: ['p_app', 'p_site'] }),
  task('Compare SQLite and plain files', { priority: 'high', due: day(3) }),
  task('Post the presents', { projectId: 'unfiled', priority: 'high', due: day(12) }),
  task('Fix the sync bug', { state: 'waiting', priority: 'high' }),
  task('Write the release notes', { projectId: 'p_site', priority: 'high' }),
  task('Tidy the old screenshots', { priority: 'low' }),
];
if (on('few')) tasks = tasks.slice(0, 3);

const thread = (threadId: string, title: string, minutesAgo: number, over: object = {}) => ({
  threadId, title, preview: '', cwd: '/code/uploader', runnerId: 'mac', status: 'idle', needsYou: false, unread: false, lastActivityMs: Date.now() - minutesAgo * 60_000, projects: [{ id: 'p_app', title: 'Uploader' }], ...over,
});
const threads = [
  ...(on('quiet') ? [] : [
    thread('th1', 'Uploads that survive a crash', 4, { needsYou: true, unread: true }),
    thread('th2', 'Why the thumbnails are blurry', 50, { unread: true }),
    thread('th3', 'Tidy the settings page', 300),
  ]),
  thread('th4', 'Speed up the search', 1, { status: 'running', working: 'Reading the index code' }),
];

const either = { any: [{ field: 'due', op: 'is', values: ['overdue', 'today'] }, { field: 'priority', op: 'is', values: ['urgent', 'high'] }] };
const answers: Record<string, () => unknown> = {
  'phone:me': () => ({ id: 'fixture', apiVersion: 166 }),
  'phone:threadsAt': () => ({ at: Date.now(), rows: threads }),
  'phone:threadsSince': () => ({ rows: [], gone: [] }),
  'phone:counts': () => ({ hibernating: 0, den: 0 }),
  'phone:wakes': () => [],
  'phone:runners': () => [{ runnerId: 'mac', name: 'studio', lastSeenAt: Date.now(), main: true, taskWorkspace: true, taskBadges: [] }],
  'phone:projects': () => [{ runnerId: 'mac', id: 'p_app', title: 'Uploader' }, { runnerId: 'mac', id: 'p_site', title: 'Website' }],
  'phone:allTasks': () => tasks,
  'phone:taskActivity': () => ({ items: [] }),
  // Two views that share tasks, so each has to be listed once.
  'phone:userPrefs': () => ({
    taskViews: [
      { id: 'v_now', name: 'Due now', filter: { all: [either] }, ...(on('off') ? {} : { inbox: true }) },
      { id: 'v_high', name: 'High', filter: { all: [{ field: 'priority', op: 'is', values: ['high'] }] }, ...(on('off') ? {} : { inbox: true }) },
      { id: 'v_low', name: 'Low', filter: { all: [{ field: 'priority', op: 'is', values: ['low'] }] } },
    ],
    revs: { taskViews: 1 },
  }),
};

// Each answer is kept until something changes, as a query's result must be the
// same object between renders.
const kept = new Map<string, unknown>();
const listeners = new Set<() => void>();
const client = {
  watchQuery: (query: FunctionReference<'query'>) => ({
    onUpdate: (update: () => void) => {
      listeners.add(update);
      return () => listeners.delete(update);
    },
    localQueryResult: () => {
      const name = getFunctionName(query);
      if (!kept.has(name)) kept.set(name, answers[name]?.());
      return kept.get(name);
    },
    journal: () => undefined,
  }),
  mutation: async (mutation: FunctionReference<'mutation'>, args: { taskId?: string; state?: TaskState }) => {
    await new Promise((r) => setTimeout(r, 600));
    if (getFunctionName(mutation) !== 'phone:setTaskState') return undefined;
    if (on('refuse')) throw new Error('the backend refused it');
    tasks = tasks.map((t) => (t.id === args.taskId ? { ...t, state: args.state!, rev: t.rev + 1 } : t));
    kept.delete('phone:allTasks');
    listeners.forEach((l) => l());
    return 2;
  },
  connectionState: () => ({ isWebSocketConnected: true }),
} as unknown as ConvexReactClient;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConvexProvider client={client}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
