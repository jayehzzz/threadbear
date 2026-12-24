// The librarian's box under an open task's bar, as the Mac's
// (desktop/gpui/src/task_librarian.rs): ask about the task, or say what to
// change. What it's up to is task-librarian.ts.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { errorText } from './command';
import * as Icon from './icons';
import type { ProjectTask, Shown } from './project-tasks';
import { STATUS_LABELS } from './project-tasks';
import { ask, ASK_TEXT_MAX, closesItself, isBusy, land, leave, listPieces, press, settle, undo, type Changes, type Talk, type Turn } from './task-librarian';
import type { LibrarianAsker } from './task-librarian-ask';
import { Mark } from './task-mark';

export type AnswerTasks = { list: ProjectTask[]; show: (t: ProjectTask) => Shown; open: (id: string) => void };

const CANT: Record<'offline' | 'old', string> = {
  offline: 'Your Mac needs to be online to ask the librarian.',
  old: 'Your Mac’s Threadbear needs updating to ask the librarian from here.',
};

export function LibrarianButton({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <button type="button" className={'btn ask-librarian' + (open ? ' on' : '')} aria-expanded={open} title={open ? 'Close the librarian’s box' : 'Ask the librarian about this task'} onClick={toggle}>
      <Icon.Books />
      Ask librarian
    </button>
  );
}

export function LibrarianBox({ taskId, asker, tasks, close }: { taskId: string; asker: LibrarianAsker; tasks: AnswerTasks; close: () => void }) {
  const [talk, setTalk] = useState<Talk>([]);
  const [text, setText] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const turns = useRef<HTMLDivElement>(null);
  const over = useRef(false);
  const touchedAt = useRef(0);
  const touch = () => { touchedAt.current = Date.now(); };
  const typed = text.trim() !== '';
  const cant = asker.reading === 'yes' ? undefined : CANT[asker.reading];

  useEffect(() => { field.current?.focus(); }, []);
  // The newest words in view, and the minute counted from them.
  useEffect(() => {
    touch();
    turns.current?.scrollTo({ top: turns.current.scrollHeight });
  }, [talk]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (closesItself(talk, { typed, over: over.current, inFront: document.hasFocus(), quietMs: Date.now() - touchedAt.current })) close();
    }, 5_000);
    return () => clearInterval(timer);
  }, [talk, typed, close]);

  const send = async () => {
    const next = ask(talk, text);
    if (!next || cant) return;
    setTalk(next.talk);
    setText('');
    const reply = await asker.ask(taskId, next.asked, next.turns).catch((e: unknown) => ({ reason: errorText(e), offers: [] }));
    setTalk((now) => land(now, reply));
  };
  const apply = async (going: { talk: Talk; changes: Changes } | undefined, undoing: boolean) => {
    field.current?.focus();
    if (!going) return;
    setTalk(going.talk);
    const result = await asker.apply(going.changes, undoing).catch((e: unknown) => ({ problem: errorText(e) }));
    setTalk((now) => settle(now, result));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    close();
  };

  return (
    <section
      className="librarian-box"
      aria-label="Ask the librarian"
      onKeyDown={onKeyDown}
      onPointerEnter={() => { over.current = true; touch(); }}
      onPointerLeave={() => { over.current = false; touch(); }}
    >
      {talk.length ? (
        <div className="librarian-turns" ref={turns} role="log" aria-live="polite">
          {talk.map((turn, i) => (
            <LibrarianTurn
              key={i}
              turn={turn}
              newest={i === talk.length - 1}
              tasks={tasks}
              press={(at) => void apply(press(talk, at), false)}
              undo={() => void apply(undo(talk), true)}
              leave={() => { field.current?.focus(); setTalk(leave(talk)); }}
            />
          ))}
        </div>
      ) : null}
      {cant ? <p className="librarian-problem" role="status"><Icon.Warning />{cant}</p> : null}
      <form className="librarian-line" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <div className="librarian-field">
          <textarea
            ref={field}
            rows={1}
            maxLength={ASK_TEXT_MAX}
            value={text}
            title="Ask about this task, or say what to change"
            aria-label="Ask about this task, or say what to change"
            placeholder="Ask, or say what to change"
            onChange={(e) => { setText(e.target.value); touch(); }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void send();
            }}
          />
          <button type="submit" className="librarian-send" title="Ask the librarian (Return)" aria-label="Ask the librarian (Return)" disabled={!typed || isBusy(talk) || !!cant}><Icon.ArrowUp /></button>
        </div>
        <button type="button" className="clear" title="Close this (Esc)" aria-label="Close this (Esc)" onClick={close}><Icon.Close /></button>
      </form>
    </section>
  );
}

function LibrarianTurn({ turn, newest, tasks, press, undo, leave }: { turn: Turn; newest: boolean; tasks: AnswerTasks; press: (at: number) => void; undo: () => void; leave: () => void }) {
  return (
    <div className="librarian-turn">
      <p className="muted">{turn.asked}</p>
      {turn.said ? turn.said.split('\n').map((line, i) => <p key={i}><AnswerLine line={line} tasks={tasks} /></p>) : null}
      {turn.problem ? <p className="librarian-problem"><Icon.Warning />{turn.problem}</p> : null}
      {newest ? <Presses turn={turn} press={press} undo={undo} leave={leave} /> : null}
    </div>
  );
}

// The tasks an answer names, as they are now; one that's gone is only its words.
function AnswerLine({ line, tasks }: { line: string; tasks: AnswerTasks }) {
  return listPieces(line).map((piece, i) => {
    if ('words' in piece) return piece.words;
    const task = tasks.list.find((t) => t.id === piece.taskId);
    if (!task) return piece.title;
    const { status } = tasks.show(task);
    return (
      <button key={i} type="button" className="librarian-task" title={`Open #${task.number} ${task.title} · ${STATUS_LABELS[status]}`} onClick={() => tasks.open(task.id)}>
        <Mark status={status} question={task.type === 'question'} />
        <span><b>#{task.number}</b> {task.title}</span>
      </button>
    );
  });
}

// Under the newest answer: what it's doing, its buttons, or Undo.
function Presses({ turn: { step }, press, undo, leave }: { turn: Turn; press: (at: number) => void; undo: () => void; leave: () => void }) {
  if (step.kind === 'said') return null;
  if (step.kind === 'asking') return <p className="librarian-working"><span className="spinner" />Looking…</p>;
  if (step.kind === 'puttingBack') return <p className="librarian-working"><span className="spinner" />Putting it back…</p>;
  if (step.kind === 'changed') return <div className="librarian-presses"><button type="button" className="btn" title="Put it back as it was" onClick={undo}>Undo</button></div>;
  const going = step.kind === 'making' ? step.at : undefined;
  return (
    <div className="librarian-presses">
      {step.offers.map((offer, at) => (
        <button key={at} type="button" className="btn" title={offer.label} disabled={going !== undefined} onClick={() => press(at)}>
          {going === at ? <span className="spinner" /> : null}
          {offer.label}
        </button>
      ))}
      {going === undefined ? <button type="button" className="btn quiet" title="Leave everything as it is" onClick={leave}>Leave it</button> : null}
    </div>
  );
}
