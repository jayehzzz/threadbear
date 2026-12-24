// Tasks in the Inbox: the open tasks of the saved views turned on for it, over
// its threads (inbox-tasks.ts has the rules). A row's circle marks the task
// done and a click opens it on the Tasks page. The Mac says which views: here
// they're only read. One provider, as the sidebar lists them and the rail's
// Threads button counts them.
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../convex/_generated/api';
import { useClock } from './clock';
import * as Icon from './icons';
import { useInbox } from './inbox';
import { countShown, describeDue, findTasksRunner, listInboxTasks, showsInInbox } from './inbox-tasks';
import { useLiveQuery } from './live';
import { projectLabel, shownOf, threadLive, withTicks, type ProjectTask, type Shown } from './project-tasks';
import { useTicks } from './project-tasks-view';
import { go, viewPath } from './route';
import { build, wakesOf } from './sections';
import { Mark } from './task-mark';
import { getViewClock, readTaskViews } from './task-views';

type InboxTasks = {
  tasks: ProjectTask[];
  show: (t: ProjectTask) => Shown;
  projects: ReadonlyMap<string, string>;
  now: number;
  tick: (t: ProjectTask) => void;
  problem?: string;
  dismiss: () => void;
};

const NONE: ProjectTask[] = [];
const Tasks = createContext<InboxTasks | undefined>(undefined);

export const useInboxTaskCount = () => useContext(Tasks)?.tasks.length ?? 0;

export function InboxTasksProvider({ token, children }: { token: string; children: ReactNode }) {
  const inbox = useInbox();
  const now = useClock();
  const runner = findTasksRunner(useLiveQuery(api.phone.runners, { token }));
  const runnerId = runner?.runnerId;
  const prefs = useLiveQuery(api.phone.userPrefs, runnerId ? { token } : 'skip');
  const views = useMemo(() => readTaskViews(prefs?.taskViews).filter(showsInInbox), [prefs]);
  // Nothing more is read until a view is turned on.
  const feeding = views.length > 0;
  const live = useLiveQuery(api.phone.allTasks, runnerId && feeding ? { token, runnerId } : 'skip');
  const projects = useLiveQuery(api.phone.projects, feeding ? { token } : 'skip');
  const wakes = useLiveQuery(api.phone.wakes, feeding ? { token } : 'skip');
  const { ticks, problem, setProblem, tick } = useTicks(token, runnerId ?? '');
  const finished = runner?.agentFinished;

  const listed = useMemo(() => {
    const byId = new Map((inbox ?? []).map((r) => [r.threadId, r]));
    const show = (t: ProjectTask) =>
      shownOf(t, (id) => {
        const row = byId.get(id);
        return row ? threadLive(row) : undefined;
      });
    if (!feeding || !live || !inbox) return { tasks: NONE, show };
    const waiting = build(inbox, now, wakesOf(wakes ?? []), 'needsYou').inbox.map((r) => r.threadId);
    return { tasks: listInboxTasks(views, withTicks(live, ticks), show, finished ?? [], waiting, getViewClock(now)), show };
  }, [inbox, now, feeding, live, wakes, views, ticks, finished]);
  const names = useMemo(() => new Map((projects ?? []).filter((p) => p.runnerId === runnerId).map((p) => [p.id, p.title])), [projects, runnerId]);

  return <Tasks value={{ ...listed, projects: names, now, tick, problem, dismiss: () => setProblem(undefined) }}>{children}</Tasks>;
}

// The rows over the Inbox's threads.
export function InboxTaskRows() {
  const inbox = useContext(Tasks);
  const [all, setAll] = useState(false);
  if (!inbox) return null;
  const { tasks, problem } = inbox;
  const { shown, more } = countShown(tasks.length, all);
  const words = more > 0 ? `Show ${more} more tasks` : 'Show fewer tasks';
  return (
    <>
      {problem ? (
        <div className="tasks-problem" role="alert">
          {problem}
          <button className="clear" title="Dismiss this note" aria-label="Dismiss this note" onClick={inbox.dismiss}>
            <Icon.Close />
          </button>
        </div>
      ) : null}
      {tasks.length ? (
        <ul className="list inbox-tasks" aria-label="Tasks">
          {tasks.slice(0, shown).map((t) => (
            <InboxTaskRow key={t.id} task={t} inbox={inbox} />
          ))}
        </ul>
      ) : null}
      {more > 0 || countShown(tasks.length, false).more > 0 ? (
        <button className="more-row" title={words} aria-expanded={all} onClick={() => setAll(!all)}>
          <Icon.More />
          {words}
        </button>
      ) : null}
    </>
  );
}

function InboxTaskRow({ task: t, inbox }: { task: ProjectTask; inbox: InboxTasks }) {
  const due = describeDue(t.due, inbox.now);
  const settles = t.type === 'question' ? `Mark #${t.number} settled` : `Mark #${t.number} done`;
  const path = viewPath('tasks', t.id);
  return (
    <li>
      <button className="task-tick" title={settles} aria-label={settles} onClick={() => inbox.tick(t)}>
        <Mark status={inbox.show(t).status} question={t.type === 'question'} />
      </button>
      <a
        href={path}
        className="row"
        title={t.title}
        aria-label={`Open task #${t.number} ${t.title}`}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return;
          e.preventDefault();
          go(path);
        }}
      >
        <span className="row-top">
          <span className="title">{t.title}</span>
          {due ? <span className={`when ${due.tone}`}>{due.text}</span> : null}
        </span>
        <span className="sub">
          #{t.number} · {projectLabel(t, inbox.projects)}
        </span>
      </a>
    </li>
  );
}
