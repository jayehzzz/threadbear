// Embedded native WebView host entry point for the shared comparison canvas.
// Runs inside Mac WKWebView, iOS WKWebView, Windows WebView2, Android WebView,
// or Linux CEF with zero Convex dependency. Communicates with the native host
// through a small typed bridge:
//   Host -> Canvas: window.__tbCanvas.sync(payload), .command(cmd)
//   Canvas -> Host: webkit.messageHandlers.threadbear / chrome.webview / ThreadbearAndroid
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ReviewCanvasView, type CanvasPicture, type CanvasSnapshot, type ReviewCanvasHandle } from './review-canvas-view';
import { isPending, type DesignReview, type ReviewDraft, type Tool, type UserMark } from './review-model';
import './styles.css';

type HostPictureEntry = {
  src: string;
  url: string;
  width?: number;
  height?: number;
  cardUrl?: string;
};

type SyncPayload = {
  review: DesignReview;
  draft: ReviewDraft;
  pictures: HostPictureEntry[];
  theme: 'dark' | 'light';
  tool: Tool;
  showNotes: boolean;
  canMark: boolean;
  liveHtml: boolean;
  initialFocus?: [number, number] | null;
};

type HostCommand =
  | { kind: 'go'; index: number }
  | { kind: 'step'; by: number }
  | { kind: 'jump'; by: number }
  | { kind: 'goOption'; option: number; shot?: number }
  | { kind: 'seeAll' }
  | { kind: 'showMark'; n: number }
  | { kind: 'lookCloser'; option: number; shot: number }
  | { kind: 'zoomBy'; factor: number }
  | { kind: 'zoomAt'; x: number; y: number; factor: number }
  | { kind: 'panBy'; dx: number; dy: number }
  | { kind: 'stopActive' }
  | { kind: 'activateCard'; option: number; shot: number }
  | { kind: 'playMedia'; option: number; shot: number };

type NativeBridge = {
  webkit?: { messageHandlers?: { threadbear?: { postMessage: (msg: unknown) => void } } };
  chrome?: { webview?: { postMessage: (msg: unknown) => void } };
  ThreadbearAndroid?: { postMessage: (json: string) => void };
};

function postToHost(msg: Record<string, unknown>): void {
  const w = window as unknown as NativeBridge;
  if (w.webkit?.messageHandlers?.threadbear) {
    w.webkit.messageHandlers.threadbear.postMessage(msg);
  } else if (w.chrome?.webview) {
    w.chrome.webview.postMessage(msg);
  } else if (w.ThreadbearAndroid) {
    w.ThreadbearAndroid.postMessage(JSON.stringify(msg));
  } else {
    // macOS WKWebView registers the native handler in defaultClientWorld
    // (hidden from untrusted card iframes) and relays only `e.source === window`.
    window.postMessage(`__tb_canvas__:${JSON.stringify(msg)}`, '*');
  }
}

function renderMarkdownNote(text: string) {
  return (
    <div className="md">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children }) => <span>{children}</span>,
          img: () => null,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}

type CanvasApi = {
  sync: (payload: SyncPayload) => void;
  command: (cmd: HostCommand) => void;
  getSnapshot: () => CanvasSnapshot | null;
};

declare global {
  interface Window {
    __tbCanvas?: CanvasApi;
  }
}

function EmbeddedCanvasApp() {
  const [state, setState] = useState<SyncPayload | null>(null);
  const canvasRef = useRef<ReviewCanvasHandle>(null);
  const queuedCommands = useRef<HostCommand[]>([]);
  const lastSnapJson = useRef('');

  const runCommand = useCallback((cmd: HostCommand) => {
    const h = canvasRef.current;
    if (!h) {
      queuedCommands.current.push(cmd);
      return;
    }
    switch (cmd.kind) {
      case 'go':
        h.go(cmd.index);
        break;
      case 'step':
        h.step(cmd.by);
        break;
      case 'jump':
        h.jump(cmd.by);
        break;
      case 'goOption':
        h.goOption(cmd.option, cmd.shot ?? 0);
        break;
      case 'seeAll':
        h.seeAll();
        break;
      case 'showMark':
        h.showMark(cmd.n);
        break;
      case 'lookCloser':
        h.lookCloser(cmd.option, cmd.shot);
        break;
      case 'zoomBy':
        h.zoomBy(cmd.factor);
        break;
      case 'zoomAt':
        h.zoomAtPoint(cmd.x, cmd.y, cmd.factor);
        break;
      case 'panBy':
        h.panBy(cmd.dx, cmd.dy);
        break;
      case 'stopActive':
        h.stopActive();
        break;
      case 'activateCard':
        h.activateCard(cmd.option, cmd.shot);
        break;
      case 'playMedia':
        h.playMedia(cmd.option, cmd.shot);
        break;
    }
  }, []);

  useEffect(() => {
    window.__tbCanvas = {
      sync(payload: SyncPayload) {
        document.documentElement.dataset.theme = payload.theme;
        setState(payload);
      },
      command: runCommand,
      getSnapshot() {
        return canvasRef.current?.getSnapshot() ?? null;
      },
    };
    postToHost({ type: 'ready' });
    return () => {
      delete window.__tbCanvas;
    };
  }, [runCommand]);

  // Drain any commands received before the first sync mounted the canvas.
  useEffect(() => {
    if (!state || !canvasRef.current || !queuedCommands.current.length) return;
    const list = queuedCommands.current.splice(0);
    for (const cmd of list) runCommand(cmd);
  }, [state, runCommand]);

  // Forward board keyboard shortcuts back to the host when no input is focused.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || (t instanceof HTMLElement && t.isContentEditable)) return;
      const lower = e.key.toLowerCase();
      if (e.key === 'Escape') {
        const snap = canvasRef.current?.getSnapshot();
        if (snap?.activeCard) {
          canvasRef.current?.stopActive();
          e.preventDefault();
          return;
        }
        postToHost({ type: 'key', key: 'escape' });
        e.preventDefault();
      } else if (e.key === 'ArrowRight') {
        canvasRef.current?.step(1);
        e.preventDefault();
      } else if (e.key === 'ArrowLeft') {
        canvasRef.current?.step(-1);
        e.preventDefault();
      } else if (e.key === 'ArrowDown') {
        canvasRef.current?.jump(1);
        e.preventDefault();
      } else if (e.key === 'ArrowUp') {
        canvasRef.current?.jump(-1);
        e.preventDefault();
      } else if (['0', 'n', 'v', 'o', 'h', 'p'].includes(lower)) {
        postToHost({ type: 'key', key: lower });
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const pictures = useMemo(() => {
    const map = new Map<string, CanvasPicture>();
    for (const entry of state?.pictures ?? []) {
      map.set(entry.src, {
        url: entry.url,
        ...(entry.width !== undefined ? { width: entry.width } : {}),
        ...(entry.height !== undefined ? { height: entry.height } : {}),
        ...(entry.cardUrl !== undefined ? { cardUrl: entry.cardUrl } : {}),
      });
    }
    return map;
  }, [state?.pictures]);

  const handleTogglePick = useCallback((optionId: string) => {
    postToHost({ type: 'togglePick', optionId });
  }, []);

  const handleAddMark = useCallback((mark: Omit<UserMark, 'n'>) => {
    postToHost({ type: 'addMark', mark });
  }, []);

  const handleSnapshot = useCallback((snapshot: CanvasSnapshot) => {
    const encoded = JSON.stringify(snapshot);
    if (encoded === lastSnapJson.current) return;
    lastSnapJson.current = encoded;
    postToHost({ type: 'snapshot', snapshot });
  }, []);

  const lastZonesJson = useRef('');
  const handleScrollZones = useCallback((zones: [number, number, number, number, string][]) => {
    const encoded = JSON.stringify(zones);
    if (encoded === lastZonesJson.current) return;
    lastZonesJson.current = encoded;
    postToHost({ type: 'scrollZones', zones });
  }, []);

  const handleRequestMoveTool = useCallback(() => {
    postToHost({ type: 'setTool', tool: 'move' });
  }, []);

  if (!state) {
    return (
      <div className="rb rb-embed">
        <div className="rb-wait center">
          <span className="spinner" />
        </div>
      </div>
    );
  }

  return (
    <div className="rb rb-embed">
      <ReviewCanvasView
        ref={canvasRef}
        review={state.review}
        draft={state.draft}
        pictures={pictures}
        tool={state.tool}
        showNotes={state.showNotes}
        pending={isPending(state.review)}
        busy={false}
        canMark={state.canMark}
        liveHtml={state.liveHtml}
        desktopTour
        initialFocus={state.initialFocus ?? null}
        renderNote={renderMarkdownNote}
        onTogglePick={handleTogglePick}
        onAddMark={handleAddMark}
        onSnapshot={handleSnapshot}
        onScrollZones={handleScrollZones}
        nativeWheel
        onRequestMoveTool={handleRequestMoveTool}
      />
    </div>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <EmbeddedCanvasApp />
    </StrictMode>,
  );
}
