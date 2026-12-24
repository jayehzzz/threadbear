// How a row shows a task's status (a small mark, and a word when its heading
// doesn't say it) and, apart from that, that it needs the user, as the Mac's
// (docs/protocol/task-workspace.md, "Status, and whether it needs you").
import type { ReactNode } from 'react';
import type { Status } from './project-tasks';
import * as Icon from './icons';

const ring = (extra?: { strokeDasharray: string }) => <circle cx="7" cy="7" r="5.6" strokeWidth="1.7" {...extra} />;
const disc = <circle cx="7" cy="7" r="6.4" fill="currentColor" stroke="none" />;

const DRAWN: Record<Status, ReactNode> = {
  backlog: ring({ strokeDasharray: '1.6 1.9' }),
  todo: ring(),
  upNext: <>{ring()}<circle cx="7" cy="7" r="2.1" fill="currentColor" stroke="none" /></>,
  // Three quarters of the ring, which styles.css turns.
  doing: <circle cx="7" cy="7" r="5.6" strokeWidth="1.9" strokeLinecap="round" strokeDasharray="26.4 8.8" />,
  waiting: <>{ring()}<path d="M5.6 5v4M8.4 5v4" strokeWidth="1.4" strokeLinecap="round" /></>,
  done: <>{disc}<path className="cut" d="M4.3 7.2l1.9 1.9 3.6-4" strokeWidth="1.5" /></>,
  dropped: <>{disc}<path className="cut" d="M4.5 7h5" strokeWidth="1.5" /></>,
};

// A plain to do that is a question has a "?" in its ring.
export function Mark({ status, question = false }: { status: Status; question?: boolean }) {
  return (
    <svg className={`task-mark ${status}`} viewBox="0 0 14 14" fill="none" stroke="currentColor" aria-hidden="true">
      {DRAWN[status]}
      {question && status === 'todo' ? <text x="7" y="9.9" textAnchor="middle" fill="currentColor" stroke="none">?</text> : null}
    </svg>
  );
}

export function NeedsYou() {
  return (
    <span className="task-needs" title="Waiting on you">
      <Icon.Hand />
      Needs you
    </span>
  );
}

// A row's status in words: seen when its heading doesn't already say it, and
// always there for a screen reader, as the mark is only a drawing.
export function StatusWord({ label, heading }: { label: string; heading?: string }) {
  return <span className={label === heading ? 'sr-only' : 'task-status'}>{label}</span>;
}
