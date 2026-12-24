// One follow-up row on a Done card ("Or carry on", "Or pick one"), as the
// Mac's: clicking the row ticks it for the next message, and one faint ⋯ at
// its end holds the rest (Mike's pick A, 21 Dec 2026): Add to my next
// message, Start it in a new thread, Save as a task, then Ask what this
// means. The ⋯ is a button of its own beside the row's, so it never ticks
// the row. web/done-card-fixture.html shows it with no backend.
import type { ReactNode } from 'react';
import { commandNote, type CommandState } from './command';
import { MenuAction, MenuChoice, Pop } from './menu';
import * as Icon from './icons';

// Start it in a new thread (phone:carryOn): its command, the thread it
// started once it has (kept after the command settles; "" when the runner
// didn't say which), and opening that thread.
export type CarryOn = {
  state: CommandState<unknown>;
  started?: string;
  run: () => void;
  dismiss: () => void;
  open: (threadId: string) => void;
};

export function FollowUpRow({ words, saved, suggested, pickOne, on, explained, disabled, onTick, onExplain, onSave, carryOn, startedIn }: {
  // The row's words as shown (links as their titles).
  words: ReactNode;
  // "Saved as #N", once saved as a task.
  saved?: string;
  suggested?: boolean;
  // A pick-one card: a radio, and ticking one unticks the rest.
  pickOne: boolean;
  on: boolean;
  // Ask what this means is on for it.
  explained: boolean;
  // The composer is sending: ticks and Ask wait.
  disabled: boolean;
  onTick: () => void;
  onExplain: () => void;
  // Save as a task, where this runner can.
  onSave?: () => void;
  // Start it in a new thread, where the backend can.
  carryOn?: CarryOn;
  // The thread it was started in, from the note that left: a link to it
  // under the row, on every device and after a reload.
  startedIn?: { href: string; open: () => void };
}) {
  const s = carryOn?.state;
  const starting = s !== undefined && (s.kind === 'sending' || s.kind === 'waiting' || s.kind === 'slow');
  const slow = s?.kind === 'slow' ? commandNote(s) : null;
  // While it's being started in a new thread the row is off the next message
  // (App.tsx takeRow): ticking it or asking about it waits until that's done.
  const locked = disabled || starting;
  return (
    <div className="choice-row follow-up">
      <button className={`choice ${on ? 'on' : ''}`} disabled={locked} title={starting ? 'Starting it in a new thread' : undefined} onClick={onTick}>
        <span className={pickOne ? 'radio' : 'radio check'} />
        <span>
          {words}
          {suggested ? <span className="pick"><span className="star" aria-hidden>★</span> Recommended</span> : null}
          {saved ? <span className="desc">{saved}</span> : null}
        </span>
      </button>
      {explained ? (
        <button type="button" className="row-explained" title="Asks what this means when you send. Click to stop asking" aria-label="Stop asking what this means" disabled={locked} onClick={onExplain}>
          <Icon.Question />
        </button>
      ) : null}
      <Pop title="More for this follow-up" icon={starting ? <span className="spinner" /> : <Icon.More />} summaryClass="row-more" float>
        {(close) => (
          <>
            <MenuChoice
              icon={<Icon.Bubble />}
              label="Add to my next message"
              on={on}
              toggle={!pickOne}
              disabled={locked}
              pick={() => {
                onTick();
                close();
              }}
            />
            {startedIn ? (
              <MenuAction
                icon={<Icon.TurnDownRight />}
                label="Open the new thread"
                title="Open the thread this was started in"
                run={() => {
                  startedIn.open();
                  close();
                }}
              />
            ) : carryOn?.started ? (
              // Started: the item opens that thread rather than starting another.
              <MenuAction
                icon={<Icon.TurnDownRight />}
                label="Open the new thread"
                title="Open the thread this was started in"
                run={() => {
                  carryOn.open(carryOn.started!);
                  close();
                }}
              />
            ) : carryOn ? (
              <MenuAction
                icon={<Icon.PlusRect />}
                label="Start it in a new thread"
                // Started but the runner didn't say which thread: it takes no more clicks.
                title={starting ? 'Starting a new thread' : carryOn.started !== undefined ? 'Already started in a new thread' : 'Start a new thread with this, and stay here'}
                busy={starting}
                disabled={carryOn.started !== undefined}
                run={() => {
                  carryOn.run();
                  close();
                }}
              />
            ) : null}
            {onSave ? (
              <MenuAction
                icon={<Icon.Checklist />}
                label="Save as a task"
                title="Save it to Backlog as a task"
                run={() => {
                  onSave();
                  close();
                }}
              />
            ) : null}
            <hr />
            <MenuChoice
              icon={<Icon.Question />}
              label="Ask what this means"
              on={explained}
              toggle
              disabled={locked}
              pick={() => {
                onExplain();
                close();
              }}
            />
          </>
        )}
      </Pop>
      {startedIn ? (
        <div className="follow-up-status">
          <a
            className="follow-up-started"
            href={startedIn.href}
            title="Open the thread this was started in"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) return;
              e.preventDefault();
              startedIn.open();
            }}
          >
            Started in a new thread
            <Icon.ArrowUpRight />
          </a>
        </div>
      ) : carryOn && s ? (
        starting ? (
          <div className="follow-up-status" role="status">
            {slow ? (
              <>
                <span>{slow.text}</span>
                {slow.dismiss ? (
                  <button type="button" className="link" title="Stop waiting for it here" onClick={carryOn.dismiss}>
                    Stop waiting
                  </button>
                ) : null}
              </>
            ) : (
              <>
                <span className="spinner" />
                <span>Starting a new thread…</span>
              </>
            )}
          </div>
        ) : s.kind === 'failed' ? (
          <div className="follow-up-status failed" role="alert">
            <span>Couldn't start a new thread: {s.error}</span>
            <button type="button" className="link" title="Hide this" onClick={carryOn.dismiss}>
              Dismiss
            </button>
          </div>
        ) : carryOn.started !== undefined ? (
          <div className="follow-up-status" role="status">
            <Icon.Check />
            <span>Started a new thread.</span>
            {carryOn.started ? (
              <button type="button" className="link" title="Open the new thread" onClick={() => carryOn.open(carryOn.started!)}>
                Open it
              </button>
            ) : null}
          </div>
        ) : null
      ) : null}
    </div>
  );
}
