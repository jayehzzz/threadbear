// The done card's Tasks strip on the website (done-tasks.ts says what's in it).
import type { CloseRow } from './done-tasks';

export function DoneTasksStrip({ closes, busy, onClose }: { closes: CloseRow[]; busy: boolean; onClose: (c: CloseRow) => void }) {
  if (!closes.length) return null;
  return (
    <div className="choices done-tasks">
      <div className="loose-label">Tasks</div>
      {closes.map((c) => (
        <button key={c.key} className={`choice task-row ${c.on ? 'on' : ''}`} disabled={busy} title={c.tip} onClick={() => onClose(c)}>
          <span className="radio check" />
          <span className="task-words">{c.words}</span>
          <span className="task-state">{c.state}</span>
        </button>
      ))}
    </div>
  );
}
