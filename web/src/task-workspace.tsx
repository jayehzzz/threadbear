// A runner opts in on its heartbeat. Everything here talks to Convex, even
// while the runner is asleep. Saving a thought never queues an agent turn.
import { useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { useInbox } from './inbox';
import type { ThreadRow } from './sections';
import { errorText } from './command';
import { Mark, useTicks } from './project-tasks-view';
import { cleanTitle, isClosed, statusOf, threadLive, withTicks, TASK_TITLE_MAX, type ProjectTask, type Status } from './project-tasks';
import { counts, GROUPS, lines, loadView, quietKey, rows, saveView, sections, SORTS, VIEW_DEFAULT, when, workspaceGroup, type Line, type Show, type View } from './task-view';
import { MenuChoice, Pop } from './menu';
import { useClock } from './clock';
import { threadPath } from './route';
import * as Icon from './icons';
import { ActivityTimeline } from './task-activity-view';
import { applySavedView, findSavedView, getViewChoice, getViewClock, matchesView, readTaskViews, resolveFilter, type TaskView } from './task-views';

type Runner = { token: string; runnerId: string };
type Projects = Map<string, string>;
type HistoryPage = FunctionReturnType<typeof api.phone.taskActivity>;

function memberships(task: ProjectTask): string[] {
  return task.projectIds ?? (task.projectId && task.projectId !== 'unfiled' ? [task.projectId] : []);
}

function labels(task: ProjectTask, projects: Projects): string {
  const names = memberships(task).map((id) => projects.get(id) ?? 'Archived project');
  return [...(names.length ? names : ['No project']), ...(task.tags ?? [])].join(' · ');
}

export function TaskWorkspace({ token }: { token: string }) {
  const enabled = useLiveQuery(api.phone.runners, { token })?.filter((r) => r.taskWorkspace);
  const [chosen, choose] = useState('');
  if (!enabled) return <div className="muted pad">Loading…</div>;
  const runner = enabled.find((r) => r.runnerId === chosen) ?? enabled.find((r) => r.main) ?? enabled[0];
  if (!runner) return <div className="muted pad">Turn on the Tasks experiment on your Mac to use this page.</div>;
  return (
    <main className="workspace">
      {enabled.length > 1 ? (
        <select title="Whose tasks to show" aria-label="Runner" value={runner.runnerId} onChange={(e) => choose(e.target.value)}>
          {enabled.map((r) => <option key={r.runnerId} value={r.runnerId}>{r.name}</option>)}
        </select>
      ) : null}
      <RunnerTasks key={runner.runnerId} token={token} runnerId={runner.runnerId} />
    </main>
  );
}

function RunnerTasks({ token, runnerId }: Runner) {
  const live = useLiveQuery(api.phone.allTasks, { token, runnerId });
  const projects = useLiveQuery(api.phone.projects, { token });
  const prefs = useLiveQuery(api.phone.userPrefs, { token });
  const threads = (useInbox() ?? []).filter((t) => t.runnerId === runnerId);
  if (!live || !projects || prefs === undefined) return <div className="muted pad">Loading…</div>;
  const names = new Map(projects.filter((p) => p.runnerId === runnerId).map((p) => [p.id, p.title]));
  // The Mac's saved views, once it has synced any (an empty list too).
  const views = prefs?.taskViews === undefined ? undefined : readTaskViews(prefs.taskViews);
  return <TasksPage token={token} runnerId={runnerId} live={live} names={names} threads={threads} views={views} />;
}

// The page itself, given the runner's tasks (web/tasks-fixture.html shows it
// on sample ones). With the synced saved views, the select offers them in
// place of No project and the tags.
export function TasksPage({ token, runnerId, live, names, threads, views }: Runner & { live: ProjectTask[]; names: Projects; threads: ThreadRow[]; views?: TaskView[] }) {
  const [selected, select] = useState<string>();
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [view, keepView] = useState(loadView);
  const now = useClock();
  const setView = (v: View) => {
    keepView(v);
    saveView(v);
  };
  const tags = [...new Set(live.flatMap((t) => t.tags ?? []))].sort();
  const task = live.find((t) => t.id === selected);
  const query = search.trim().toLowerCase();
  const byId = new Map(threads.map((t) => [t.threadId, t]));
  const status = (t: ProjectTask) => statusOf(t, (id) => {
    const row = byId.get(id);
    return row ? threadLive(row) : undefined;
  });
  const choice = resolveFilter(filter, views);
  const saved = findSavedView(choice, views);
  const clock = getViewClock(now);
  const shown = live.filter((t) => {
    if (query && ![t.title, t.details, labels(t, names), '#' + t.number].join(' ').toLowerCase().includes(query)) return false;
    if (!choice) return true;
    if (saved) return matchesView(saved, t, status(t), clock);
    if (choice === 'unfiled') return !memberships(t).length;
    if (choice.startsWith('tag:')) return t.tags?.includes(choice.slice(4));
    return memberships(t).includes(choice);
  });
  const c = counts(shown.map((t) => [t, status(t)]), now);
  return (
    <div className={'workspace-panes' + (task ? ' has-detail' : '')}>
      <section className="workspace-list">
        <header>
          <h1>Tasks</h1>
          <span className="muted task-counts">
            <span title="Tasks here that aren't done or dropped">{c.open} open</span>
            {c.needsYou ? <span title="Open tasks here waiting on you">{c.needsYou} {c.needsYou === 1 ? 'needs' : 'need'} you</span> : null}
            {c.addedThisWeek ? <span title="Tasks here added in the last 7 days">{c.addedThisWeek} added this week</span> : null}
          </span>
          <select title={views ? 'Filter by view or project' : 'Filter by project or tag'} aria-label="Filter tasks" value={choice} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All tasks</option>
            {views ? (
              views.map((v) => <option key={v.id} value={getViewChoice(v)}>{v.name}</option>)
            ) : <option value="unfiled">No project</option>}
            <optgroup label="Projects">{[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
            {views ? null : <optgroup label="Tags">{tags.map((tag) => <option key={tag} value={'tag:' + tag}>{tag}</option>)}</optgroup>}
          </select>
          <input type="search" title="Search by title, number, details, project or tag" aria-label="Search tasks" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tasks" />
        </header>
        <div className="task-capture-row">
          <Capture token={token} runnerId={runnerId} projects={names} saved={(id) => { setFilter(''); setSearch(''); select(id); }} />
          <ViewMenus view={view} setView={setView} saved={saved} />
        </div>
        {shown.length ? (
          <WorkspaceList token={token} runnerId={runnerId} now={now} all={live} shown={shown} status={status} view={applySavedView(view, saved)} showClosed={() => setView({ ...view, show: { ...view.show, closed: true } })} projects={names} selected={selected} select={select} />
        ) : <p className="muted">{live.length ? 'No matching tasks.' : 'Add a task to come back to later.'}</p>}
      </section>
      {task ? <TaskHistory key={task.id} token={token} runnerId={runnerId} task={task} projects={names} close={() => select(undefined)} /> : null}
    </div>
  );
}

const SWITCHES: { key: keyof Show; label: string }[] = [
  { key: 'closed', label: 'Done and dropped' },
  { key: 'subtaskRows', label: 'Subtasks as their own rows' },
  { key: 'agentAdded', label: 'Tasks agents added' },
];

// The three small menus beside the add box, as on the Mac: which tasks show,
// their order, and their headings. Each is blue while it's off its default.
// A saved view's own sort or grouping holds while it's open, so that menu
// goes (only the Mac changes a view).
function ViewMenus({ view, setView, saved }: { view: View; setView: (v: View) => void; saved?: TaskView }) {
  const showing = SWITCHES.some(({ key }) => view.show[key] !== VIEW_DEFAULT.show[key]);
  return (
    <div className="task-tools">
      <Pop title="Choose which tasks show" icon={<Icon.Filter />} lit={showing}>
        {() =>
          SWITCHES.map(({ key, label }) => (
            <MenuChoice key={key} toggle icon={<Icon.Check />} label={label} on={view.show[key]} pick={() => setView({ ...view, show: { ...view.show, [key]: !view.show[key] } })} />
          ))
        }
      </Pop>
      {saved?.sort ? null : <Pop title={`Sort tasks: ${SORTS.find((s) => s.sort === view.sort)?.label}`} icon={<Icon.Sort />} lit={view.sort !== VIEW_DEFAULT.sort}>
        {(close) =>
          SORTS.map(({ sort, label }) => (
            <MenuChoice key={sort} icon={<Icon.Sort />} label={label} on={view.sort === sort} pick={() => { setView({ ...view, sort }); close(); }} />
          ))
        }
      </Pop>}
      {saved?.group ? null : <Pop title={`Group tasks: ${GROUPS.find((g) => g.group === view.group)?.label}`} icon={<Icon.Stack />} lit={view.group !== VIEW_DEFAULT.group}>
        {(close) =>
          GROUPS.map(({ group, label }) => (
            <MenuChoice key={group} icon={<Icon.Stack />} label={label} on={view.group === group} pick={() => { setView({ ...view, group }); close(); }} />
          ))
        }
      </Pop>}
    </div>
  );
}

type ListProps = Runner & {
  now: number;
  all: ProjectTask[];
  shown: ProjectTask[];
  status: (t: ProjectTask) => Status;
  view: View;
  showClosed: () => void;
  projects: Projects;
  selected?: string;
  select: (id: string) => void;
};

// The one list: newest added first with no headings, until the menus say
// otherwise. A row with subtasks folds them, with a count, and opens them in
// place; agent subtasks nobody has touched for two weeks sink into one dim line.
function WorkspaceList({ token, runnerId, now, all, shown, status, view, showClosed, projects, selected, select }: ListProps) {
  const { ticks, sending, problem, setProblem, tick } = useTicks(token, runnerId);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const flip = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const pair = (t: ProjectTask): [ProjectTask, Status] => [t, status(t)];
  const allPairs = withTicks(all, ticks).map(pair);
  const shownIds = new Set(shown.map((t) => t.id));
  const matching = allPairs.filter(([t]) => shownIds.has(t.id));
  const list = lines(matching, allPairs, view.show, view.sort);
  const hidden = view.show.closed ? 0 : matching.filter(([, s]) => isClosed(s)).length;
  const byStatus = view.group === 'status';
  const parentOf = (t: ProjectTask) => (t.parentId ? all.find((p) => p.id === t.parentId && p.projectId === t.projectId) : undefined);

  const taskRow = (line: Line, depth: number, open: boolean | undefined, quiet: boolean, section: string) => {
    const t = line.task;
    const busy = sending.has(t.id);
    const note = t.details?.trim().split('\n')[0];
    const secondary: string[] = [];
    if (depth > 0) {
      secondary.push(workspaceGroup(t, line.status));
      if (note) secondary.push(t.by && t.by !== 'you' ? `Why: ${note.replace(/^Why:\s*/, '')}` : note);
    } else {
      secondary.push(labels(t, projects));
      if (!byStatus) secondary.push(workspaceGroup(t, line.status));
      const parent = parentOf(t);
      if (parent) secondary.push(`Subtask of ${parent.title}`);
      else if (note) secondary.push(note);
    }
    return (
      <li key={`${section}:${depth}:${t.id}`} className={`task-row ${selected === t.id ? 'chosen' : ''} ${quiet ? 'quiet' : ''}`} style={{ paddingLeft: 4 + 18 * depth }}>
        <span className="task-fold">
          {open === undefined ? null : (
            <button title={`${open ? 'Hide' : 'Show'} subtasks of ${t.title}`} aria-label={`${open ? 'Hide' : 'Show'} subtasks of ${t.title}`} aria-expanded={open} onClick={() => setUnfolded(flip(unfolded, t.id))}>
              <Icon.Chevron className={open ? 'open' : ''} />
            </button>
          )}
        </span>
        <button
          className="task-tick"
          disabled={busy}
          aria-label={isClosed(t.state) ? `Open #${t.number} again` : t.type === 'question' ? `Mark #${t.number} settled` : `Mark #${t.number} done`}
          title={busy ? 'Saving it' : isClosed(t.state) ? 'Open it again' : t.type === 'question' ? 'Mark it settled' : 'Mark it done'}
          onClick={() => tick(t)}
        >
          {busy ? <span className="spinner" /> : <Mark status={line.status} question={t.type === 'question'} />}
        </button>
        <button className="task-body" onClick={() => select(t.id)} title={`Open task ${t.title}`}>
          <span className="task-text">
            <span className={`task-title ${isClosed(t.state) ? 'closed' : ''}`}>{t.title}</span>
            <span className="task-labels">{secondary.filter(Boolean).join(' · ')}</span>
          </span>
          {line.subtasks ? <span className="task-chip" title={`${line.subtasks[0]} of ${line.subtasks[1]} subtasks done`}><Icon.TurnDownRight />{line.subtasks[0]} of {line.subtasks[1]}</span> : null}
          {t.threadIds.length ? <span className="task-chip" title={`${t.threadIds.length} linked ${t.threadIds.length === 1 ? 'thread' : 'threads'}`}><Icon.Bubbles />{t.threadIds.length}</span> : null}
          <span className="task-when">{when(t, view.sort, now)}</span>
        </button>
      </li>
    );
  };

  return (
    <div className="task-sections">
      {problem ? (
        <div className="tasks-problem" role="alert">
          {problem}
          <button className="clear" title="Dismiss this note" aria-label="Dismiss this note" onClick={() => setProblem(undefined)}>
            <Icon.Close />
          </button>
        </div>
      ) : null}
      {sections(list, view.group, [...projects]).map((section) => {
        const folded = collapsed.has(section.key);
        return (
          <div key={section.key} className="task-group">
            {section.title ? (
              <button className="task-group-head" aria-expanded={!folded} title={`${folded ? 'Show' : 'Hide'} ${section.title} tasks`} onClick={() => setCollapsed(flip(collapsed, section.key))}>
                <span className="tasks-heading">{section.title}</span>
                <span className="count">{section.lines.length}</span>
                <Icon.ChevronDown />
              </button>
            ) : null}
            {folded ? null : (
              <ul className="task-list">
                {rows(section.lines, allPairs, unfolded, view.show, now).map((row) =>
                  row.kind === 'task' ? (
                    taskRow(row.line, row.depth, row.open, row.quiet, section.key)
                  ) : (
                    <li key={`${section.key}:quiet:${row.parent.id}`} className="task-row quiet" style={{ paddingLeft: 4 + 18 * row.depth }}>
                      <button
                        className="task-quiet"
                        aria-expanded={row.open}
                        title={`${row.open ? 'Hide' : 'Show'} ${row.count} quiet ${row.count === 1 ? 'subtask' : 'subtasks'} of ${row.parent.title}`}
                        onClick={() => setUnfolded(flip(unfolded, quietKey(row.parent.id)))}
                      >
                        <Icon.Chevron className={row.open ? 'open' : ''} />
                        {row.count} quiet for over two weeks
                      </button>
                    </li>
                  ),
                )}
              </ul>
            )}
          </div>
        );
      })}
      {hidden ? (
        <button className="task-more" title="Show done and dropped tasks" onClick={showClosed}>
          {hidden} done or dropped
        </button>
      ) : null}
    </div>
  );
}

function Capture({ token, runnerId, projects, saved }: Runner & { projects: Projects; saved: (id: string) => void }) {
  const create = useMutation(api.phone.createTask);
  const [draft, setDraft] = useState('');
  const [projectIds, setProjects] = useState<string[]>([]);
  const [rawTags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const title = cleanTitle(draft);
  const add = async () => {
    if (!title || busy) return;
    setBusy(true);
    setProblem('');
    const tags = [...new Set(rawTags.split(',').map((s) => s.trim()).filter(Boolean))];
    try {
      const made = await create({ token, runnerId, projectId: projectIds[0] ?? 'unfiled', projectIds, tags, title });
      setDraft('');
      setTags('');
      setProjects([]);
      saved(made.id);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="capture-task" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <div>
        <Icon.Plus />
        <input title="Save to Backlog without starting a thread" aria-label="New task" placeholder="Add a task for later…" disabled={busy} value={draft} maxLength={TASK_TITLE_MAX} onChange={(e) => setDraft(e.target.value)} />
        <button className="save-task" title="Add to Backlog" disabled={!title || busy}>{busy ? <span className="spinner" /> : 'Save'}</button>
      </div>
      {draft || rawTags || projectIds.length ? (
        <div>
          <select title="Add up to 12 projects" aria-label="Add a project" value="" disabled={busy || projectIds.length >= 12} onChange={(e) => setProjects([...projectIds, e.target.value])}>
            <option value="" disabled>{projectIds.length ? 'Add project' : 'No project'}</option>
            {[...projects].filter(([id]) => !projectIds.includes(id)).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          {projectIds.map((id) => <button key={id} type="button" disabled={busy} title={'Remove ' + projects.get(id)} onClick={() => setProjects(projectIds.filter((p) => p !== id))}>{projects.get(id)} ×</button>)}
          <input title="Separate tags with commas" aria-label="Tags" placeholder="Tags, separated by commas" disabled={busy} value={rawTags} onChange={(e) => setTags(e.target.value)} />
        </div>
      ) : null}
      {problem ? <p className="tasks-problem" role="alert">{problem}</p> : null}
    </form>
  );
}

function TaskHistory({ token, runnerId, task, projects, close }: Runner & { task: ProjectTask; projects: Projects; close: () => void }) {
  const args = { token, runnerId, taskId: task.id };
  const latest = useLiveQuery(api.phone.taskActivity, args);
  const convex = useConvex();
  const comment = useMutation(api.phone.commentTask);
  const [earlier, setEarlier] = useState<HistoryPage[]>([]);
  const [busy, setBusy] = useState<'loading' | 'saving'>();
  const [problem, setProblem] = useState('');
  const [body, setBody] = useState('');
  const [comments, showComments] = useState(false);
  const before = (earlier[0] ?? latest)?.before;
  // Once the user pages back, keep the first live page too. New changes
  // push rows off the head page while older pages keep their original cursor.
  const all = [...earlier.flatMap((p) => p.items), ...(latest?.items ?? [])];
  const items = [...new Map(all.map((item) => [item.id, item])).values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const save = async () => {
    if (!body.trim() || busy) return;
    setBusy('saving');
    setProblem('');
    try {
      await comment({ ...args, body: body.trim() });
      setBody('');
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const load = async () => {
    if (!before || busy) return;
    setBusy('loading');
    setProblem('');
    try {
      const page = await convex.query(api.phone.taskActivity, { ...args, before });
      setEarlier([page, ...(earlier.length || !latest ? earlier : [latest])]);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <aside className="task-history">
      <header>
        <span className="muted">#{task.number} · {labels(task, projects)}</span>
        <button title="Close task" aria-label="Close task" onClick={close}><Icon.Close /></button>
      </header>
      <h2>{task.title}</h2>
      {task.details ? <p>{task.details}</p> : null}
      {task.answer ? <p>{task.answer}</p> : null}
      {task.threadIds.map((id, i) => <a key={id} title="Open linked thread" href={threadPath(id)}>Thread {i + 1} ↗ </a>)}
      <header className="history-filter">
        <button title="Show comments and changes" aria-pressed={!comments} onClick={() => showComments(false)}>Activity</button>
        <button title="Only show comments" aria-pressed={comments} onClick={() => showComments(true)}>Comments</button>
      </header>
      {before ? <button title="Load older activity" disabled={!!busy} onClick={() => void load()}>{busy === 'loading' ? <span className="spinner" /> : 'Show older'}</button> : null}
      {!latest ? <span className="spinner" /> : null}
      <ActivityTimeline items={items.filter((item) => !comments || item.kind === 'comment')} />
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <textarea rows={3} maxLength={2000} disabled={busy === 'saving'} title="Leave a comment without starting a thread" aria-label="Comment" placeholder="Write a comment…" value={body} onChange={(e) => setBody(e.target.value)} />
        <button className="save-task" disabled={!body.trim() || !!busy} title="Add comment">{busy === 'saving' ? <span className="spinner" /> : 'Comment'}</button>
      </form>
      {problem ? <p role="alert" className="tasks-problem">{problem}</p> : null}
    </aside>
  );
}

