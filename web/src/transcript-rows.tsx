// Unified Desktop-faithful transcript renderer, shared by private threads
// (App.tsx) and public shared threads (share.tsx) so both always match the
// Mac app's look (desktop/gpui/src/rows.rs).
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { EditedDrafts, MessageText, Pictures, PlanCard, picturesByRow, ToolRun, Worked, type PageMessage, type Picture } from './messages';
import { splitEdited } from './draft';
import { foldedMessage } from './folded-message';
import { FoldedLine } from './folded-line';
import { scheduleCard, sender } from './format';
import { pastedOf } from './picture-chips';
import { go } from './route';
import { ReviewRow } from './review-row';
import { WokenByRow } from './woken-by-row';
import type { LabReviewLedger } from './lab-review';
import { duration, startsTurn, type Item } from './turns';
import { gapView, noteButtons, noteTime, noteView, scheduleView, type NoteThreadNow } from './note-card';
import { NoteRow, type NoteButtonPress } from './note-pill';
import { mapTurnAnchorIds, mapTurnMeta } from './transcript-meta';
import * as Icon from './icons';

export type TranscriptRowsProps = {
  items: Item<PageMessage>[];
  messages: PageMessage[];
  pictures: Picture[];
  busy: boolean;
  openingSeq?: number;
  // Private thread capabilities (omitted on public shared pages).
  toolSource?: { token: string; threadId: string };
  threadPath?: (id: string) => string;
  resolveThreadId?: (id: string) => string | undefined;
  buttonFor?: (m: PageMessage) => (id: string, title: ReactNode) => ReactNode;
  review?: LabReviewLedger;
  reviewAt?: number;
  // A note's buttons (Wake now, Should've shown me, Show schedules, Open
  // Usage): the thread as it is now and what a press does. Left out on
  // public shared pages, which have none.
  noteActions?: NoteButtonPress & { now: NoteThreadNow };
  // On public shared links, surface pictures taken during folded work below
  // the turn's reply, preserve #turn-N anchors, and show quiet per-turn durations.
  showWorkPictures?: boolean;
  showTurnDurations?: boolean;
  turnAnchors?: boolean;
};

// Index of the last turn starter in `items`, so we know which top-level items
// belong to the currently running turn when `busy` is true.
function lastTurnStartIndex(items: Item<PageMessage>[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'message' && startsTurn(item.m)) return i;
  }
  return 0;
}

export function TranscriptRows({
  items,
  messages,
  pictures,
  busy,
  openingSeq,
  toolSource,
  threadPath,
  resolveThreadId,
  buttonFor,
  review,
  reviewAt,
  noteActions,
  showWorkPictures = false,
  showTurnDurations = false,
  turnAnchors = false,
}: TranscriptRowsProps) {
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const toggleOpen = (seq: number) =>
    setOpened((was) => {
      const next = new Set(was);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });

  const inText = useMemo(() => new Map(pictures.filter((p) => p.src).map((p) => [p.src!, p.url])), [pictures]);
  const after = useMemo(() => picturesByRow(messages, pictures), [messages, pictures]);
  const liveFrom = useMemo(() => (busy ? lastTurnStartIndex(items) : items.length), [items, busy]);
  const turnMeta = useMemo(() => mapTurnMeta(items, after), [items, after]);
  const anchors = useMemo(() => (turnAnchors ? mapTurnAnchorIds(items) : new Map<number, string>()), [items, turnAnchors]);

  const renderItem = (item: Item<PageMessage>, index: number, inWorked: boolean): ReactNode => {
    const anchorId = !inWorked ? anchors.get(index) : undefined;
    if (item.kind === 'worked') {
      return (
        <div key={`w${item.key}`} id={anchorId} className="row-work" data-seq={item.key}>
          <Worked ms={item.ms}>
            {item.items.map((w, wi) =>
              w.kind === 'tools' ? <ToolRun key={w.items[0]!.seq} items={w.items} open source={toolSource} /> : renderItem(w, wi, true),
            )}
          </Worked>
        </div>
      );
    }
    if (item.kind === 'tools') {
      const collapsed = !inWorked && index < liveFrom;
      const pics = item.items.flatMap((m) => after.get(m.seq) ?? []);
      return (
        <div key={item.items[0]!.seq} id={anchorId} className="row-work" data-seq={item.items[0]!.seq}>
          <ToolRun items={item.items} open={inWorked} collapsed={collapsed} source={toolSource} />
          {pics.length ? <Pictures items={pics} /> : null}
        </div>
      );
    }
    if (item.kind === 'gap') {
      return (
        <div key={`g${item.gap.seq}`} id={anchorId} data-seq={item.gap.seq}>
          <NoteRow view={gapView(item.gap)} time={noteTime(item.gap.to)} />
        </div>
      );
    }
    const m = item.m;
    if (item.kind === 'reply') {
      return (
        <div key={m.seq} id={anchorId} data-seq={m.seq}>
          <WokenByRow m={m} unread={m.role === 'note' && !messages.some((x) => x.seq > m.seq && x.role === 'user') && !items.some((x) => x.kind === 'reply' && x.m.seq > m.seq)} />
        </div>
      );
    }
    if (item.kind === 'note') {
      const view = noteView(m.text, m.noteCard);
      const started = m.startedThreadId && threadPath ? threadPath(m.startedThreadId) : undefined;
      return (
        <div key={m.seq} id={anchorId} data-seq={m.seq}>
          <NoteRow view={view} time={noteTime(m.at)} link={started ? { href: started, open: () => go(started) } : undefined} buttons={noteActions ? noteButtons(view, m.seq, noteActions.now) : undefined} actions={noteActions} />
        </div>
      );
    }

    const rowPics = inWorked && showWorkPictures && turnMeta.surfacedSeqs.has(m.seq) ? [] : (after.get(m.seq) ?? []);
    const folded = m.seq === openingSeq ? undefined : foldedMessage(m);
    // A schedule's message is a note's pill, opening into its box with the
    // message in it as a reply's words, the schedule and when it runs (Mike,
    // 19 Dec 2026, option A of review 8e97aa7f; the Mac's rows/note.rs
    // `schedule_message_pill`). It had opened into the card below.
    if (!inWorked && folded?.kind === 'schedule') {
      const words = folded.body.trim();
      const view = scheduleView(folded.title, folded.when, folded.found, words, folded.gist);
      return (
        <Fragment key={m.seq}>
          {m.seq === reviewAt && review ? <ReviewRow review={review} threadPath={threadPath ?? ((id) => `/t/${id}`)} /> : null}
          <div id={anchorId} data-seq={m.seq}>
            <NoteRow
              view={view}
              time={noteTime(m.at)}
              buttons={noteActions ? noteButtons(view, m.seq, noteActions.now) : undefined}
              actions={noteActions}
              body={() => (
                <>
                  {words ? <MessageText text={words} pictures={inText} seq={m.seq} rows={messages} threadPath={threadPath} /> : null}
                  <Pictures items={rowPics} />
                </>
              )}
            />
          </div>
        </Fragment>
      );
    }
    if (!inWorked && folded?.kind === 'agent' && !opened.has(m.seq)) {
      return (
        <Fragment key={m.seq}>
          {m.seq === reviewAt && review ? <ReviewRow review={review} threadPath={threadPath ?? ((id) => `/t/${id}`)} /> : null}
          <div id={anchorId} data-seq={m.seq}>
            <FoldedLine folded={folded} onOpen={() => toggleOpen(m.seq)} fullId={resolveThreadId ?? (() => undefined)} />
          </div>
        </Fragment>
      );
    }

    const foldBack = !inWorked && folded ? () => toggleOpen(m.seq) : undefined;

    // A schedule's message that doesn't fold (the one a thread opens with,
    // or one inside a turn's work): Desktop left-aligned card with clock icon.
    const card = scheduleCard(m);
    if (card) {
      return (
        <Fragment key={m.seq}>
          {m.seq === reviewAt && review ? <ReviewRow review={review} threadPath={threadPath ?? ((id) => `/t/${id}`)} /> : null}
          <div id={anchorId} className="msg msg-card" data-seq={m.seq}>
            <div className="msg-card-head">
              <Icon.Clock />
              <span>{card.label}</span>
            </div>
            {card.body ? <MessageText text={card.body} pictures={inText} seq={m.seq} rows={messages} threadPath={threadPath} /> : null}
            <Pictures items={rowPics} />
          </div>
        </Fragment>
      );
    }

    // Another thread's agent message or move note: Desktop left-aligned card
    // (never a right-aligned user bubble).
    const from = sender(m);
    if (from) {
      const targetId = from.threadId ? (resolveThreadId?.(from.threadId) ?? from.threadId) : undefined;
      const chip =
        from.kind === 'agent' ? (
          targetId && threadPath ? (
            <a
              className="thread-chip"
              href={threadPath(targetId)}
              onClick={(e) => {
                e.stopPropagation();
                if (e.metaKey || e.ctrlKey) return;
                e.preventDefault();
                go(threadPath(targetId));
              }}
            >
              {from.who}
            </a>
          ) : (
            <span className="thread-chip">{from.who}</span>
          )
        ) : (
          <span>{from.who}</span>
        );
      return (
        <Fragment key={m.seq}>
          {m.seq === reviewAt && review ? <ReviewRow review={review} threadPath={threadPath ?? ((id) => `/t/${id}`)} /> : null}
          <div id={anchorId} className="msg msg-card" data-seq={m.seq}>
            {foldBack ? (
              <button type="button" className="msg-card-head fold-back" onClick={foldBack} title="Fold to one line">
                {from.kind === 'agent' ? <Icon.TurnDownRight /> : null}
                {chip}
                <Icon.ChevronDown />
              </button>
            ) : (
              <div className="msg-card-head">
                {from.kind === 'agent' ? <Icon.TurnDownRight /> : null}
                {chip}
              </div>
            )}
            {from.body ? <MessageText text={from.body} pictures={inText} seq={m.seq} rows={messages} threadPath={threadPath} /> : null}
            <Pictures items={rowPics} />
          </div>
        </Fragment>
      );
    }

    // Runner-generated system messages (including review deliveries inside folds):
    // quiet centred note with full Markdown rendering so links stay clickable.
    if (m.role === 'user' && m.origin === 'runner') {
      const body = m.text.trim();
      return (
        <div key={m.seq} id={anchorId} className="runner-note" data-seq={m.seq}>
          <div className="runner-note-head">From Threadbear</div>
          {body ? (
            <div className="runner-note-body">
              <MessageText text={body} pictures={inText} seq={m.seq} rows={messages} threadPath={threadPath} />
            </div>
          ) : null}
          <Pictures items={rowPics} />
        </div>
      );
    }

    // Mike's / user's own message: right-aligned accent-tinted Desktop bubble.
    if (m.role === 'user') {
      const edited = splitEdited(m.text);
      const shownText = edited ? edited.words : m.text;
      const pasted = pastedOf(pictures, m.seq, shownText);
      const userOrigin = m.origin && m.origin !== 'user' && m.origin !== 'phone' ? originLabel(m.origin) : undefined;
      return (
        <Fragment key={m.seq}>
          {m.seq === reviewAt && review ? <ReviewRow review={review} threadPath={threadPath ?? ((id) => `/t/${id}`)} /> : null}
          <div id={anchorId} className="msg user" data-seq={m.seq}>
            {userOrigin ? <div className="origin">{userOrigin}</div> : null}
            {!edited || shownText.trim() ? (
              <div className="user-bubble">
                <MessageText text={shownText} pictures={inText} seq={m.seq} rows={messages} threadPath={threadPath} pictureChips pasted={pasted.byNumber} />
                {edited ? <EditedDrafts drafts={edited.drafts} /> : null}
              </div>
            ) : (
              <div className="user-bubble">
                <EditedDrafts drafts={edited.drafts} />
              </div>
            )}
            <Pictures items={[...rowPics, ...pasted.unplaced]} />
          </div>
        </Fragment>
      );
    }

    // Assistant reply: Desktop reading column (780px spine, 1160px wide tables).
    const extraWorkPics = !inWorked && showWorkPictures ? (turnMeta.workPics.get(m.seq) ?? []) : [];
    const turnMs = !inWorked && showTurnDurations ? turnMeta.durations.get(m.seq) : undefined;
    const isLastLiveReply = busy && index >= liveFrom;

    return (
      <Fragment key={m.seq}>
        {m.seq === reviewAt && review ? <ReviewRow review={review} threadPath={threadPath ?? ((id) => `/t/${id}`)} /> : null}
        <div id={anchorId} className="msg assistant" data-seq={m.seq}>
          {m.plan ? (
            <PlanCard m={m} pictures={inText} rows={messages} threadPath={threadPath} button={buttonFor?.(m)} />
          ) : (
            <MessageText text={m.text} pictures={inText} seq={m.seq} rows={messages} threadPath={threadPath} button={buttonFor?.(m)} />
          )}
          <Pictures items={[...rowPics, ...extraWorkPics]} />
        </div>
        {turnMs !== undefined && !isLastLiveReply ? <div className="meta">{duration(turnMs)}</div> : null}
      </Fragment>
    );
  };

  return <>{items.map((item, i) => renderItem(item, i, false))}</>;
}

function originLabel(origin: string): string {
  return origin === 'schedule' ? 'Scheduled' : origin === 'runner' ? 'From Threadbear' : origin === 'agent' ? 'From another thread' : origin;
}
