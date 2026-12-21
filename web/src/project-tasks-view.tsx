// A project page's Tasks: its tasks and open questions from phone:projectTasks,
// grouped as the Mac's page has them (project-tasks.ts), the closed ones
// folded. The circle ticks one off or opens it again (phone:setTaskState),
// shown at once and rolled back with a short note if it's refused. The New
// task field at the top adds one (phone:createTask, API 126): the field
// clears at once and a row with no number stands in until the live list has
// it, or goes with a short note if it's refused.
import { useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { errorText } from './command';
import { go, threadPath } from './route';
import { canAddTasks, cleanTitle, grouped, HEADINGS, isClosed, isPending, nextState, ownerLabel, TASK_TITLE_MAX, threadLive, withAdding, withTicks, type Adding, type ProjectTask, type Status, type Tick } from './project-tasks';
import { type Row } from './sidebar';
import * as Icon from './icons';

export function ProjectTasks({ token, runnerId, projectId, threads }: { token: string; runnerId: string; projectId: string; threads: Row[] }) {
  const live = useLiveQuery(api.phone.projectTasks, { token, runnerId, projectId });
  return <TaskList token={token} runnerId={runnerId} projectId={projectId} threads={threads} live={live} />;
}

function TaskList({ token, runnerId, projectId, threads, live }: { token: string; runnerId: string; projectId: string; threads: Row[]; live?: ProjectTask[] }) {
  const createTask = useMutation(api.phone.createTask);
  const me = useQuery(api.phone.me, { token });
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState<readonly Adding[]>([]);
  const nextKey = useRef(0);
  const { ticks, sending, problem, setProblem, tick } = useTicks(token, runnerId);
  const [closedOpen, setClosedOpen] = useState(false);
  const canAdd = canAddTasks(me?.apiVersion);
  // Still loading, or nothing yet on a backend too old to add one (or the
  // experiment off there): no section at all.
  if (!live || (!live.length && !canAdd && !adding.length)) return null;
  const tasks = withAdding(withTicks(live, ticks), adding);
  const byId = new Map(threads.map((t) => [t.threadId, t]));
  const groups = grouped(tasks, (id) => {
    const t = byId.get(id);
    return t ? threadLive(t) : undefined;
  });
  const open = tasks.filter((t) => !isClosed(t.state)).length;

  const add = () => {
    const title = cleanTitle(draft);
    if (!title) return;
    const key = String(++nextKey.current);
    const liveIds = new Set(live.map((t) => t.id));
    setProblem(undefined);
    setDraft('');
    // Ones the live list has by now are spent.
    setAdding((list) => [...list.filter((a) => a.id === undefined || !liveIds.has(a.id)), { key, title }]);
    createTask({ token, runnerId, projectId, title })
      .then((made) => setAdding((list) => list.map((a) => (a.key === key ? { ...a, id: made.id } : a))))
      .catch((e: unknown) => {
        setAdding((list) => list.filter((a) => a.key !== key));
        // Back in the field, unless something else is being typed there.
        setDraft((d) => d || title);
        setProblem(`Couldn't add it: ${errorText(e)}`);
      });
  };

  return (
    <section className="block tasks">
      <h2>
        Tasks{open ? <span className="tasks-count">{open} open</span> : null}
      </h2>
      {problem ? (
        <div className="tasks-problem" role="alert">
          {problem}
          <button className="clear" title="Dismiss this note" aria-label="Dismiss this note" onClick={() => setProblem(undefined)}>
            <Icon.Close />
          </button>
        </div>
      ) : null}
      {canAdd ? (
        <div className="search task-new">
          <Icon.Plus />
          <input
            type="text"
            value={draft}
            maxLength={TASK_TITLE_MAX}
            placeholder="New task"
            aria-label="New task"
            title={`Add a task to this project, up to ${TASK_TITLE_MAX} characters. Enter adds it.`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                add();
              } else if (e.key === 'Escape') setDraft('');
            }}
          />
          {draft.length >= TASK_TITLE_MAX - 10 ? <span className="task-new-left">{TASK_TITLE_MAX - draft.length}</span> : null}
        </div>
      ) : null}
      {groups.map(({ status, rows }) => {
        const closed = isClosed(status);
        const folded = closed && !closedOpen;
        const label = (
          <>
            <Mark status={status} question={false} />
            <span className="tasks-heading">{HEADINGS[status]}</span>
            <span className="count">{rows.length}</span>
            {closed ? <Icon.ChevronDown /> : null}
          </>
        );
        return (
          <div key={status} className={`task-group ${folded ? 'folded' : ''}`}>
            {closed ? (
              <button className="task-group-head" aria-expanded={!folded} title={folded ? 'Show the closed ones' : 'Hide the closed ones'} onClick={() => setClosedOpen((o) => !o)}>
                {label}
              </button>
            ) : (
              <div className="task-group-head">{label}</div>
            )}
            {folded ? null : (
              <ul className="task-list">
                {rows.map(({ task: t, depth, status: s }) => {
                  const threadId = t.threadIds.at(-1);
                  const thread = threadId ? byId.get(threadId) : undefined;
                  const owner = ownerLabel(t.owner);
                  const pending = isPending(t);
                  const busy = pending || sending.has(t.id);
                  const tip = pending ? 'Adding it' : t.answer ?? t.details ?? (thread ? `Open ${thread.title || 'its thread'}` : threadId ? 'Open its thread' : t.title);
                  const body = (
                    <>
                      <span className="task-n">{pending ? '' : `#${t.number}`}</span>
                      <span className={`task-title ${isClosed(t.state) ? 'closed' : ''}`}>{t.title}</span>
                      {thread ? <span className="task-thread">{thread.title || 'Untitled'}</span> : null}
                      {owner ? <span className="task-owner">{owner}</span> : null}
                    </>
                  );
                  return (
                    <li key={t.id} className={`task-row ${pending ? 'pending' : ''}`} style={{ paddingLeft: 6 + 18 * depth }}>
                      <button
                        className="task-tick"
                        disabled={busy}
                        aria-label={isClosed(t.state) ? `Open #${t.number} again` : t.type === 'question' ? `Mark #${t.number} settled` : `Mark #${t.number} done`}
                        title={pending ? 'Adding it' : busy ? 'Saving it' : isClosed(t.state) ? 'Open it again' : t.type === 'question' ? 'Mark it settled' : 'Mark it done'}
                        onClick={() => tick(t)}
                      >
                        {busy ? <span className="spinner" /> : <Mark status={s} question={t.type === 'question'} />}
                      </button>
                      {threadId ? (
                        <a
                          className="task-body"
                          href={threadPath(threadId)}
                          title={tip}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey) return;
                            e.preventDefault();
                            go(threadPath(threadId));
                          }}
                        >
                          {body}
                        </a>
                      ) : (
                        <span className="task-body" title={tip}>
                          {body}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </section>
  );
}

// Ticking a task off, or opening it again: shown at once, rolled back with a
// short note if it's refused.
export function useTicks(token: string, runnerId: string) {
  const setState = useMutation(api.phone.setTaskState);
  const [ticks, setTicks] = useState<ReadonlyMap<string, Tick>>(new Map());
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string>();
  const tick = (t: ProjectTask) => {
    const state = nextState(t);
    setProblem(undefined);
    setTicks((m) => new Map(m).set(t.id, { rev: t.rev, state }));
    setSending((s) => new Set(s).add(t.id));
    const undo = () =>
      setTicks((m) => {
        const next = new Map(m);
        next.delete(t.id);
        return next;
      });
    setState({ token, runnerId, taskId: t.id, rev: t.rev, state })
      .then((r) => {
        if (r === null) {
          undo();
          setProblem(`#${t.number} changed meanwhile, so it shows the newer one.`);
        }
      })
      .catch((e: unknown) => {
        undo();
        setProblem(`Couldn't change #${t.number}: ${errorText(e)}`);
      })
      .finally(() =>
        setSending((s) => {
          const next = new Set(s);
          next.delete(t.id);
          return next;
        }),
      );
  };
  return { ticks, sending, problem, setProblem, tick };
}

// A task's status as a small mark, as the Mac's: an empty ring to do, half
// filled in progress, a faint ring waiting, filled needing Mike, a tick
// closed. A question's ring has a "?" in it.
export function Mark({ status, question }: { status: Status; question: boolean }) {
  if (isClosed(status)) {
    return (
      <span className={`task-mark ${status}`} aria-hidden>
        <Icon.Check />
      </span>
    );
  }
  return (
    <span className={`task-mark ${status}`} aria-hidden>
      {question ? '?' : null}
    </span>
  );
}
