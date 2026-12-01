// A design review as the Mac's comparison board, over the whole window:
// wraps the shared ReviewCanvasView (used by web + native WebViews) with the
// web app's top title/tools bar and bottom reply band.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MessageText } from './messages';
import * as Icon from './icons';
import { useConvex } from 'convex/react';
import { convexReviews, type ReviewBackend, type ReviewPicture } from './review-backend';
import { ReviewCanvasView, type CanvasSnapshot, type ReviewCanvasHandle } from './review-canvas-view';
import {
  addMark,
  canSend,
  cutOutRect,
  draftArgument,
  isPending,
  nextMarkNumber,
  OVER_PREFIX,
  overNote,
  pick,
  pickNone,
  removeMark,
  reopening,
  reviewSources,
  sendLabel,
  type DesignReview,
  type ReviewDraft,
  type Tool,
  type UserMark,
} from './review-model';

// The phone's own drafts, by thread and review, while this page is open:
// closing the board and opening it again keeps what was typed and marked.
const drafts = new Map<string, ReviewDraft>();

// ------------------------------------------------------------ loading and sending

export function DesignReviews({ backend, threadId, reviewId, onClose }: { backend: ReviewBackend; threadId: string; reviewId: string; onClose: () => void }) {
  const [entries, setEntries] = useState<{ id: string; title: string }[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [review, setReview] = useState<DesignReview>();
  const [draft, setDraftState] = useState<ReviewDraft>({ notes: {} });
  const [pictures, setPictures] = useState<Map<string, ReviewPicture>>(new Map());
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const sendingRef = useRef(false);
  const reviewRef = useRef<DesignReview | undefined>(undefined);
  const draftRef = useRef(draft);
  // For send and load, which run outside a render.
  useLayoutEffect(() => {
    draftRef.current = draft;
    reviewRef.current = review;
  });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const key = (id: string) => `${threadId}:${id}`;

  const setDraft = useCallback(
    (next: ReviewDraft) => {
      setDraftState(next);
      const r = reviewRef.current;
      if (r) drafts.set(`${threadId}:${r.id}`, next);
      // Gone once enough marks are removed.
      setProblem((p) => (p?.startsWith(OVER_PREFIX) && overNote(next) !== p ? overNote(next) : p));
    },
    [threadId],
  );

  const load = useCallback(
    async (id: string | undefined, preserveDraft = false) => {
      setLoading(true);
      if (!preserveDraft) setProblem(undefined);
      try {
        const result = await backend.load(id);
        if (!alive.current) return;
        if (result.review) {
          const loaded = result.review;
          const kept = preserveDraft && reviewRef.current?.id === loaded.id ? draftRef.current : drafts.get(key(loaded.id));
          // The Mac's marks as they are now, whichever draft is kept: the Mac may have added some since.
          const d = reopening(loaded, kept);
          reviewRef.current = loaded;
          setReview(loaded);
          setDraftState(d);
          if (isPending(loaded)) {
            const over = overNote(d);
            if (over) setProblem(over);
          }
        } else {
          setEntries(result.reviews ?? []);
          setTruncated(!!result.truncated);
          reviewRef.current = undefined;
          setReview(undefined);
        }
      } catch (e) {
        if (alive.current) setProblem(e instanceof Error ? e.message : String(e));
      } finally {
        if (alive.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key only reads threadId
    [backend, threadId],
  );

  // Once: going back to the list mustn't reopen the review it started on.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load(reviewId || undefined);
  }, [load, reviewId]);

  // The stills and media, as the runner puts them up.
  const reviewKey = review ? `${review.id}:${review.revision}` : '';
  useEffect(() => {
    const r = reviewRef.current;
    if (!r) return;
    setPictures(new Map());
    return backend.pictures(reviewSources(r), setPictures, (error) => setProblem(`Couldn’t load the review pictures. Your answer is still here. ${error}`));
  }, [backend, reviewKey]);

  const send = useCallback(async () => {
    const r = reviewRef.current;
    const d = draftRef.current;
    if (!r || sendingRef.current || !canSend(d, r)) return;
    sendingRef.current = true;
    setSending(true);
    setProblem(undefined);
    try {
      // A runner that would drop them gets none (the tools are hidden there too).
      const outgoing: ReviewDraft = r.canMark ? d : { ...d, marks: undefined };
      // Fresh cut-outs every attempt, never kept in the draft: Convex deletes
      // a command's pictures when it fails or lapses, so a kept id would fail
      // every retry. Let go of this attempt's if it fails.
      const uploaded: string[] = [];
      let result: Awaited<ReturnType<ReviewBackend['respond']>>;
      try {
        const cutOuts = new Map<number, string>();
        for (const m of outgoing.marks ?? []) {
          const jpeg = await cutOut(r, m, pictures);
          if (!jpeg) continue;
          const id = await backend.upload(jpeg);
          uploaded.push(id);
          cutOuts.set(m.n, id);
        }
        result = await backend.respond(r, draftArgument(outgoing, cutOuts));
      } catch (e) {
        for (const id of uploaded) void backend.discard(id).catch(() => undefined);
        throw e;
      }
      if (!alive.current) return;
      if (result === 'done') {
        drafts.delete(key(r.id));
        onClose();
        return;
      }
      // Still on its way: it lands when the Mac is back, so nothing's reloaded over it.
      setProblem(result.waiting);
    } catch (e) {
      if (!alive.current) return;
      setProblem(`${e instanceof Error ? e.message : String(e)} Your answer is kept. Reload before sending again.`);
      // Never retry a write automatically against a newer revision.
      sendingRef.current = false;
      setSending(false);
      await load(r.id, true);
      return;
    } finally {
      sendingRef.current = false;
      if (alive.current) setSending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key only reads threadId
  }, [backend, load, onClose, pictures, threadId]);

  if (review) {
    return (
      <ReviewBoard
        review={review}
        draft={draft}
        setDraft={setDraft}
        pictures={pictures}
        sending={sending}
        loading={loading}
        problem={problem}
        onClose={onClose}
        onAllReviews={() => {
          drafts.set(key(review.id), draftRef.current);
          void load(undefined);
        }}
        onReload={() => void load(review.id, true)}
        onSend={() => void send()}
      />
    );
  }
  return (
    <div className="rb rb-list-page" role="dialog" aria-modal="true" aria-label="Design reviews" tabIndex={-1} ref={focusOnOpen}>
      <header className="rb-list-head">
        <button className="rb-round" onClick={onClose} aria-label="Close" title="Close">
          <Icon.Close />
        </button>
        <h2>Reviews</h2>
        <span className="rb-round-space" />
      </header>
      <div className="rb-list">
        {loading ? (
          <div className="rb-wait">
            <span className="spinner" /> Waiting for the thread’s runner…
            <p className="rb-faint">The runner must be online to read or answer a review.</p>
          </div>
        ) : null}
        {problem ? (
          <div className="rb-problem" role="alert">
            <span>{problem}</span>
            <button className="btn" disabled={loading || sending} onClick={() => void load(reviewId || undefined, true)}>
              Reload review
            </button>
          </div>
        ) : null}
        {!loading && !entries.length && !problem ? <p className="rb-faint">No pending reviews.</p> : null}
        {!loading
          ? entries.map((e) => (
              <button key={e.id} className="rb-entry" disabled={loading} onClick={() => void load(e.id)} title="Opens the design options">
                <span>{e.title}</span>
                <Icon.Chevron />
              </button>
            ))
          : null}
        {truncated ? <p className="rb-faint">Showing the first 100 reviews. Answer these to see the rest.</p> : null}
      </div>
    </div>
  );
}

// Each mark's part of its still, cut out as a JPEG for the runner to show
// beside the mark's line. A still the browser can't read leaves the mark
// without one: its box still goes.
async function cutOut(review: DesignReview, mark: UserMark, pictures: Map<string, ReviewPicture>): Promise<Blob | undefined> {
  const shot = review.options.find((o) => o.id === mark.optionId)?.shots[mark.shot];
  const still = shot ? pictures.get(shot.src) : undefined;
  if (!still) return undefined;
  try {
    // Reuse the visible, already budgeted still. Fetching the raw storage
    // URL here would bypass validation and the shared decoder reservation.
    const img = [...document.querySelectorAll<HTMLImageElement>('img[data-picture-source]')].find((i) => i.dataset.pictureSource === still.url && i.complete && i.naturalWidth > 0);
    if (!img) return undefined;
    const r = cutOutRect(mark.box, img.naturalWidth, img.naturalHeight);
    if (!r) return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = r.w;
    canvas.height = r.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, r.w, r.h);
    ctx.drawImage(img, r.sx, r.sy, r.sw, r.sh, 0, 0, r.w, r.h);
    return await new Promise<Blob | undefined>((resolve) => canvas.toBlob((b) => resolve(b ?? undefined), 'image/jpeg', 0.8));
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------ the board wrapper

function ReviewBoard({
  review,
  draft,
  setDraft,
  pictures,
  sending,
  loading,
  problem,
  onClose,
  onAllReviews,
  onReload,
  onSend,
}: {
  review: DesignReview;
  draft: ReviewDraft;
  setDraft: (d: ReviewDraft) => void;
  pictures: Map<string, ReviewPicture>;
  sending: boolean;
  loading: boolean;
  problem?: string;
  onClose: () => void;
  onAllReviews: () => void;
  onReload: () => void;
  onSend: () => void;
}) {
  const pending = isPending(review);
  const busy = sending || loading;
  const canMark = review.canMark === true;
  const [toolPicked, setTool] = useState<Tool>('move');
  const [showNotes, setShowNotes] = useState(true);
  const [markLimitHit, setMarkLimitHit] = useState(false);
  const [menu, setMenu] = useState(false);
  const [snap, setSnap] = useState<CanvasSnapshot | null>(null);
  const canvasRef = useRef<ReviewCanvasHandle>(null);
  const chromeRef = useRef<HTMLDivElement>(null);
  const bandRef = useRef<HTMLDivElement>(null);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const [insets, setInsets] = useState({ top: 0, bottom: 0 });

  useLayoutEffect(() => {
    const read = () => {
      const top = chromeRef.current?.getBoundingClientRect().bottom ?? 0;
      const bandTop = bandRef.current?.getBoundingClientRect().top ?? window.innerHeight;
      const bottom = Math.max(0, window.innerHeight - bandTop);
      setInsets((v) => (v.top === top && v.bottom === bottom ? v : { top, bottom }));
    };
    read();
    const ro = new ResizeObserver(read);
    for (const el of [chromeRef.current, bandRef.current]) if (el) ro.observe(el);
    window.addEventListener('resize', read);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', read);
    };
  }, [pending, problem]);

  const nextN = nextMarkNumber(draft);
  const tool: Tool = nextN === undefined ? 'move' : toolPicked;
  const drawingOn = tool !== 'move' && canMark && pending && !busy;

  const placeMark = useCallback(
    (mark: Omit<UserMark, 'n'>) => {
      if (busy) return;
      const el = replyRef.current;
      const focused = el && document.activeElement === el;
      const added = addMark(draft, mark, focused ? { start: el.selectionStart, end: el.selectionEnd } : undefined);
      if (!added) {
        setMarkLimitHit(true);
        return;
      }
      setDraft(added.draft);
      if (focused) requestAnimationFrame(() => el.setSelectionRange(added.caret, added.caret));
    },
    [busy, draft, setDraft],
  );

  const togglePick = useCallback(
    (optionId: string) => {
      const picked = (draft.pickedIds ?? (draft.pickedId ? [draft.pickedId] : [])).includes(optionId);
      setDraft(pick(draft, optionId, !picked));
    },
    [draft, setDraft],
  );

  // Keys: Escape closes; the arrows walk the tour while not typing.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
      if (e.key === 'Escape') {
        if (menu) setMenu(false);
        else if (typing) (e.target as HTMLElement).blur();
        else onClose();
      } else if (!typing && e.key === 'ArrowRight') canvasRef.current?.step(1);
      else if (!typing && e.key === 'ArrowLeft') canvasRef.current?.step(-1);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [menu, onClose]);

  const renderNote = useCallback((text: string) => <MessageText text={text} />, []);
  const stop = snap ? snap.stop - 1 : 0;
  const totalStops = snap ? snap.stops : 1;

  return (
    <div className="rb" role="dialog" aria-modal="true" aria-label={review.title} tabIndex={-1} ref={focusOnOpen}>
      <ReviewCanvasView
        ref={canvasRef}
        review={review}
        draft={draft}
        pictures={pictures}
        tool={tool}
        showNotes={showNotes}
        pending={pending}
        busy={busy}
        canMark={canMark}
        liveHtml={false}
        topInset={insets.top}
        bottomInset={insets.bottom}
        renderNote={renderNote}
        onTogglePick={togglePick}
        onAddMark={placeMark}
        onMarkLimitHit={() => setMarkLimitHit(true)}
        onSnapshot={setSnap}
        onRequestMoveTool={() => setTool('move')}
      />

      <div className="rb-chrome" ref={chromeRef}>
        <div className="rb-top">
          <button className="rb-round" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <Icon.Close />
          </button>
          <div className="rb-title-menu">
            <button className="rb-heading" onClick={() => setMenu((m) => !m)} title="All reviews, reload" aria-expanded={menu}>
              <span>{review.title}</span>
              <Icon.ChevronDown />
            </button>
            {menu ? (
              <div className="rb-menu" role="menu">
                <button
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setMenu(false);
                    onAllReviews();
                  }}
                  title="The thread's pending reviews"
                >
                  All reviews
                </button>
                <button
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setMenu(false);
                    onReload();
                  }}
                  title="Load this review again from the Mac, keeping your answer"
                >
                  Reload review
                </button>
              </div>
            ) : null}
          </div>
          <span className="rb-round-space" />
        </div>
        <div className="rb-tools">
          {canMark && pending && (tool !== 'move' || nextN !== undefined) ? (
            <>
              <ToolButton tool="move" current={tool} set={setTool} busy={busy} name="Move and zoom" icon={<Icon.Hand />} clear={() => setMarkLimitHit(false)} />
              <ToolButton tool="circle" current={tool} set={setTool} busy={busy} name="Circle a part" icon={<Icon.Circle />} clear={() => setMarkLimitHit(false)} />
              <ToolButton tool="highlight" current={tool} set={setTool} busy={busy} name="Highlight a part" icon={<Icon.Highlighter />} clear={() => setMarkLimitHit(false)} />
              <ToolButton tool="pin" current={tool} set={setTool} busy={busy} name="Drop a pin" icon={<Icon.Pin />} clear={() => setMarkLimitHit(false)} />
              <span className="rb-divider" />
            </>
          ) : null}
          <button className={`rb-switch ${showNotes ? 'on' : ''}`} onClick={() => setShowNotes((n) => !n)} aria-pressed={showNotes} title={showNotes ? "Hide the agent's notes" : "Show the agent's notes"}>
            <span className="rb-knob" />
            Notes
          </button>
          <button className="rb-tool-text" onClick={() => canvasRef.current?.seeAll()} title="Fit everything on the screen">
            See all
          </button>
        </div>
        {drawingOn || markLimitHit ? (
          <div className="rb-hint">
            {markLimitHit && nextN === undefined
              ? 'That’s the most marks one answer can have.'
              : tool === 'pin'
                ? 'Click or tap a picture to drop a pin.'
                : tool === 'highlight'
                  ? 'Drag over part of a picture to highlight it.'
                  : 'Drag round part of a picture to circle it.'}
          </div>
        ) : null}
      </div>

      <div className="rb-band" ref={bandRef}>
        {problem ? (
          <div className="rb-problem" role="alert">
            <span>{problem}</span>
            <button className="rb-link" onClick={onReload} disabled={busy} title="Load the review again, keeping your answer">
              Reload
            </button>
          </div>
        ) : null}
        <div className="rb-tour">
          <button className="rb-step" onClick={() => canvasRef.current?.step(-1)} disabled={stop <= 0} aria-label="Back" title="Back (←)">
            <Icon.Back />
          </button>
          <span className="rb-count">
            {stop + 1} of {Math.max(1, totalStops)}
          </span>
          <button className="rb-step next" onClick={() => canvasRef.current?.step(1)} disabled={stop >= totalStops - 1} aria-label="Next" title="Next (→)">
            <Icon.Back />
          </button>
          {loading ? <span className="spinner" title="Loading the review" /> : null}
        </div>
        {pending ? (
          <>
            {(draft.marks ?? []).length ? (
              <div className="rb-chips">
                {[...(draft.marks ?? [])]
                  .sort((a, b) => a.n - b.n)
                  .map((m) => (
                    <span key={m.n} className="rb-chip">
                      <button
                        className="rb-chip-go"
                        onClick={() => {
                          const o = review.options.findIndex((x) => x.id === m.optionId);
                          if (o >= 0) canvasRef.current?.lookCloser(o, m.shot);
                        }}
                        title="Show the marked picture"
                      >
                        <span className="rb-chip-n">{m.n}</span> on {m.optionId}
                      </button>
                      <button
                        className="rb-chip-x"
                        disabled={busy}
                        onClick={() => setDraft(removeMark(draft, m.n))}
                        aria-label={`Remove mark ${m.n}`}
                        title={`Remove mark ${m.n}`}
                      >
                        <Icon.Close />
                      </button>
                    </span>
                  ))}
              </div>
            ) : null}
            <textarea
              ref={replyRef}
              className="rb-reply"
              placeholder="Add a reply"
              rows={1}
              value={draft.reply ?? ''}
              disabled={busy}
              onChange={(e) => {
                const next = { ...draft };
                if (e.target.value) next.reply = e.target.value;
                else delete next.reply;
                setDraft(next);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  if (!busy && canSend(draft, review)) onSend();
                }
              }}
              title="Your reply. Marks go in as [Mark n]; ⌘Return sends"
            />
            <div className="rb-actions">
              <button className={`rb-none ${draft.none ? 'on' : ''}`} disabled={busy} onClick={() => setDraft(pickNone(draft, !draft.none))} aria-pressed={!!draft.none} title={draft.none ? 'Take back none of them' : 'None of them will do'}>
                None of them
              </button>
              <button className={`rb-send ${sending ? 'sending' : ''}`} disabled={busy || !canSend(draft, review)} onClick={onSend} title="Send your answer to the thread">
                {sending ? <span className="spinner" /> : null}
                {sendLabel(draft, review, sending)}
              </button>
            </div>
          </>
        ) : (
          <p className="rb-faint">This review is {review.status}. Answer it on the Mac if it’s still open there.</p>
        )}
      </div>
    </div>
  );
}

function ToolButton({ tool, current, set, busy, name, icon, clear }: { tool: Tool; current: Tool; set: (t: Tool) => void; busy: boolean; name: string; icon: ReactNode; clear: () => void }) {
  const on = tool === current;
  return (
    <button
      className={`rb-tool ${on ? 'on' : ''}`}
      disabled={busy && tool !== 'move'}
      onClick={() => {
        set(tool);
        clear();
      }}
      aria-label={name}
      aria-pressed={on}
      title={name}
    >
      {icon}
    </button>
  );
}

function focusOnOpen(el: HTMLDivElement | null) {
  if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
}

// The board for a thread on Mike's page, reading and answering through Convex.
export default function ThreadReviews({ token, threadId, reviewId, onClose }: { token: string; threadId: string; reviewId: string; onClose: () => void }) {
  const client = useConvex();
  const backend = useMemo(() => convexReviews(client, token, threadId), [client, token, threadId]);
  return <DesignReviews backend={backend} threadId={threadId} reviewId={reviewId} onClose={onClose} />;
}
