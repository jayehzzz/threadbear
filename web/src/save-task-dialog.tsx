// Save as task on a Done card's follow-up row, as the Mac's (desktop
// composer_card.rs save_follow_up_button): a small checklist button at the
// row's end opens a form filled in from the row, and Save adds it to the
// runner's Backlog through phone:createTask (API 147, with the row as its
// details and this thread on its created activity). No message is sent.
// web/done-card-fixture.html shows it with no backend.
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { errorText } from './command';
import { linkWords } from './format';
import { canSaveFollowUps, followUpTitle, TASK_TITLE_MAX } from './project-tasks';
import * as Icon from './icons';

export type Project = { id: string; title: string };
export type Draft = { title: string; details: string; projectId?: string };
// What the row says once it's saved: "Saved as #N in <project>".
export type Saved = { number: number; project?: string };

const DETAILS_MAX = 2000;

export const savedLine = (s: Saved) => `Saved as #${s.number}${s.project ? ` in ${s.project}` : ''}`;

export function SaveTaskButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="save-follow-up" title="Save as task" aria-label="Save as task" disabled={disabled} onClick={onClick}>
      <Icon.Checklist />
    </button>
  );
}

// The thread's runner with Tasks on, on a backend that takes a follow-up's
// details and thread: its projects to choose from and the save itself.
// Undefined while it can't (Tasks off, an older backend, still loading).
export function useSaveFollowUp(token: string, runnerId: string | undefined, threadId: string) {
  const me = useQuery(api.phone.me, { token });
  const runners = useLiveQuery(api.phone.runners, { token });
  const on = !!runnerId && canSaveFollowUps(me?.apiVersion) && !!runners?.some((r) => r.runnerId === runnerId && r.taskWorkspace);
  const all = useLiveQuery(api.phone.projects, on ? { token } : 'skip');
  const create = useMutation(api.phone.createTask);
  if (!on || !all || !runnerId) return undefined;
  const projects: Project[] = all.filter((p) => p.runnerId === runnerId).map((p) => ({ id: p.id, title: p.title }));
  const save = async (d: Draft) => {
    const made = await create({ token, runnerId, projectId: d.projectId ?? 'unfiled', projectIds: d.projectId ? [d.projectId] : [], title: d.title, details: d.details, threadId });
    return made.number;
  };
  return { projects, save };
}

export function SaveTaskDialog({ text, projects, project, save, onClose, onSaved }: {
  text: string;
  projects: Project[];
  // The thread's project, chosen at first when it's one of these.
  project?: string;
  save: (d: Draft) => Promise<number>;
  onClose: () => void;
  onSaved: (s: Saved) => void;
}) {
  const [title, setTitle] = useState(() => followUpTitle(text));
  const [details, setDetails] = useState(() => linkWords(text).trim().slice(0, DETAILS_MAX));
  const [projectId, setProject] = useState(() => (projects.some((p) => p.id === project) ? project : undefined));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const first = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);
  useEffect(() => {
    first.current?.focus();
    first.current?.select();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) onClose();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  const clean = title.replace(/\s+/g, ' ').trim();
  const go = async () => {
    if (!clean || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setProblem('');
    try {
      const number = await save({ title: clean, details: details.trim(), ...(projectId ? { projectId } : {}) });
      onSaved({ number, project: projects.find((p) => p.id === projectId)?.title });
    } catch (e) {
      setProblem(errorText(e));
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="confirm-back" onClick={() => !busyRef.current && onClose()}>
      <form
        className="confirm save-task"
        role="dialog"
        aria-modal="true"
        aria-labelledby="save-task-title"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <h2 id="save-task-title">Save as task</h2>
        <label className="save-task-field" title="The task's title, up to 80 characters">
          <small>Title</small>
          {/* Wraps like the iPhone's, but one line: Return saves. */}
          <textarea
            ref={first}
            className="save-task-title"
            value={title}
            rows={2}
            maxLength={TASK_TITLE_MAX}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value.replace(/\n/g, ' '))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void go();
              }
            }}
          />
        </label>
        <label className="save-task-field" title="The whole follow-up, kept with the task">
          <small>Details</small>
          <textarea value={details} rows={3} maxLength={DETAILS_MAX} disabled={busy} onChange={(e) => setDetails(e.target.value)} />
        </label>
        <label className="save-task-field save-task-project" title="Which project's Backlog it goes to">
          <span>Project</span>
          <select value={projectId ?? ''} disabled={busy} onChange={(e) => setProject(e.target.value || undefined)}>
            <option value="">No project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </label>
        <p className="muted save-task-note">Goes to Backlog. Links back to this thread.</p>
        {problem ? (
          <p className="tasks-problem" role="alert">
            {problem}
          </p>
        ) : null}
        <div className="confirm-buttons">
          <button type="button" className="btn" title="Close without saving" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" title="Add it to Backlog" disabled={!clean || busy} aria-label={busy ? 'Saving' : 'Save'}>
            {busy ? <span className="spinner" /> : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}
