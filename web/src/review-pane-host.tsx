// A design review beside the thread (the reviewPane experiment,
// runner/src/experiments/reviewPane.md): one option at a time, its pictures,
// pages, clips and sounds one under the other, and the agent's notes under
// each. A note that points at part of a picture has a ring in its ink's
// colour, the same colour its mark is drawn in on the picture; with the marks
// switched off a mark shows only while its note is pointed at (Mike, 4 Dec
// 2026). Runs in the same sealed web view as the comparison board
// (desktop/gpui/src/review_window/html_canvas.rs), with the same bridge:
//   Host -> Pane: window.__tbCanvas.sync(payload)
//   Pane -> Host: { type: 'ready' }, { type: 'at', option, shot, time? }
import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { markStrokes, part, pathData, seedOf, type AgentMark, type DesignReview, type ReviewOption, type ReviewShot } from './review-model';
import { fitWidth, pageLayout } from './review-pane-fit';
import { FITTED, isZoomed, overflows, panBy, place, step as zoomStep, toggleAt, zoomAt, type Space, type Zoom } from './picture-zoom';
import './review-pane.css';

/** Why the app stopped a page (html_canvas.rs, card_watch.rs): it's sent as its still from then on. */
type Stopped = 'froze' | 'cpu' | 'memory' | 'crashed';
type HostPicture = { src: string; url: string; width?: number; height?: number; pageWidth?: number; pageHeight?: number; cardUrl?: string; stopped?: Stopped };

/** What a stopped page's still says. The pages running when it happened are all stopped, as the app can't tell which did it. */
const STOPPED: Record<Stopped, string> = {
  froze: 'This page was stopped because the review froze while it ran.',
  cpu: 'This page was stopped because the review used too much of the processor while it ran.',
  memory: 'This page was stopped because the review used too much memory while it ran.',
  crashed: 'This page was stopped because the review crashed while it ran.',
};
const STOPPED_ALL = "This review's pages were stopped because reviews froze or overran several times.";

type PaneSync = {
  review: DesignReview & { tabbed?: boolean };
  pictures: HostPicture[];
  theme: 'dark' | 'light';
  /** The app's own colours, so the page sits in the pane without a seam. */
  colors?: { text?: string; quiet?: string; hairline?: string; fill?: string };
  /** Which option is showing. */
  option: number;
  /** Whether the agent's marks are drawn all the time, or only for a note pointed at. */
  marks: boolean;
  liveHtml: boolean;
  /** No page runs: the review was stopped too often (card_watch.rs). */
  stoppedAll?: boolean;
};

type NativeBridge = {
  webkit?: { messageHandlers?: { threadbear?: { postMessage: (msg: unknown) => void } } };
  chrome?: { webview?: { postMessage: (msg: unknown) => void } };
  ThreadbearAndroid?: { postMessage: (json: string) => void };
};

function postToHost(msg: Record<string, unknown>): void {
  const w = window as unknown as NativeBridge;
  if (w.webkit?.messageHandlers?.threadbear) w.webkit.messageHandlers.threadbear.postMessage(msg);
  else if (w.chrome?.webview) w.chrome.webview.postMessage(msg);
  else if (w.ThreadbearAndroid) w.ThreadbearAndroid.postMessage(JSON.stringify(msg));
  // The Mac's handler is hidden from page frames and relays only this window's own words.
  else window.postMessage(`__tb_canvas__:${JSON.stringify(msg)}`, '*');
}

/** The host's way in. The board's document declares `window.__tbCanvas` with its own payload, so this one goes through a cast. */
type PaneApi = { sync: (payload: PaneSync) => void; command: (cmd: unknown) => void };
const host = window as unknown as { __tbCanvas?: PaneApi };

// The agent's three inks, as the board draws them.
const INK: Record<string, string> = { yellow: '#F3B01C', green: '#6FD08C', rose: '#F07A9A' };
const inkOf = (ink?: string) => INK[ink ?? ''] ?? INK.yellow!;

function formatTime(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function Note({ text }: { text: string }) {
  return (
    <div className="rp-md">
      <Markdown remarkPlugins={[remarkGfm]} components={{ a: ({ children }) => <span>{children}</span>, img: () => null }}>
        {text}
      </Markdown>
    </div>
  );
}

/** One thing playing at a time: starting a clip or sound stops the last, and
 *  the host stops it as the page goes out of sight (`pause`). `playing` is
 *  the shot that's playing now and `last` the one last started, for Space. */
const player: { stop?: () => void; playing?: number; last?: number } = {};
function stopPlaying(): void {
  player.stop?.();
  delete player.stop;
  delete player.last;
}

/** Each clip's and sound's play-or-pause, by its shot's place, for Space. */
const toggles = new Map<number, () => void>();

/** What Space plays or pauses: what's playing, or else the shot being looked
 *  at, the one last played, or the option's first clip or sound. */
function spaceToggle(looking: number): (() => void) | undefined {
  const first = [...toggles.keys()].sort((a, b) => a - b)[0];
  for (const shot of [player.playing, looking, player.last, first]) {
    const toggle = shot === undefined ? undefined : toggles.get(shot);
    if (toggle) return toggle;
  }
  return undefined;
}

function Shot(props: {
  option: number;
  index: number;
  shot: ReviewShot;
  count: number;
  positions?: Map<string, number>;
  pictures: Map<string, HostPicture>;
  marksOn: boolean;
  liveHtml: boolean;
  stoppedAll?: boolean;
  /** The option's own note, under its first shot's. */
  lead?: string;
  onTime: (shot: number, time: number | undefined) => void;
  /** A clip or sound was started: it's the one being looked at. */
  onStart: (shot: number) => void;
  /** The pane's height inside its padding, for an option's only shot: it
   *  and its words fit in that rather than scroll. */
  room?: number;
}) {
  const { option, index, shot, pictures, marksOn, liveHtml, lead, onTime, onStart } = props;
  const pic = pictures.get(shot.src);
  const mediaUrl = shot.media ? pictures.get(shot.media)?.url : undefined;
  const [hot, setHot] = useState<number | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [decoded, setDecoded] = useState({ w: 0, h: 0 });
  const width = pic?.width || decoded.w;
  const height = pic?.height || decoded.h;
  // Preserve a paused frame across question changes, without retaining
  // hidden players or allowing a clip to keep playing on another tab.
  const { positions } = props;
  const [resumeAt] = useState(() => positions?.get(shot.src) ?? 0);
  const [started, setStarted] = useState(resumeAt > 0);
  const resumePlayback = (el: HTMLMediaElement) => {
    if (resumeAt > 0 && resumeAt < el.duration) el.currentTime = resumeAt;
  };
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [sound, setSound] = useState({ playing: false, time: 0, duration: 0 });
  const box = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  // The section's width, and how tall its words are (all but the box).
  const [frame, setFrame] = useState({ w: 0, words: 0 });
  const media = useRef<HTMLMediaElement | null>(null);
  // A picture zooms and pans (picture-zoom.ts): a pinch or ⌘-scroll about
  // the point under the fingers, a drag or a plain scroll once zoomed, a
  // double-click between fitting and actual size, ⌘0, ⌘= and ⌘- once it's
  // been clicked. Another option starts again, as its shots are new.
  const [zoom, setZoom] = useState<Zoom>(FITTED);
  // The wheel's listener reads it as it is, not as it was when added.
  const zoomRef = useRef(zoom);
  useLayoutEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [panning, setPanning] = useState(false);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = section.current;
    if (!el) return undefined;
    const read = () => {
      const w = el.clientWidth;
      const words = el.offsetHeight - (box.current?.offsetHeight ?? 0);
      setFrame((f) => (f.w === w && f.words === words ? f : { w, words }));
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const isPage = shot.kind === 'page';
  const isVideo = shot.kind === 'video';
  const isAudio = shot.kind === 'audio';
  const marks: AgentMark[] = shot.marks ?? [];
  const pointing = marks.flatMap((m, i) => (m.note ? [{ m, i }] : []));
  const live = isPage && liveHtml && !!pic?.cardUrl;
  // Taken down (parked, stopped), it shows its still until it has loaded again.
  if (!live && frameLoaded) setFrameLoaded(false);
  const stopped = isPage ? (pic?.stopped ? STOPPED[pic.stopped] : props.stoppedAll && pic?.cardUrl ? STOPPED_ALL : undefined) : undefined;
  // A sound's still is its waveform: a strip, not a picture's height.
  const shape = width && height ? width / height : 16 / 10;
  const pageWidth = pic?.pageWidth;
  const pageHeight = pic?.pageHeight;
  const page = useMemo(() => pageLayout(shape, pageWidth, pageHeight), [shape, pageWidth, pageHeight]);
  // Its still, while that's what shows, in its own shape if that's another
  // one (a page whose size came after its still, or that couldn't be drawn).
  const alike = !width || !height || Math.abs(shape / page.aspect - 1) < 0.02;
  const aspect = isAudio ? 5 : live || alike ? page.aspect : shape;
  // An option's only shot fits the pane with its words, narrowed to its
  // shape, so a page that fits doesn't scroll by the height of its note.
  const fitW = props.room === undefined ? frame.w : fitWidth(frame.w, props.room - frame.words - 1, aspect);
  const fit = fitW < frame.w ? { width: fitW, marginInline: 'auto' } : undefined;

  const take = useCallback(
    (el: HTMLMediaElement | null) => {
      if (!el && media.current && positions) {
        positions.set(shot.src, media.current.currentTime);
        media.current.pause();
      }
      media.current = el;
    },
    [positions, shot.src],
  );
  const start = () => {
    stopPlaying();
    player.stop = () => media.current?.pause();
    player.last = index;
    setStarted(true);
    onStart(index);
    // A clip's player isn't there until it's started, and then plays by itself.
    void media.current?.play().catch(() => undefined);
  };
  const toggle = () => {
    const el = media.current;
    if (!el || el.paused) start();
    else el.pause();
  };
  const playable = (isVideo || isAudio) && !!mediaUrl;
  useEffect(() => {
    if (!playable) return undefined;
    toggles.set(index, toggle);
    return () => {
      if (toggles.get(index) === toggle) toggles.delete(index);
    };
  });
  const nowPlaying = (on: boolean) => {
    if (on) player.playing = index;
    else if (player.playing === index) delete player.playing;
  };
  const told = useRef(-1);
  const tell = (el: HTMLMediaElement) => {
    const whole = Math.floor(el.currentTime);
    if (whole === told.current) return;
    told.current = whole;
    onTime(index, el.currentTime);
  };

  // A still picture, not a clip, a sound or a live page.
  const zoomable = !!pic?.url && !isVideo && !isAudio && !live && shot.preview !== false;
  const space = useCallback(
    (): Space => ({ natural: { w: width, h: height }, view: { w: size.w, h: size.h }, upscale: true }),
    [width, height, size.w, size.h],
  );
  const local = (e: { clientX: number; clientY: number }) => {
    const r = box.current?.getBoundingClientRect();
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
  };
  // The wheel and the host's pinch, which React's own (passive) listeners can't hold back from the page.
  useEffect(() => {
    const el = box.current;
    if (!el || !zoomable) return undefined;
    const wheel = (e: WheelEvent) => {
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        setZoom((z) => zoomAt(z, space(), Math.exp(-e.deltaY * unit * 0.008), local(e)));
        return;
      }
      if (!isZoomed(zoomRef.current)) return;
      e.preventDefault();
      setZoom((z) => panBy(z, space(), -e.deltaX * unit, -e.deltaY * unit));
    };
    const pinch = (e: Event) => {
      const { x, y, factor } = (e as CustomEvent<{ x: number; y: number; factor: number }>).detail;
      setZoom((z) => zoomAt(z, space(), factor, local({ clientX: x, clientY: y })));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('rp-zoom', pinch);
    return () => {
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('rp-zoom', pinch);
    };
  }, [zoomable, space]);
  const placed = zoomable && size.w > 0 ? place(zoom, space()) : undefined;
  const zoomed = zoomable && isZoomed(zoom);
  const scale = placed && size.w > 0 ? placed.width / size.w : 1;
  const drawn = zoomed && placed ? { transform: `translate(${placed.left}px, ${placed.top}px) scale(${scale})`, transformOrigin: '0 0' } : undefined;
  const zoomKeys = (e: ReactKeyboardEvent) => {
    if (!zoomable || !e.metaKey || e.ctrlKey || e.altKey) return;
    const how = e.key === '=' || e.key === '+' ? 'closer' : e.key === '-' ? 'further' : e.key === '0' ? 'fit' : undefined;
    if (!how) return;
    e.preventDefault();
    e.stopPropagation();
    setZoom((z) => zoomStep(z, space(), how));
  };

  const name = shot.title ?? (props.count > 1 ? `${index + 1} of ${props.count}` : '');
  const label = `${name || 'picture'}${isVideo ? ', video' : isAudio ? ', sound' : isPage ? ', page' : ''}`;

  return (
    <section ref={section} className="rp-shot" data-shot={index}>
      {shot.title ? <div className="rp-title">{shot.title}</div> : null}
      <div
        ref={box}
        className={`rp-media${isAudio ? ' rp-sound' : ''}${zoomed ? (panning ? ' rp-panning' : ' rp-zoomed') : ''}`}
        style={{ aspectRatio: String(aspect), ...fit }}
        role="img"
        aria-label={label}
        tabIndex={zoomable ? -1 : undefined}
        title={zoomable ? 'Pinch or ⌘-scroll to zoom, double-click for actual size' : undefined}
        onKeyDown={zoomKeys}
        onDoubleClick={(e) => {
          if (!zoomable) return;
          const at = local(e);
          setZoom((z) => toggleAt(z, space(), at));
        }}
        onPointerDown={(e) => {
          if (!zoomable || e.button !== 0) return;
          e.currentTarget.focus({ preventScroll: true });
          if (!placed || !overflows(placed, space())) return;
          drag.current = { x: e.clientX, y: e.clientY };
          setPanning(true);
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const last = drag.current;
          if (!last) return;
          drag.current = { x: e.clientX, y: e.clientY };
          setZoom((z) => panBy(z, space(), e.clientX - last.x, e.clientY - last.y));
        }}
        onPointerUp={() => {
          drag.current = null;
          setPanning(false);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setPanning(false);
        }}
      >
        {pic?.url && !isAudio && shot.preview !== false && !(live && frameLoaded) ? (
          <img
            className={isPage ? 'rp-top' : undefined}
            src={pic.url}
            alt=""
            draggable={false}
            style={drawn}
            onLoad={(e) => {
              const img = e.currentTarget;
              if ((!pic.width || !pic.height) && img.naturalWidth && img.naturalHeight) setDecoded({ w: img.naturalWidth, h: img.naturalHeight });
            }}
          />
        ) : null}
        {live && size.w > 0 ? (
          <iframe
            className="rp-page"
            src={pic!.cardUrl}
            sandbox="allow-scripts"
            title={label}
            style={{ width: page.width, height: page.height, transform: `scale(${size.w / page.width})`, opacity: frameLoaded ? 1 : 0 }}
            onLoad={() => setFrameLoaded(true)}
          />
        ) : null}
        {stopped ? <div className="rp-stopped">{stopped}</div> : null}
        {isVideo && mediaUrl && started ? (
          <video
            ref={take}
            className="rp-video"
            src={mediaUrl}
            controls
            autoPlay={resumeAt === 0}
            onLoadedMetadata={(e) => resumePlayback(e.currentTarget)}
            loop
            playsInline
            onPlay={() => nowPlaying(true)}
            onPause={(e) => {
              nowPlaying(false);
              onTime(index, e.currentTarget.currentTime);
            }}
            onSeeked={(e) => onTime(index, e.currentTarget.currentTime)}
            onTimeUpdate={(e) => tell(e.currentTarget)}
          />
        ) : null}
        {isVideo && mediaUrl && !started ? (
          <button className="rp-play" onClick={start} aria-label={`Play ${label}`} title="Play (Space)">
            <PlayIcon />
          </button>
        ) : null}
        {isAudio && mediaUrl ? (
          <>
            <audio
              ref={take}
              src={mediaUrl}
              preload="metadata"
              onPlay={() => {
                nowPlaying(true);
                setSound((s) => ({ ...s, playing: true }));
              }}
              onPause={(e) => {
                nowPlaying(false);
                setSound((s) => ({ ...s, playing: false }));
                onTime(index, e.currentTarget.currentTime);
              }}
              onLoadedMetadata={(e) => {
                resumePlayback(e.currentTarget);
                const d = e.currentTarget.duration;
                setSound((s) => ({ ...s, duration: Number.isFinite(d) ? d : 0 }));
              }}
              onTimeUpdate={(e) => {
                const t = e.currentTarget.currentTime;
                setSound((s) => ({ ...s, time: t }));
                tell(e.currentTarget);
              }}
            />
            <div className="rp-sound-bar">
              <button className="rp-sound-play" onClick={toggle} aria-label={sound.playing ? `Pause ${label}` : `Play ${label}`} title={sound.playing ? 'Pause (Space)' : 'Play (Space)'}>
                {sound.playing ? <PauseIcon /> : <PlayIcon />}
              </button>
              <div
                className="rp-sound-track"
                onClick={(e) => {
                  const el = media.current;
                  if (!el || !sound.duration) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  el.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width))) * sound.duration;
                }}
              >
                {pic?.url ? <img src={pic.url} alt="" draggable={false} /> : null}
                {sound.playing || sound.time > 0 ? <div className="rp-sound-fill" style={{ width: `${sound.duration ? (sound.time / sound.duration) * 100 : 0}%` }} /> : null}
              </div>
              <span className="rp-sound-time">{formatTime(sound.playing || sound.time ? sound.time : sound.duration)}</span>
            </div>
          </>
        ) : null}
        {size.w > 0 && marks.length && !(isVideo && started) ? (
          <svg className="rp-ink" width={size.w} height={size.h} aria-hidden style={drawn}>
            {marks.map((m, i) => {
              const shown = hot === i || (marksOn && (hot === null || !marks[hot]?.note));
              const faint = marksOn && hot !== null && hot !== i;
              if (!shown && !faint) return null;
              const frame = { x: 0, y: 0, w: size.w, h: size.h };
              const strokes = markStrokes(frame, m, seedOf(option, index, i));
              if (!strokes.length) return null;
              const swipe = m.kind === 'highlight';
              return (
                <path
                  key={i}
                  d={pathData(strokes)}
                  className={swipe ? 'rp-swipe' : 'rp-line'}
                  stroke={inkOf(m.ink)}
                  style={{ opacity: (swipe ? 0.3 : 1) * (faint ? 0.25 : 1), ...(swipe ? { strokeWidth: Math.abs(part(frame, m.box).h) * 1.05 } : {}) }}
                />
              );
            })}
          </svg>
        ) : null}
      </div>
      {pointing.length || lead || shot.note ? (
        <div className={`rp-notes${pointing.length ? ' rp-mixed' : ''}`}>
          {pointing.map(({ m, i }) => (
            <div
              key={i}
              className={`rp-note rp-points${hot === i ? ' rp-hot' : ''}`}
              style={{ ['--ink' as string]: inkOf(m.ink) }}
              onPointerEnter={() => setHot(i)}
              onPointerLeave={() => setHot((h) => (h === i ? null : h))}
              title={marksOn ? 'Shows which mark this is' : 'Shows where on the picture this is'}
            >
              <span className="rp-ring" aria-hidden />
              <span>{m.note}</span>
            </div>
          ))}
          {shot.note ? (
            <div className="rp-note">
              <Note text={shot.note} />
            </div>
          ) : null}
          {lead ? (
            <div className="rp-note">
              <Note text={lead} />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden>
      <path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l11-6.8a.8.8 0 0 0 0-1.4l-11-6.8A.8.8 0 0 0 8 5.2z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden>
      <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" />
    </svg>
  );
}

function Pane({ state }: { state: PaneSync }) {
  const option: ReviewOption | undefined = state.review.options[state.option];
  const pictures = useMemo(() => new Map(state.pictures.map((p) => [p.src, p])), [state.pictures]);
  const scroller = useRef<HTMLDivElement>(null);
  const [positions] = useState(() => new Map<string, number>());
  const at = useRef({ shot: 0, times: new Map<number, number>() });
  const said = useRef('');
  // The pane's height inside its padding, for an option with one shot.
  const shown = option !== undefined;
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    const read = () => {
      const pad = getComputedStyle(el);
      setRoom(el.clientHeight - parseFloat(pad.paddingTop) - parseFloat(pad.paddingBottom));
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [shown]);

  const say = useCallback(() => {
    const { shot, times } = at.current;
    const time = times.get(shot);
    const msg = { type: 'at', option: state.option, shot, ...(time === undefined ? {} : { time: Math.floor(time) }) };
    const json = JSON.stringify(msg);
    if (json === said.current) return;
    said.current = json;
    postToHost(msg);
  }, [state.option]);

  // Another option: back to its top, nothing playing, nothing said yet.
  useLayoutEffect(() => {
    stopPlaying();
    delete player.playing;
    at.current = { shot: 0, times: new Map() };
    scroller.current?.scrollTo({ top: 0 });
    say();
  }, [state.option, say]);

  // The shot most in view is the one being looked at: the share of it that
  // shows, or of the pane for one taller than the pane. The earlier one wins
  // a tie, as when a whole option fits.
  const look = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const view = el.getBoundingClientRect();
    let best = 0;
    let most = -1;
    el.querySelectorAll<HTMLElement>('.rp-shot').forEach((node) => {
      const r = node.getBoundingClientRect();
      const seen = Math.max(0, Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top));
      const share = seen / Math.max(1, Math.min(r.height, view.height));
      if (share > most + 0.02) {
        most = share;
        best = Number(node.dataset.shot ?? 0);
      }
    });
    if (best !== at.current.shot) {
      at.current.shot = best;
      say();
    }
  }, [say]);

  // A clip or sound that's started is the one being looked at, wherever the
  // pane is scrolled to (a short sound under a tall picture, say).
  const onStart = useCallback(
    (shot: number) => {
      if (shot === at.current.shot) return;
      at.current.shot = shot;
      say();
    },
    [say],
  );

  // Space plays or pauses, as it does in any player. A clip's own controls
  // take it themselves when they have the keys.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return;
      const on = e.target;
      if (on instanceof HTMLMediaElement || on instanceof HTMLInputElement || on instanceof HTMLTextAreaElement) return;
      const toggle = spaceToggle(at.current.shot);
      // Nothing to play: Space scrolls the page, as usual.
      if (!toggle) return;
      // A button with the keys would press itself on the key coming up.
      e.preventDefault();
      if (e.type === 'keydown' && !e.repeat) toggle();
    };
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', key);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', key);
    };
  }, []);

  const onTime = useCallback(
    (shot: number, time: number | undefined) => {
      if (time === undefined) at.current.times.delete(shot);
      else at.current.times.set(shot, time);
      if (shot === at.current.shot) say();
    },
    [say],
  );

  if (!option) return null;
  const shots: ReactNode[] = option.shots.map((shot, i) => (
    <Shot
      key={`${state.option}:${i}:${shot.src}`}
      option={state.option}
      index={i}
      shot={shot}
      count={option.shots.length}
      positions={state.review.tabbed ? positions : undefined}
      pictures={pictures}
      marksOn={state.marks}
      liveHtml={state.liveHtml}
      stoppedAll={state.stoppedAll}
      lead={i === 0 ? option.note : undefined}
      onTime={onTime}
      onStart={onStart}
      room={option.shots.length === 1 && room > 0 ? room : undefined}
    />
  ));
  return (
    <div ref={scroller} className="rp" onScroll={look}>
      {shots}
    </div>
  );
}

function App() {
  const [state, setState] = useState<PaneSync | null>(null);
  const [parked, setParked] = useState(false);
  useEffect(() => {
    host.__tbCanvas = {
      sync(payload: PaneSync) {
        const root = document.documentElement;
        root.dataset.theme = payload.theme;
        for (const [k, v] of Object.entries(payload.colors ?? {})) if (v) root.style.setProperty(`--rp-${k}`, v);
        setState(payload);
      },
      command(cmd: unknown) {
        const c = cmd as { kind?: string; on?: boolean; x?: number; y?: number; factor?: number } | null;
        if (c?.kind === 'pause') stopPlaying();
        // Out of sight a while: its pages come down (their workers end with
        // them) and load again once it's back.
        if (c?.kind === 'park') setParked(c.on === true);
        // A trackpad pinch, from the host (canvas_webkit.m): the picture under it zooms.
        if (c?.kind === 'zoomAt' && typeof c.x === 'number' && typeof c.y === 'number' && typeof c.factor === 'number') {
          const at = document.elementFromPoint(c.x, c.y)?.closest('.rp-media');
          at?.dispatchEvent(new CustomEvent('rp-zoom', { detail: { x: c.x, y: c.y, factor: c.factor } }));
        }
      },
    };
    postToHost({ type: 'ready' });
    return () => {
      delete host.__tbCanvas;
    };
  }, []);
  return state ? <Pane key={state.review.id} state={parked ? { ...state, liveHtml: false } : state} /> : null;
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
