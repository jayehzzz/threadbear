// The shared comparison canvas: dot grid, smooth pan/zoom/pinch, tour flights,
// option halos and titles, agent Caveat notes and doodle arrows, user marks
// (circle, highlight, pin), live sealed HTML iframes, and inline video/audio
// controls. Used directly by the web app (review-board.tsx) and embedded in
// native WebViews on Mac, iOS, Windows, Android and Linux (review-canvas-host.tsx).
import {
  Fragment,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import * as Icon from './icons';
import { BudgetedPicture } from './budgeted-picture';
import {
  clampZoom,
  ease,
  finishDrawing,
  fit,
  litDims,
  litOption,
  litShows,
  litShowsWords,
  M,
  markStrokes,
  nextMarkNumber,
  optionLabel,
  part,
  pathData,
  picks,
  pointerStrokes,
  screenRect,
  seedOf,
  shotAt,
  standard,
  stopIndex,
  stops as tourStops,
  swipeStroke,
  through,
  toScreen,
  toward,
  toWorld,
  wheelAction,
  zoomAt,
  layout as layBoard,
  type BoardLayout,
  type Camera,
  type DesignReview,
  type Lit,
  type Point,
  type Rect,
  type ReviewDraft,
  type ReviewShot,
  type Stop,
  type Tool,
  type UserMark,
} from './review-model';

export type CanvasPicture = {
  url: string;
  width?: number;
  height?: number;
  /** Sealed local page URL (tb-card://<token>/<page>) for live HTML cards. */
  cardUrl?: string;
};

export type ShotKey = `${number}:${number}`;
export const shotKey = (o: number, s: number): ShotKey => `${o}:${s}`;

export type PlaybackKind = 'clip' | 'sound' | 'page';
export type CanvasPlayback = { kind: PlaybackKind; option: number; shot: number };

export type CanvasSnapshot = {
  stop: number;
  stops: number;
  lit: string;
  roaming: boolean;
  /** A fly to a stop or a place is still under way (it lands on a frame at 650 ms). */
  flying: boolean;
  camera: [number, number, number];
  stopRect: [number, number, number, number] | null;
  peek: number | null;
  activeCard: [number, number] | null;
  playing: PlaybackKind | null;
  liveCards: [number, number][];
};

export type ReviewCanvasHandle = {
  go: (index: number) => void;
  step: (by: number) => void;
  jump: (by: number) => void;
  goOption: (option: number, shot?: number) => void;
  seeAll: () => void;
  showMark: (n: number) => void;
  lookCloser: (option: number, shot: number) => void;
  zoomBy: (factor: number) => void;
  zoomAtPoint: (x: number, y: number, factor: number) => void;
  panBy: (dx: number, dy: number) => void;
  stopActive: () => void;
  activateCard: (option: number, shot: number) => void;
  playMedia: (option: number, shot: number) => void;
  getSnapshot: () => CanvasSnapshot;
};

type Gesture =
  | { kind: 'pan'; last: Point; moved: number; down: Point; tap: boolean }
  | { kind: 'pinch'; anchor: Point; dist: number; scale: number }
  | { kind: 'draw'; tool: Exclude<Tool, 'move'>; points: Point[] }
  | { kind: 'none' };

type MediaPlayback = {
  key?: ShotKey;
  kind?: 'clip' | 'sound';
  playing: boolean;
  loading?: ShotKey;
  progress: number;
  currentTime: number;
  duration: number;
  muted: boolean;
  failed: Set<ShotKey>;
};

const INK: Record<string, string> = { yellow: '#F3B01C', green: '#6FD08C', rose: '#F07A9A' };
const inkOf = (ink?: string) => INK[ink ?? ''] ?? INK.yellow!;
const MARKER = 22;
const HTML_LOGICAL_WIDTH = 1024;
const MAX_LIVE_IFRAMES = 12;

export type ReviewCanvasViewProps = {
  review: DesignReview;
  draft: ReviewDraft;
  pictures: Map<string, CanvasPicture>;
  tool: Tool;
  showNotes: boolean;
  pending: boolean;
  busy: boolean;
  canMark: boolean;
  liveHtml: boolean;
  /** Desktop tour combines lead + option A into stop 1 (matching desktop/core/src/review_canvas.rs). */
  desktopTour?: boolean;
  topInset?: number;
  bottomInset?: number;
  initialFocus?: [number, number] | null;
  renderNote: (text: string) => ReactNode;
  onTogglePick: (optionId: string) => void;
  onAddMark: (mark: Omit<UserMark, 'n'>) => void;
  onMarkLimitHit?: () => void;
  onSnapshot?: (snapshot: CanvasSnapshot) => void;
  /** Where live HTML cards sit + their card token, in viewport px [x, y, w, h, token]. */
  onScrollZones?: (zones: [number, number, number, number, string][]) => void;
  /** True when the native WebView owns mouse-wheel zoom and trackpad pan directly. */
  nativeWheel?: boolean;
  onRequestMoveTool?: () => void;
};

function formatLit(lit?: Lit): string {
  if (!lit) return '';
  switch (lit.kind) {
    case 'lead':
      return 'Lead';
    case 'start':
      return 'Start';
    case 'opening':
      return `Opening(${lit.option})`;
    case 'shot':
      return `Shot(${lit.option}, ${lit.shot})`;
    case 'all':
      return 'All';
  }
}

function formatTime(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return '0:00';
  const total = Math.floor(secs);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const ReviewCanvasView = forwardRef<ReviewCanvasHandle, ReviewCanvasViewProps>(function ReviewCanvasView(
  {
    review,
    draft,
    pictures,
    tool,
    showNotes,
    pending,
    busy,
    canMark,
    liveHtml,
    desktopTour = false,
    topInset = 0,
    bottomInset = 0,
    initialFocus = null,
    renderNote,
    onTogglePick,
    onAddMark,
    onMarkLimitHit,
    onSnapshot,
    onScrollZones,
    nativeWheel = false,
    onRequestMoveTool,
  },
  ref,
) {
  const nextN = nextMarkNumber(draft);
  const drawingOn = tool !== 'move' && canMark && pending && !busy;
  const [drawingNow, setDrawing] = useState<{ tool: Exclude<Tool, 'move'>; points: Point[] } | null>(null);
  const drawing = busy ? null : drawingNow;
  const [spaceDown, setSpaceDown] = useState(false);
  const [draggingBoard, setDraggingBoard] = useState(false);

  // Track which live HTML iframes have finished initial load so the still underneath fades out cleanly.
  const [loadedFrames, setLoadedFrames] = useState<Set<string>>(() => new Set());

  // ---- measuring the words, so the layout matches what's drawn
  const measureRef = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<{ words: Map<string, number>; notes: Map<string, { w: number; h: number }> }>();
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    let live = true;
    void Promise.all([document.fonts.load(`700 ${M.noteSize}px Caveat`), document.fonts.ready])
      .catch(() => undefined)
      .then(() => {
        if (live) setFontsReady(true);
      });
    return () => {
      live = false;
    };
  }, []);
  const measureKey = `${review.id}:${review.revision}:${fontsReady}`;
  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    const words = new Map<string, number>();
    const notes = new Map<string, { w: number; h: number }>();
    el.querySelectorAll<HTMLElement>('[data-words]').forEach((n) => words.set(n.dataset.words!, n.offsetHeight));
    el.querySelectorAll<HTMLElement>('[data-note]').forEach((n) =>
      notes.set(n.dataset.note!, { w: Math.min(M.noteWidth, Math.ceil(n.getBoundingClientRect().width)), h: n.offsetHeight }),
    );
    setSizes({ words, notes });
  }, [measureKey]);

  // Each still's own size, from the host or once loaded.
  const [natural, setNatural] = useState<Map<string, number>>(() => new Map());
  const aspect = useCallback(
    (shot: ReviewShot) => {
      if (shot.kind === 'page' && liveHtml) {
        const p = pictures.get(shot.src);
        // Quick Look often generates an 800x800 square placeholder for JS HTML pages;
        // render live desktop HTML mockups at a natural 16:10 viewport instead.
        if (p?.width && p.height && Math.abs(p.width - p.height) > 2) return p.width / p.height;
        return 16 / 10;
      }
      const p = pictures.get(shot.src);
      if (p?.width && p.height) return p.width / p.height;
      const seen = natural.get(shot.src);
      if (seen) return seen;
      return shot.kind === 'page' ? 16 / 10 : 4 / 3;
    },
    [pictures, natural, liveHtml],
  );

  const board = useMemo<BoardLayout | undefined>(() => {
    if (!sizes) return undefined;
    return layBoard(review, aspect, {
      words: (text, width) => sizes.words.get(`${width}:${text}`) ?? M.wordsSize * 1.5,
      note: (text) => sizes.notes.get(text) ?? { w: M.noteWidth, h: M.noteSize * 1.1 },
    });
  }, [review, aspect, sizes]);
  const stops = useMemo<Stop[]>(() => {
    if (!board) return [];
    const list = tourStops(board);
    if (!desktopTour || !board.lead) return list;
    // Desktop tour combines lead + option A into Stop 1 (Start), matching desktop/core/src/review_canvas.rs.
    const leadIdx = list.findIndex((x) => x.lit.kind === 'lead');
    const startIdx = list.findIndex((x) => x.lit.kind === 'start');
    if (leadIdx >= 0 && startIdx >= 0) {
      const leadRect = list[leadIdx]!.rect;
      const startRect = list[startIdx]!.rect;
      const x0 = Math.min(leadRect.x, startRect.x);
      const y0 = Math.min(leadRect.y, startRect.y);
      const x1 = Math.max(leadRect.x + leadRect.w, startRect.x + startRect.w);
      const y1 = Math.max(leadRect.y + leadRect.h, startRect.y + startRect.h);
      const merged: Stop = { rect: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, lit: { kind: 'start' } };
      return list.filter((_, i) => i !== leadIdx).map((s) => (s.lit.kind === 'start' ? merged : s));
    }
    return list;
  }, [board, desktopTour]);

  // ---- the camera
  const canvasRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setView((v) => (v.w === r.width && v.h === r.height ? v : { w: r.width, h: r.height }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const area = useMemo<Rect>(() => {
    const bottom = Math.max(topInset + 40, view.h - bottomInset);
    return { x: 0, y: topInset, w: Math.max(1, view.w), h: Math.max(1, bottom - topInset) };
  }, [view, topInset, bottomInset]);
  const areaRef = useRef(area);
  useLayoutEffect(() => {
    areaRef.current = area;
  }, [area]);

  const [camera, setCameraState] = useState<Camera>({ s: 0.4, tx: 0, ty: 0 });
  const cameraRef = useRef(camera);
  const setCamera = useCallback((c: Camera) => {
    cameraRef.current = c;
    setCameraState(c);
  }, []);

  const flight = useRef<{ from: Camera; to: Camera; start: number; frame: number; timer: number } | null>(null);
  // Whether a fly is under way, as state so the host hears when one sets off and lands.
  const [flying, setFlying] = useState(false);
  const [stop, setStop] = useState(0);
  const stopRef = useRef(stop);
  const [roaming, setRoaming] = useState(false);
  const roamingRef = useRef(roaming);
  useLayoutEffect(() => {
    stopRef.current = stop;
    roamingRef.current = roaming;
  }, [stop, roaming]);

  const placed = useRef<{ reviewId: string; stops: Stop[]; w: number; h: number } | null>(null);
  const pendingNav = useRef<(() => void)[]>([]);
  const boardRef = useRef(board);
  const stopsRef = useRef(stops);
  useLayoutEffect(() => {
    boardRef.current = board;
    stopsRef.current = stops;
  }, [board, stops]);

  const land = useCallback(() => {
    if (!flight.current) return;
    cancelAnimationFrame(flight.current.frame);
    clearTimeout(flight.current.timer);
    flight.current = null;
    setFlying(false);
  }, []);

  const fly = useCallback(
    (to: Camera) => {
      land();
      const from = cameraRef.current;
      const f = { from, to, start: performance.now(), frame: 0, timer: 0 };
      const arrive = () => {
        if (flight.current !== f) return;
        cancelAnimationFrame(f.frame);
        clearTimeout(f.timer);
        flight.current = null;
        setFlying(false);
        setCamera(to);
      };
      const stepFrame = () => {
        if (flight.current !== f) return;
        const k = (performance.now() - f.start) / M.flightMs;
        if (k >= 1) return arrive();
        setCamera(toward(f.from, f.to, ease(k), { w: areaRef.current.w, h: areaRef.current.h }));
        f.frame = requestAnimationFrame(stepFrame);
      };
      flight.current = f;
      setFlying(true);
      f.frame = requestAnimationFrame(stepFrame);
      // WebKit draws no frames for a window out of sight (minimised, covered,
      // the screen locked), so the clock lands it too, as the app's own board
      // does: else it says it's still flying, at the old place, till it's seen.
      f.timer = window.setTimeout(arrive, M.flightMs + 50);
    },
    [land, setCamera],
  );
  useEffect(() => () => land(), [land]);

  const cameraFor = useCallback((s: Stop) => fit(s.rect, areaRef.current, 16, M.stopZoom), []);

  // Place initial stop once the board and viewport have dimensions.
  useLayoutEffect(() => {
    if (!stops.length || view.w <= 0 || view.h <= 0) return;
    const isNewReview = placed.current?.reviewId !== review.id;
    if (!isNewReview && placed.current?.stops === stops && placed.current.w === view.w && placed.current.h === view.h) return;
    const first = placed.current === null || isNewReview;
    placed.current = { reviewId: review.id, stops, w: view.w, h: view.h };
    let at = Math.min(stopRef.current, stops.length - 1);
    if (first) {
      if (initialFocus) {
        const idx = stopIndex(stops, initialFocus[0], initialFocus[1]);
        at = idx >= 0 ? idx : Math.max(0, stops.findIndex((s) => s.lit.kind === 'start'));
      } else {
        at = Math.max(0, stops.findIndex((s) => s.lit.kind === 'start'));
      }
      stopRef.current = at;
      roamingRef.current = false;
      setStop(at);
      setRoaming(false);
    }
    if (first || !roamingRef.current) {
      land();
      setCamera(fit(stops[at]!.rect, area, 16, M.stopZoom));
    }
    if (pendingNav.current.length) {
      const queued = pendingNav.current.splice(0);
      for (const fn of queued) fn();
    }
  }, [review.id, stops, view.w, view.h, area, initialFocus, land, setCamera]);

  // ---- playing videos and sounds inline, one at a time
  const [playback, setPlayback] = useState<MediaPlayback>({
    playing: false,
    progress: 0,
    currentTime: 0,
    duration: 0,
    muted: false,
    failed: new Set(),
  });
  const videoEl = useRef<HTMLVideoElement | null>(null);
  const audioEl = useRef<HTMLAudioElement | null>(null);

  const stopMedia = useCallback(() => {
    videoEl.current?.pause();
    audioEl.current?.pause();
    audioEl.current = null;
    setPlayback((p) =>
      p.key || p.playing || p.loading
        ? { ...p, key: undefined, kind: undefined, playing: false, loading: undefined, progress: 0, currentTime: 0, duration: 0 }
        : p,
    );
  }, []);
  useEffect(() => () => audioEl.current?.pause(), []);

  const stopActive = useCallback(() => {
    stopMedia();
  }, [stopMedia]);

  // Hold Space to pan over live HTML cards without losing your place.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || (t instanceof HTMLElement && t.isContentEditable)) return;
      setSpaceDown(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceDown(false);
    };
    const blur = () => setSpaceDown(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);

  const failPlay = useCallback((k: ShotKey) => {
    setPlayback((p) =>
      p.key === k || p.loading === k
        ? { ...p, key: undefined, kind: undefined, playing: false, loading: undefined, progress: 0, failed: new Set([...p.failed, k]) }
        : p,
    );
  }, []);

  const startMedia = useCallback(
    (o: number, s: number) => {
      const shot = review.options[o]?.shots[s];
      if (!shot || (shot.kind !== 'video' && shot.kind !== 'audio')) return;
      const url = shot.media ? pictures.get(shot.media)?.url : undefined;
      if (!url) return;
      const k = shotKey(o, s);
      if (playback.key === k) {
        const el = shot.kind === 'audio' ? audioEl.current : videoEl.current;
        if (!el) return;
        if (playback.playing) {
          el.pause();
          setPlayback((p) => ({ ...p, playing: false }));
        } else {
          if (el.ended) el.currentTime = 0;
          void el.play().catch(() => failPlay(k));
          setPlayback((p) => ({ ...p, playing: true }));
        }
        return;
      }
      stopMedia();
      if (shot.kind === 'audio') {
        const a = new Audio(url);
        audioEl.current = a;
        a.onloadedmetadata = () =>
          setPlayback((p) => (p.key === k ? { ...p, duration: Number.isFinite(a.duration) ? a.duration : 0 } : p));
        a.ontimeupdate = () =>
          setPlayback((p) =>
            p.key === k
              ? {
                  ...p,
                  currentTime: a.currentTime,
                  duration: Number.isFinite(a.duration) ? a.duration : p.duration,
                  progress: a.duration > 0 ? Math.min(1, a.currentTime / a.duration) : 0,
                }
              : p,
          );
        a.onended = () => setPlayback((p) => (p.key === k ? { ...p, playing: false, progress: 1 } : p));
        a.onerror = () => failPlay(k);
        a.onplaying = () => setPlayback((p) => (p.loading === k ? { ...p, loading: undefined } : p));
        setPlayback((p) => ({ ...p, key: k, kind: 'sound', playing: true, loading: k, progress: 0, currentTime: 0, duration: 0, muted: false }));
        void a.play().catch(() => failPlay(k));
      } else {
        setPlayback((p) => ({ ...p, key: k, kind: 'clip', playing: true, loading: k, progress: 0, currentTime: 0, duration: 0 }));
      }
    },
    [review, pictures, playback.key, playback.playing, stopMedia, failPlay],
  );

  const seekAudio = useCallback((frac: number) => {
    const a = audioEl.current;
    if (!a || !Number.isFinite(a.duration) || a.duration <= 0) return;
    const clamped = Math.max(0, Math.min(1, frac));
    a.currentTime = clamped * a.duration;
    setPlayback((p) => ({ ...p, progress: clamped, currentTime: a.currentTime }));
  }, []);

  const toggleAudioMute = useCallback(() => {
    const a = audioEl.current;
    if (!a) return;
    a.muted = !a.muted;
    setPlayback((p) => ({ ...p, muted: a.muted }));
  }, []);

  // ---- navigation helpers
  const go = useCallback(
    (i: number) => {
      const list = stopsRef.current;
      const s = list[i];
      if (!s) return;
      // The refs now, not after the re-render: moves queued before the stops
      // existed run back to back (pendingNav) and each reads stopRef. On a
      // slow Mac a fly-to and three Nexts all started from 0 and landed on
      // the same stop (desktop.yml, 30 Nov 2026).
      stopRef.current = i;
      roamingRef.current = false;
      setStop(i);
      setRoaming(false);
      fly(cameraFor(s));
    },
    [fly, cameraFor],
  );

  const seeAll = useCallback(() => {
    const list = stopsRef.current;
    if (!list.length) {
      pendingNav.current.push(() => {
        const ready = stopsRef.current;
        if (ready.length) go(ready.length - 1);
      });
      return;
    }
    go(list.length - 1);
  }, [go]);

  const step = useCallback(
    (by: number) => {
      const list = stopsRef.current;
      if (!list.length) {
        pendingNav.current.push(() => {
          const ready = stopsRef.current;
          if (!ready.length) return;
          const next = Math.max(0, Math.min(ready.length - 1, stopRef.current + by));
          go(next);
        });
        return;
      }
      const next = Math.max(0, Math.min(list.length - 1, stopRef.current + by));
      go(next);
    },
    [go],
  );

  const jump = useCallback(
    (by: number) => {
      const list = stopsRef.current;
      if (!list.length) {
        pendingNav.current.push(() => {
          const ready = stopsRef.current;
          const cur = ready[stopRef.current];
          const curOpt = cur ? litOption(cur.lit) : undefined;
          const count = review.options.length;
          if (count === 0) return;
          const next = curOpt !== undefined ? Math.max(0, Math.min(count - 1, curOpt + by)) : by > 0 ? 0 : count - 1;
          const idx = stopIndex(ready, next, 0);
          if (idx >= 0) go(idx);
        });
        return;
      }
      const cur = list[stopRef.current];
      const curOpt = cur ? litOption(cur.lit) : undefined;
      const count = review.options.length;
      if (count === 0) return;
      const next = curOpt !== undefined ? Math.max(0, Math.min(count - 1, curOpt + by)) : by > 0 ? 0 : count - 1;
      const idx = stopIndex(list, next, 0);
      if (idx >= 0) go(idx);
    },
    [review.options.length, go],
  );

  const goOption = useCallback(
    (option: number, shot = 0) => {
      const list = stopsRef.current;
      if (!list.length) {
        pendingNav.current.push(() => {
          const idx = stopIndex(stopsRef.current, option, shot);
          if (idx >= 0) go(idx);
        });
        return;
      }
      const idx = stopIndex(list, option, shot);
      if (idx >= 0) go(idx);
    },
    [go],
  );

  const lookCloser = useCallback(
    (o: number, s: number) => {
      const list = stopsRef.current;
      const i = stopIndex(list, o, s);
      if (i < 0) return;
      const picture = boardRef.current?.options[o]?.shots[s]?.picture;
      if (stopRef.current === i && !roamingRef.current && picture) {
        setRoaming(true);
        fly(fit(picture, areaRef.current, 12, M.maxZoom));
      } else {
        go(i);
      }
    },
    [fly, go],
  );

  const activateCard = useCallback(
    (o: number, s: number) => {
      const shot = review.options[o]?.shots[s];
      if (!shot || shot.kind !== 'page' || !liveHtml) return;
      const pic = pictures.get(shot.src);
      if (!pic?.cardUrl) return;
      stopMedia();
      if (tool !== 'move') onRequestMoveTool?.();
      const rect = boardRef.current?.options[o]?.shots[s]?.picture;
      if (rect) {
        const sr = screenRect(cameraRef.current, rect);
        if (sr.w < 360 || sr.x < 0 || sr.y < areaRef.current.y || sr.x + sr.w > areaRef.current.w || sr.y + sr.h > areaRef.current.y + areaRef.current.h) {
          setRoaming(true);
          fly(fit(rect, areaRef.current, 24, M.stopZoom));
        }
      }
    },
    [review, liveHtml, pictures, stopMedia, tool, onRequestMoveTool, fly],
  );

  const showMark = useCallback(
    (n: number) => {
      const b = boardRef.current;
      const m = (draft.marks ?? []).find((x) => x.n === n);
      if (!b || !m) return;
      const where = markPlace(b, review, m);
      if (!where) return;
      setRoaming(true);
      const around: Rect = { x: where.part.x - 160, y: where.part.y - 120, w: where.part.w + 320, h: where.part.h + 240 };
      fly(fit(around, areaRef.current, 16, M.stopZoom));
    },
    [draft.marks, review, fly],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      land();
      setRoaming(true);
      setCamera(zoomAt(cameraRef.current, { x: areaRef.current.w / 2, y: areaRef.current.y + areaRef.current.h / 2 }, factor));
    },
    [land, setCamera],
  );

  const zoomAtPoint = useCallback(
    (x: number, y: number, factor: number) => {
      land();
      setRoaming(true);
      setCamera(zoomAt(cameraRef.current, { x, y }, factor));
    },
    [land, setCamera],
  );

  const panBy = useCallback(
    (dx: number, dy: number) => {
      land();
      setRoaming(true);
      const c = cameraRef.current;
      setCamera({ ...c, tx: c.tx + dx, ty: c.ty + dy });
    },
    [land, setCamera],
  );

  // Decide which HTML cards should mount live iframes (near viewport, capped at MAX_LIVE_IFRAMES).
  const liveFrameKeys = useMemo(() => {
    const set = new Set<ShotKey>();
    if (!liveHtml || !board || view.w <= 0 || view.h <= 0) return set;
    const candidates: { k: ShotKey; dist: number }[] = [];
    const padX = view.w * 1.25;
    const padY = view.h * 1.25;
    const cx = view.w / 2;
    const cy = view.h / 2;
    for (const lo of board.options) {
      const opt = review.options[lo.index]!;
      for (const s of lo.shots) {
        const shot = opt.shots[s.shot]!;
        if (shot.kind !== 'page') continue;
        if (!pictures.get(shot.src)?.cardUrl) continue;
        const k = shotKey(lo.index, s.shot);
        const sr = screenRect(camera, s.picture);
        if (sr.x + sr.w < -padX || sr.x > view.w + padX || sr.y + sr.h < -padY || sr.y > view.h + padY) continue;
        const dist = Math.hypot(sr.x + sr.w / 2 - cx, sr.y + sr.h / 2 - cy);
        candidates.push({ k, dist });
      }
    }
    candidates.sort((a, b) => a.dist - b.dist);
    for (const c of candidates) {
      if (set.size >= MAX_LIVE_IFRAMES) break;
      set.add(c.k);
    }
    return set;
  }, [liveHtml, board, review, pictures, camera, view.w, view.h]);

  const liveCardsList = useMemo<[number, number][]>(
    () => [...liveFrameKeys].map((k) => k.split(':').map(Number) as [number, number]),
    [liveFrameKeys],
  );

  const buildSnapshot = useCallback((): CanvasSnapshot => {
    const s = stopsRef.current[stopRef.current];
    const activeCard: [number, number] | null = playback.key
      ? (playback.key.split(':').map(Number) as [number, number])
      : null;
    const playingKind: PlaybackKind | null = playback.key && playback.kind ? playback.kind : null;
    return {
      stop: stopRef.current + 1,
      stops: stopsRef.current.length,
      lit: formatLit(s?.lit),
      roaming: roamingRef.current,
      flying,
      camera: [cameraRef.current.s, cameraRef.current.tx, cameraRef.current.ty],
      stopRect: s ? [s.rect.x, s.rect.y, s.rect.w, s.rect.h] : null,
      peek: null,
      activeCard,
      playing: playingKind,
      liveCards: liveCardsList,
    };
  }, [playback.key, playback.kind, liveCardsList, flying]);

  // Notify host when discrete board state changes (and throttled during camera moves).
  useEffect(() => {
    onSnapshot?.(buildSnapshot());
  }, [stop, stops.length, roaming, playback.key, playback.kind, playback.playing, liveCardsList, camera.s, camera.tx, camera.ty, onSnapshot, buildSnapshot]);

  // Tell the host where live HTML cards sit (plus each card's tb-card:// token) so the
  // macOS host can pass mouse-wheel scroll to genuinely scrollable cards while zooming over
  // non-scrollable cards and the board. Cleared while a marking tool, Space or drag is active.
  useEffect(() => {
    if (!onScrollZones) return;
    const el = canvasRef.current;
    const zones: [number, number, number, number, string][] = [];
    if (el && board && tool === 'move' && !spaceDown && !draggingBoard) {
      const box = el.getBoundingClientRect();
      for (const lo of board.options) {
        const opt = review.options[lo.index];
        for (const sl of lo.shots) {
          if (!liveFrameKeys.has(shotKey(lo.index, sl.shot))) continue;
          const shot = opt?.shots[sl.shot];
          const cardUrl = shot ? pictures.get(shot.src)?.cardUrl : undefined;
          const token = cardUrl?.match(/^tb-card:\/\/([^/]+)\//)?.[1];
          if (!token) continue;
          const r = screenRect(camera, sl.picture);
          const x0 = Math.max(0, r.x);
          const y0 = Math.max(0, r.y);
          const x1 = Math.min(box.width, r.x + r.w);
          const y1 = Math.min(box.height, r.y + r.h);
          if (x1 <= x0 || y1 <= y0) continue;
          zones.push([Math.round(box.left + x0), Math.round(box.top + y0), Math.round(x1 - x0), Math.round(y1 - y0), token]);
        }
      }
    }
    onScrollZones(zones);
  }, [onScrollZones, board, review, pictures, tool, spaceDown, draggingBoard, liveFrameKeys, camera, view.w, view.h]);

  useImperativeHandle(
    ref,
    () => ({
      go,
      step,
      jump,
      goOption,
      seeAll,
      showMark,
      lookCloser,
      zoomBy,
      zoomAtPoint,
      panBy,
      stopActive,
      activateCard,
      playMedia: startMedia,
      getSnapshot: buildSnapshot,
    }),
    [go, step, jump, goOption, seeAll, showMark, lookCloser, zoomBy, zoomAtPoint, panBy, stopActive, activateCard, startMedia, buildSnapshot],
  );

  // ---- pointer gestures: pan, pinch, draw, tap/double-tap
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture>({ kind: 'none' });
  const lastTap = useRef<{ at: number; p: Point } | null>(null);

  const local = (e: { clientX: number; clientY: number }): Point => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const startPinch = () => {
    const [a, b] = [...pointers.current.values()];
    if (!a || !b) return;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    gesture.current = {
      kind: 'pinch',
      anchor: toWorld(cameraRef.current, mid),
      dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      scale: cameraRef.current.s,
    };
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    const isMiddle = e.button === 1;
    if (e.button !== 0 && !isMiddle && e.pointerType === 'mouse') return;
    const p = local(e);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, p);
    land();
    if (pointers.current.size >= 2) {
      setDrawing(null);
      setRoaming(true);
      startPinch();
      return;
    }
    if (drawingOn && !spaceDown && !isMiddle && nextN !== undefined) {
      const t = tool as Exclude<Tool, 'move'>;
      const w = toWorld(cameraRef.current, p);
      gesture.current = { kind: 'draw', tool: t, points: [w] };
      setDrawing({ tool: t, points: [w] });
      return;
    }
    if (drawingOn && !spaceDown && !isMiddle && nextN === undefined) onMarkLimitHit?.();
    gesture.current = { kind: 'pan', last: p, moved: 0, down: p, tap: !isMiddle };
    setDraggingBoard(true);
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    const g = gesture.current;
    if (g.kind === 'pinch') {
      const [a, b] = [...pointers.current.values()];
      if (!a || !b) return;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const s = clampZoom((g.scale * Math.hypot(a.x - b.x, a.y - b.y)) / g.dist);
      setCamera({ s, tx: mid.x - g.anchor.x * s, ty: mid.y - g.anchor.y * s });
    } else if (g.kind === 'pan') {
      const dx = p.x - g.last.x;
      const dy = p.y - g.last.y;
      g.last = p;
      g.moved += Math.abs(dx) + Math.abs(dy);
      if (g.moved > 5) {
        g.tap = false;
        if (!roamingRef.current) setRoaming(true);
        const c = cameraRef.current;
        setCamera({ ...c, tx: c.tx + dx, ty: c.ty + dy });
      }
    } else if (g.kind === 'draw' && g.tool !== 'pin') {
      const w = toWorld(cameraRef.current, p);
      const last = g.points.at(-1)!;
      if (Math.hypot(w.x - last.x, w.y - last.y) * cameraRef.current.s >= 3 && g.points.length < 400) {
        g.points = [...g.points, w];
        setDrawing({ tool: g.tool, points: g.points });
      }
    }
  };

  const onPointerUp = (e: ReactPointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size === 0) setDraggingBoard(false);
    const g = gesture.current;
    if (g.kind === 'pinch') {
      const rest = [...pointers.current.values()][0];
      gesture.current = rest ? { kind: 'pan', last: rest, moved: 99, down: rest, tap: false } : { kind: 'none' };
      return;
    }
    gesture.current = { kind: 'none' };
    if (g.kind === 'draw') {
      setDrawing(null);
      if (e.type === 'pointercancel' || busy || !board) return;
      const mark = finishDrawing(board, review, g.tool, g.points, MARKER / 2 / cameraRef.current.s);
      if (mark) onAddMark(mark);
      return;
    }
    if (g.kind === 'pan' && g.tap && e.type !== 'pointercancel' && board) {
      const p = local(e);
      const w = toWorld(cameraRef.current, p);
      const hit = shotAt(board, w);
      const now = performance.now();
      const double =
        lastTap.current !== null && now - lastTap.current.at < 350 && Math.hypot(p.x - lastTap.current.p.x, p.y - lastTap.current.p.y) < 30;
      lastTap.current = { at: now, p };
      if (hit) {
        lookCloser(hit.option, hit.shot);
      } else if (double) {
        seeAll();
      }
    }
  };

  // Wheel & macOS trackpad pinch-zoom
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (nativeWheel) return;
      land();
      const a = wheelAction({
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        deltaMode: e.deltaMode,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        wheelDeltaY: (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY,
      });
      const c = cameraRef.current;
      setCamera(a.kind === 'zoom' ? zoomAt(c, local(e), a.factor) : { ...c, tx: c.tx + a.dx, ty: c.ty + a.dy });
      setRoaming(true);
    };
    let gestureScale = 1;
    const gStart = (e: Event) => {
      e.preventDefault();
      // A pinch takes the camera, as a wheel does: a fly left going would land over it.
      land();
      gestureScale = 1;
    };
    const gChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      const c = cameraRef.current;
      setCamera(zoomAt(c, local(g), g.scale / gestureScale));
      gestureScale = g.scale;
      setRoaming(true);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('gesturestart', gStart);
    el.addEventListener('gesturechange', gChange);
    return () => {
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('gesturestart', gStart);
      el.removeEventListener('gesturechange', gChange);
    };
  }, [land, setCamera, nativeWheel]);

  const lit: Lit | undefined = !roaming && stops[stop] && litDims(stops[stop]!.lit) ? stops[stop]!.lit : undefined;
  const litKind = lit?.kind;
  const litOpt = lit ? litOption(lit) : undefined;
  const litShot = lit?.kind === 'shot' ? lit.shot : -1;
  const chosen = picks(draft);
  const s = camera.s;

  const world = useMemo(() => {
    if (!board) return null;
    const dim = (on: boolean) => (on ? 1 : 0.2);
    const size = { w: Math.max(1, maxRight(board)), h: Math.max(1, maxBottom(board)) };
    return (
      <>
        {board.options.map((laid) => {
          const option = review.options[laid.index]!;
          const picked = chosen.has(option.id);
          const mine = lit ? litOption(lit) === laid.index : true;
          return (
            <Fragment key={`b${laid.index}`}>
              <div className={`rb-halo ${picked ? 'picked' : ''}`} style={{ ...place(laid.halo), opacity: mine ? 1 : 0.55 }} />
              <div
                className={`rb-letter ${picked ? 'picked' : ''}`}
                style={{ left: laid.letter.x, top: laid.letter.y - M.letterSize * 0.1, opacity: mine ? 1 : 0.55 }}
                aria-hidden
              >
                {option.id}
              </div>
            </Fragment>
          );
        })}
        {board.lead && review.note ? (
          <div className="rb-lead" style={{ ...place(board.lead), opacity: dim(!lit || lit.kind === 'lead') }}>
            {renderNote(review.note)}
          </div>
        ) : null}
        {board.options.map((laid) => {
          const option = review.options[laid.index]!;
          const picked = chosen.has(option.id);
          return (
            <Fragment key={`c${laid.index}`}>
              <div className="rb-title" style={place(laid.title)}>
                <div className="rb-title-in">
                  {!option.reference && pending ? (
                    <button
                      className={`rb-tick ${picked ? 'on' : ''}`}
                      disabled={busy}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => onTogglePick(option.id)}
                      aria-label={`Choose ${option.id}, ${option.title}`}
                      aria-pressed={picked}
                      title={picked ? `Untick ${option.id}` : `Tick ${option.id}`}
                    >
                      {picked ? <Icon.Check /> : null}
                    </button>
                  ) : null}
                  <button
                    className="rb-name"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => go(stopIndex(stops, laid.index, 0))}
                    title="Show it on the board"
                  >
                    {optionLabel(option)}
                  </button>
                  {review.recommended === option.id ? (
                    <span className="rb-tag">
                      <span className="rb-star">★</span> Recommended
                    </span>
                  ) : null}
                  {option.reference ? <span className="rb-tag">Reference</span> : null}
                </div>
              </div>
              {laid.shots.map((sl) => {
                const shot = option.shots[sl.shot]!;
                const on = lit ? litShows(lit, laid.index, sl.shot) : true;
                const k = shotKey(laid.index, sl.shot);
                const pic = pictures.get(shot.src);
                const mediaUrl = shot.media ? pictures.get(shot.media)?.url : undefined;
                const isVideo = shot.kind === 'video';
                const isAudio = shot.kind === 'audio';
                const isPage = shot.kind === 'page';
                const isPlaying = playback.key === k;
                const pageInteractive = tool === 'move' && !spaceDown && !draggingBoard;
                const mountIframe = isPage && liveFrameKeys.has(k) && !!pic?.cardUrl;
                const logicalH = Math.max(320, Math.round((HTML_LOGICAL_WIDTH * sl.picture.h) / sl.picture.w));
                const frameScale = sl.picture.w / HTML_LOGICAL_WIDTH;
                const frameLoaded = pic?.cardUrl ? loadedFrames.has(pic.cardUrl) : false;
                const onScreenW = sl.picture.w * s;
                return (
                  <Fragment key={k}>
                    {picked ? (
                      <div
                        className="rb-ring"
                        style={{ ...place({ x: sl.picture.x - 6, y: sl.picture.y - 6, w: sl.picture.w + 12, h: sl.picture.h + 12 }), opacity: dim(on) }}
                      />
                    ) : null}
                    <div
                      className="rb-shot"
                      style={{ ...place(sl.picture), opacity: dim(on) }}
                      aria-label={pictureLabel(option.id, option.title, shot)}
                      role="img"
                    >
                      {!mountIframe || !frameLoaded ? (
                        <Still
                          key={pic?.url ?? ''}
                          url={pic?.url}
                          preview={shot.preview !== false}
                          isPage={isPage && mountIframe}
                          onSize={(w, h) => !pic?.width && setNatural((m) => (m.get(shot.src) === w / h ? m : new Map(m).set(shot.src, w / h)))}
                        />
                      ) : null}
                      {mountIframe && pic?.cardUrl ? (
                        <iframe
                          className="rb-page-frame"
                          src={pic.cardUrl}
                          sandbox="allow-scripts"
                          title={pictureLabel(option.id, option.title, shot)}
                          style={{
                            width: HTML_LOGICAL_WIDTH,
                            height: logicalH,
                            transform: `scale(${frameScale})`,
                            pointerEvents: pageInteractive ? 'auto' : 'none',
                          }}
                          onLoad={() =>
                            setLoadedFrames((prev) => (prev.has(pic.cardUrl!) ? prev : new Set(prev).add(pic.cardUrl!)))
                          }
                        />
                      ) : null}
                      {isVideo && isPlaying && mediaUrl ? (
                        <video
                          ref={(el) => {
                            videoEl.current = el;
                          }}
                          className="rb-video"
                          src={mediaUrl}
                          controls
                          autoPlay
                          loop
                          playsInline
                          style={{ pointerEvents: tool === 'move' && !spaceDown ? 'auto' : 'none' }}
                          onPointerDown={(e) => {
                            if (tool === 'move' && !spaceDown) e.stopPropagation();
                          }}
                          onPlay={() => setPlayback((p) => (p.key === k ? { ...p, playing: true, loading: undefined } : p))}
                          onPause={() => setPlayback((p) => (p.key === k ? { ...p, playing: false } : p))}
                          onPlaying={() => setPlayback((p) => (p.loading === k ? { ...p, loading: undefined } : p))}
                          onError={() => failPlay(k)}
                        />
                      ) : null}
                      {(isVideo || isAudio) && !isPlaying && mediaUrl && onScreenW >= 90 && tool === 'move' ? (
                        <button
                          className="rb-play-center"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            startMedia(laid.index, sl.shot);
                          }}
                          aria-label={`Play ${option.id}, ${shot.title ?? (isAudio ? 'sound' : 'video')}`}
                          title={`Play ${option.id}. ${option.title}${shot.title ? `, ${shot.title}` : ''}`}
                        >
                          <Icon.Play />
                        </button>
                      ) : null}
                      {isAudio && isPlaying ? (
                        <div
                          className="rb-audio-bar"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            className="rb-audio-btn"
                            onClick={() => startMedia(laid.index, sl.shot)}
                            aria-label={playback.playing ? 'Pause' : 'Play'}
                            title={playback.playing ? 'Pause' : 'Play'}
                          >
                            {playback.playing ? <Icon.StopFill /> : <Icon.Play />}
                          </button>
                          <div
                            className="rb-audio-track"
                            onClick={(e) => {
                              const r = e.currentTarget.getBoundingClientRect();
                              seekAudio((e.clientX - r.left) / Math.max(1, r.width));
                            }}
                          >
                            <div className="rb-audio-fill" style={{ width: `${playback.progress * 100}%` }} />
                          </div>
                          <span className="rb-audio-time">
                            {formatTime(playback.currentTime)} / {formatTime(playback.duration)}
                          </span>
                          <button
                            className="rb-audio-btn"
                            onClick={toggleAudioMute}
                            aria-label={playback.muted ? 'Unmute' : 'Mute'}
                            title={playback.muted ? 'Unmute' : 'Mute'}
                          >
                            {playback.muted ? '✕' : '♪'}
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {sl.caption.h > 0 ? (
                      <div className="rb-caption" style={{ ...place(sl.caption), opacity: dim(on) }}>
                        {shot.title ?? `${sl.shot + 1} of ${option.shots.length}`}
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}
              {laid.words && option.note ? (
                <div
                  className="rb-words"
                  style={{ left: laid.words.x, top: laid.words.y, width: laid.words.w, opacity: dim(lit ? litShowsWords(lit, laid.index) : true) }}
                >
                  {renderNote(option.note)}
                </div>
              ) : null}
            </Fragment>
          );
        })}
        {/* Marks & doodle arrows sit right above live HTML iframes and videos in the same stacking context. */}
        <svg className="rb-ink" width={size.w} height={size.h} aria-hidden>
          {showNotes
            ? board.options.flatMap((lo) => {
                const option = review.options[lo.index]!;
                return lo.shots.flatMap((sl) => {
                  const marks = option.shots[sl.shot]!.marks ?? [];
                  const on = lit ? litShows(lit, sl.option, sl.shot) : true;
                  return [
                    ...marks.map((m, i) => {
                      const strokes = markStrokes(sl.picture, m, seedOf(sl.option, sl.shot, i));
                      if (!strokes.length) return null;
                      const highlight = m.kind === 'highlight';
                      return (
                        <path
                          key={`m${sl.option}-${sl.shot}-${i}`}
                          d={pathData(strokes)}
                          className={highlight ? 'rb-swipe' : 'rb-line'}
                          stroke={inkOf(m.ink)}
                          style={{
                            opacity: dim(on) * (highlight ? 0.3 : 1),
                            ...(highlight ? { strokeWidth: Math.abs(part(sl.picture, m.box).h) * 1.05 } : {}),
                          }}
                        />
                      );
                    }),
                    ...sl.notes.map((n) =>
                      marks[n.mark] ? (
                        <path
                          key={`p${sl.option}-${sl.shot}-${n.mark}`}
                          d={pathData(pointerStrokes(n))}
                          className="rb-line"
                          stroke={inkOf(marks[n.mark]!.ink)}
                          style={{ opacity: dim(on) }}
                        />
                      ) : null,
                    ),
                  ];
                });
              })
            : null}
          {(draft.marks ?? []).map((m) => {
            const where = markPlace(board, review, m);
            if (!where || m.kind === 'pin') return null;
            const stroke = where.points.length > 1 ? through(where.points) : undefined;
            if (m.kind === 'highlight') {
              return (
                <path
                  key={`u${m.n}`}
                  className="rb-mine-swipe"
                  d={pathData([stroke ?? swipeStroke(where.part)])}
                  style={{ strokeWidth: `max(${where.part.h * 0.85}px, calc(4px / var(--s)))` }}
                />
              );
            }
            if (stroke) return <path key={`u${m.n}`} className="rb-mine" d={pathData([stroke])} />;
            return (
              <ellipse
                key={`u${m.n}`}
                className="rb-mine"
                cx={where.part.x + where.part.w / 2}
                cy={where.part.y + where.part.h / 2}
                rx={where.part.w / 2}
                ry={where.part.h / 2}
              />
            );
          })}
        </svg>
        {showNotes
          ? board.options.flatMap((lo) =>
              lo.shots.flatMap((sl) => {
                const marks = review.options[lo.index]!.shots[sl.shot]!.marks ?? [];
                const on = lit ? litShows(lit, sl.option, sl.shot) : true;
                return sl.notes.map((n) =>
                  marks[n.mark] ? (
                    <div
                      key={`n${sl.option}-${sl.shot}-${n.mark}`}
                      className="rb-note"
                      style={{ left: n.rect.x, top: n.rect.y, width: n.rect.w + 4, color: inkOf(marks[n.mark]!.ink), opacity: dim(on) }}
                    >
                      {marks[n.mark]!.note}
                    </div>
                  ) : null,
                );
              }),
            )
          : null}
      </>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lit by its parts, so pans don't rebuild the world
  }, [
    board,
    review,
    draft,
    litKind,
    litOpt,
    litShot,
    showNotes,
    pictures,
    busy,
    pending,
    playback,
    stops,
    liveFrameKeys,
    loadedFrames,
    tool,
    spaceDown,
    draggingBoard,
    s,
    renderNote,
    onTogglePick,
    go,
    startMedia,
    failPlay,
    seekAudio,
    toggleAudioMute,
  ]);

  // Dot grid spacing: stays 18 to 36 px apart on screen.
  let gap = 48;
  while (gap * s < 18) gap *= 2;
  while (gap * s > 36) gap /= 2;
  const g = gap * s;
  const rem = (a: number) => ((a % g) + g) % g;

  return (
    <>
      <div
        ref={canvasRef}
        className={`rb-canvas${drawingOn && !spaceDown ? ' drawing' : ''}${spaceDown ? ' panning' : ''}`}
        style={{ backgroundSize: `${g}px ${g}px`, backgroundPosition: `${rem(camera.tx) - g / 2}px ${rem(camera.ty) - g / 2}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="rb-world" style={{ transform: `translate(${camera.tx}px, ${camera.ty}px) scale(${s})`, '--s': s } as CSSProperties}>
          {world}
          {drawing && drawing.points.length > 1 ? (
            <svg className="rb-ink" width={1} height={1} aria-hidden>
              <path className={drawing.tool === 'highlight' ? 'rb-mine-swipe drawing' : 'rb-mine'} d={pathData([through(drawing.points)])} />
            </svg>
          ) : null}
        </div>
        {/* Screen-space mark number badges (stay crisp at any zoom). */}
        {board
          ? (draft.marks ?? []).map((m) => {
              const where = markPlace(board, review, m);
              if (!where) return null;
              const pin = m.kind === 'pin';
              const spot = toScreen(
                camera,
                pin ? (where.points[0] ?? { x: where.part.x, y: where.part.y }) : { x: where.part.x, y: where.part.y },
              );
              return (
                <div key={`badge${m.n}`} className={`rb-badge ${pin ? 'pin' : ''}`} style={{ left: spot.x - 13, top: pin ? spot.y - 26 : spot.y - 13 }} aria-hidden>
                  {m.n}
                </div>
              );
            })
          : null}
        {!board ? (
          <div className="rb-wait center">
            <span className="spinner" />
          </div>
        ) : null}
      </div>

      {/* Off-screen text measurement so board layout matches rendered typography. */}
      <div className="rb-measure" ref={measureRef} aria-hidden>
        {review.note?.trim() ? (
          <div className="rb-words" data-words={`${M.leadWidth - 48}:${review.note}`} style={{ width: M.leadWidth - 48 }}>
            {renderNote(review.note)}
          </div>
        ) : null}
        {review.options.map((o) =>
          o.note?.trim() ? (
            <div key={o.id} className="rb-words" data-words={`${M.pictureWidth}:${o.note}`} style={{ width: M.pictureWidth }}>
              {renderNote(o.note)}
            </div>
          ) : null,
        )}
        {[...new Set(review.options.flatMap((o) => o.shots.flatMap((sh) => (sh.marks ?? []).flatMap((m) => (m.note ? [m.note] : [])))))].map((note) => (
          <div key={note} className="rb-note measuring" data-note={note}>
            {note}
          </div>
        ))}
      </div>
    </>
  );
});

function Still({ url, preview, isPage, onSize }: { url?: string; preview: boolean; isPage?: boolean; onSize: (w: number, h: number) => void }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  if (!preview) return <div className="rb-still-note">No preview here. Open it on the Mac.</div>;
  if (!url) {
    return isPage ? <span className="spinner rb-still-spin" /> : <div className="rb-still-note">The preview is on its way from the Mac.</div>;
  }
  if (failed) return <div className="rb-still-note">Couldn’t load this picture.</div>;
  // The native host's private scheme serves only stills it decoded within the
  // desktop's picture budget and remade as bounded PNGs, held in its books
  // while the review is open (html_canvas.rs, still_for_webkit; Daybreak 236).
  // Web storage, including legacy files, is checked here.
  const Picture = url.startsWith('tb-canvas:') ? 'img' : BudgetedPicture;
  return (
    <>
      {!loaded ? <span className="spinner rb-still-spin" /> : null}
      <Picture
        data-picture-source={url}
        src={url}
        alt=""
        draggable={false}
        onLoad={(e) => {
          setLoaded(true);
          const img = e.currentTarget;
          if (img.naturalWidth && img.naturalHeight) onSize(img.naturalWidth, img.naturalHeight);
        }}
        onError={() => setFailed(true)}
        {...(Picture === BudgetedPicture ? { onRefused: () => setFailed(true) } : {})}
      />
    </>
  );
}

function place(r: Rect): CSSProperties {
  return { left: r.x, top: r.y, width: r.w, height: r.h };
}

function maxRight(b: BoardLayout) {
  return b.bounds.x + b.bounds.w;
}

function maxBottom(b: BoardLayout) {
  return b.bounds.y + b.bounds.h;
}

export function markPlace(board: BoardLayout, review: DesignReview, m: UserMark): { part: Rect; points: Point[] } | undefined {
  const o = review.options.findIndex((x) => x.id === m.optionId);
  const laid = board.options[o]?.shots[m.shot];
  if (!laid) return undefined;
  const p = laid.picture;
  return { part: standard(part(p, m.box)), points: (m.path ?? []).flatMap((q) => (q.length === 2 ? [{ x: p.x + q[0]! * p.w, y: p.y + q[1]! * p.h }] : [])) };
}

function pictureLabel(id: string, title: string, shot: ReviewShot): string {
  const kind = shot.kind === 'video' ? ', video' : shot.kind === 'audio' ? ', sound' : shot.kind === 'page' ? ', page' : '';
  const notes = (shot.marks ?? []).flatMap((m) => (m.note ? [m.note] : []));
  return `${id}, ${title}: ${shot.title ?? 'picture'}${kind}${notes.length ? `. Marked: ${notes.join('; ')}` : ''}`;
}
