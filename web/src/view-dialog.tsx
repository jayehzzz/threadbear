// The dialog a saved view's sentence is said in, as the Mac's
// (desktop/gpui/src/task_view_dialog.rs): New view, and Edit for the open
// view, which says what the view shows now since it covers the chips. The
// Mac reads the sentence (view-parse.ts); a view read closes the dialog and
// is saved by the page, one not read keeps it up saying why, with Pick
// filters by hand for a new view. Return sends, Shift-Return adds a line,
// Escape or a press outside closes it.
import { useEffect, useRef, useState } from 'react';
import { errorText } from './command';
import { judgeReply, NEEDS_MAC, NEEDS_UPDATE, PROMPT_CHARS_MAX, type ParsedDraft, type ParseReply } from './task-view-edit';
import type { Reading } from './view-parse';

// Sentences to start from, each one the runner's model reads well.
const NEW_EXAMPLES = ['high priority with no due date', 'overdue or due this week, not in the backlog', 'things agents added that I haven’t touched in a month'];
const CHANGE_EXAMPLES = ['also anything urgent', 'not in the backlog', 'sort by priority'];

export type ViewDialogProps = {
  // The open view's name and its conditions in words, for Edit; none for New view.
  changing?: { name: string; now: string };
  reading: Reading;
  parse: (text: string) => Promise<ParseReply>;
  // A view read, with what couldn't be used.
  take: (draft: ParsedDraft, said: string, note?: string) => void;
  byHand: () => void;
  close: () => void;
};

export function ViewDialog({ changing, reading, parse, take, byHand, close }: ViewDialogProps) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const cannot = reading === 'offline' ? NEEDS_MAC : reading === 'old' ? NEEDS_UPDATE : undefined;
  const [note, setNote] = useState<{ text: string; byHand: boolean } | undefined>(cannot ? { text: cannot, byHand: !changing } : undefined);
  const box = useRef<HTMLTextAreaElement>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [close]);

  const send = async (said: string) => {
    const words = [...said.trim()].slice(0, PROMPT_CHARS_MAX).join('');
    if (!words || busy || cannot) return;
    setBusy(true);
    setNote(undefined);
    try {
      const judged = judgeReply(await parse(words), !!changing);
      if (!live.current) return;
      if (judged.kind === 'use') {
        take(judged.draft, words, judged.note);
        return;
      }
      setNote({ text: judged.note, byHand: judged.byHand });
    } catch (e) {
      if (live.current) setNote({ text: errorText(e), byHand: !changing });
    }
    if (live.current) setBusy(false);
  };
  // Back in the box once it takes typing again.
  useEffect(() => {
    if (!busy) box.current?.focus();
  }, [busy]);

  const verb = changing ? 'Change view' : 'Make view';
  const examples = changing ? CHANGE_EXAMPLES : NEW_EXAMPLES;
  const can = !!text.trim() && !busy && !cannot;
  return (
    <div className="confirm-back" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form
        className="confirm view-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="view-dialog-title"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <h2 id="view-dialog-title">{changing ? `Change “${changing.name}”` : 'New view'}</h2>
        <p className="view-dialog-lead">{changing ? 'Say what to change in your own words.' : 'Describe the tasks you want to see in your own words.'}</p>
        {changing ? <p className="view-dialog-now">Now: {changing.now}</p> : null}
        <textarea
          ref={box}
          rows={2}
          value={text}
          disabled={busy || !!cannot}
          maxLength={PROMPT_CHARS_MAX}
          placeholder={changing ? 'also anything urgent' : 'e.g. overdue or due this week, not in the backlog'}
          aria-label={changing ? 'What to change' : 'What the view shows'}
          title={changing ? 'Say or type what to change. Return changes it, Shift-Return adds a line' : 'Say or type what the view shows. Return makes it, Shift-Return adds a line'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(text);
            }
          }}
        />
        {note ? (
          <div className="view-dialog-note">
            <span role="alert">{note.text}</span>
            {note.byHand ? (
              <button type="button" className="view-link" title="Make the view by picking its filters yourself" onClick={byHand}>
                Pick filters by hand
              </button>
            ) : null}
          </div>
        ) : null}
        {cannot ? null : (
          <div className="view-dialog-examples">
            <small>Try one of these</small>
            {examples.map((ex) => (
              <button
                key={ex}
                type="button"
                className="view-example"
                disabled={busy}
                title={changing ? `Change the view with “${ex}”` : `Make a view from “${ex}”`}
                onClick={() => {
                  setText(ex);
                  void send(ex);
                }}
              >
                “{ex}”
              </button>
            ))}
          </div>
        )}
        <div className="confirm-buttons">
          <button type="button" className="btn plain" title={changing ? 'Leave the view as it is' : 'Don’t make this view'} onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={!can} title={busy ? 'Reading what you said' : !text.trim() ? (changing ? 'Say what to change first' : 'Say what to show first') : changing ? 'Change this view' : 'Make this view'}>
            {busy ? (
              <>
                <span className="spinner" />
                Reading…
              </>
            ) : (
              verb
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
