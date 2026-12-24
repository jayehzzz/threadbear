// Threadbear's own notes in a transcript, as the Mac draws them
// (desktop/gpui/src/rows/note.rs): a pill on a thin line across the column,
// with the note's icon in its colour, a bold headline, a few quieter words
// and the time. Clicked, the line bends down round a box under the pill
// holding the whole sentence and what it names side by side. It springs open
// with a little overshoot and the icon gives a small rock (a shake for a
// warning); with reduced motion it just opens. A schedule's message to the
// thread is one too, its box holding the message as a reply's words. What a
// note says comes from note-card.ts; the look and motion are in styles.css
// under "Notes".
import { useId, useState, type ReactNode } from 'react';
import type { NoteButton, NoteButtonId, NoteKind, NoteView } from './note-card';
import * as Icon from './icons';

const ICONS: Record<NoteKind, () => ReactNode> = {
  hibernate: Icon.Moon,
  schedule: Icon.CalendarClock,
  wake: Icon.Sun,
  later: Icon.Clock,
  archive: Icon.Archive,
  inbox: Icon.Inbox,
  login: Icon.Key,
  folder: Icon.Folder,
  outside: Icon.ShieldAlert,
  lifted: Icon.LockOpen,
  saved: Icon.Bookmark,
  model: Icon.Cpu,
  message: Icon.Envelope,
  other: Icon.Info,
};

function PillWords({ view, time, chevron, link = false }: { view: Pick<NoteView, 'kind' | 'warning' | 'headline' | 'detail'>; time?: string; chevron: boolean; link?: boolean }) {
  // A warning keeps its own icon in amber; only one with nothing more
  // specific gets the triangle (as on the Mac).
  const Glyph = view.warning && view.kind === 'other' ? Icon.Warning : ICONS[view.kind];
  return (
    <>
      <span className="note-ic">
        <Glyph />
      </span>
      <span className="note-head">{view.headline}</span>
      {view.detail ? <span className="note-detail">{view.detail}</span> : null}
      {time ? <span className="note-time">· {time}</span> : null}
      {chevron ? <Icon.Chevron className="note-chev" /> : null}
      {link ? (
        <span className="note-go">
          <Icon.ArrowUpRight />
        </span>
      ) : null}
    </>
  );
}

function spoken(view: Pick<NoteView, 'headline' | 'detail'>, time?: string): string {
  return [view.headline, view.detail].filter(Boolean).join(' ') + (time ? `, ${time}` : '');
}

function rowClass(view: Pick<NoteView, 'kind' | 'warning'>, open = false): string {
  return `note-row k-${view.kind}${view.warning ? ' warn' : ''}${open ? ' open' : ''}`;
}

// What a note's buttons do (transcript-rows.tsx noteActions): `busy` while
// one sent to the runner is on its way, so none takes another click.
export type NoteButtonPress = { press: (id: NoteButtonId) => void; busy: boolean };

// A note, or the wait between two turns: the pill, and the box it opens into
// when that shows more than the pill, with what can be done about it now
// bottom right (note-card.ts noteButtons). body: what the box holds in place
// of the note's sentence (a schedule's message, as a reply's words), drawn
// only once the box has been opened, so a closed pill lays out no Markdown.
// link: the thread the note names (a follow-up started in a new thread). Its
// pill opens that thread in place of a box, as on the Mac.
export function NoteRow({ view, time, link, body, buttons = [], actions }: { view: NoteView; time?: string; link?: { href: string; open: () => void }; body?: () => ReactNode; buttons?: NoteButton[]; actions?: NoteButtonPress }) {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(false);
  // The button last pressed, for its spinner while the command is on its way.
  const [pressed, setPressed] = useState<NoteButtonId>();
  const boxId = useId();
  const opens = view.opens && !link;
  const shown = opens && open;
  const acts = actions ? buttons : [];
  return (
    <div className={rowClass(view, shown)}>
      <div className="note-seam">
        <div className="note-lg">
          {link ? (
            <a
              className="note-pill"
              href={link.href}
              aria-label={`${view.full} Open the new thread`}
              title={view.full}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                e.preventDefault();
                link.open();
              }}
            >
              <PillWords view={view} time={time} chevron={false} link />
            </a>
          ) : opens ? (
            <button
              type="button"
              className="note-pill"
              aria-expanded={shown}
              aria-controls={boxId}
              aria-label={spoken(view, time)}
              title={shown ? 'Hide the details' : 'Show the details'}
              onClick={() => {
                setSeen(true);
                setOpen((was) => !was);
              }}
            >
              <PillWords view={view} time={time} chevron />
            </button>
          ) : (
            <div className="note-pill" role="note" aria-label={spoken(view, time)} title={view.full}>
              <PillWords view={view} time={time} chevron={false} />
            </div>
          )}
        </div>
        {opens ? (
          <div className="note-body" id={boxId} aria-hidden={!shown}>
            <div>
              <div className="note-in">
                {body ? <div className="note-msg">{seen ? body() : null}</div> : view.full ? <p className="note-full">{view.full}</p> : null}
                {view.facts.length || acts.length ? (
                  <div className="note-below">
                    <dl className="note-facts">
                      {view.facts.map((f, i) => (
                        <div key={i} className="note-fact">
                          <dt>{f.label}</dt>
                          <dd>{f.value}</dd>
                        </div>
                      ))}
                    </dl>
                    {acts.length && actions ? (
                      <div className="note-acts" role="group" aria-label="What you can do">
                        {acts.map((b) => {
                          const waits = !!b.sends && actions.busy;
                          const spinning = waits && pressed === b.id;
                          return (
                            <button
                              key={b.id}
                              type="button"
                              className="note-act"
                              title={b.tip}
                              aria-busy={spinning || undefined}
                              disabled={waits}
                              tabIndex={shown ? undefined : -1}
                              onClick={(e) => {
                                // A press acts; it never folds the box.
                                e.stopPropagation();
                                setPressed(b.id);
                                actions.press(b.id);
                              }}
                            >
                              {spinning ? <span className="spinner" /> : null}
                              {b.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
