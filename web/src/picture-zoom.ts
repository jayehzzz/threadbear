// Zoom and pan for a picture drawn to fit a space, the review pane's
// (review-pane-host.tsx). The same rules as the desktop app's viewer and
// files pane, whose copy is desktop/core/src/picture_zoom.rs: never smaller
// than fitting nor past MAX_ZOOM times it (or actual size, if further), a
// pinch or ⌘-scroll about the point under the fingers, a pan only as far as
// the edges, a double-click between fitting and actual size.

/** How far in, times the fitted size. */
export const MAX_ZOOM = 8;
/** What ⌘= and ⌘- go in and out by. */
export const STEP = 1.25;

export type Space = {
  /** The picture's own size, one pixel to a point (0 x 0 if not known). */
  natural: { w: number; h: number };
  /** The space it's drawn in. */
  view: { w: number; h: number };
  /** Whether fitting may draw a small picture bigger than it is. */
  upscale: boolean;
};

export type Zoom = { zoom: number; left: number; top: number };
export type Placed = { left: number; top: number; width: number; height: number };
export type ZoomStep = 'fit' | 'actual' | 'closer' | 'further';

export const FITTED: Zoom = { zoom: 1, left: 0, top: 0 };

function viewOf(s: Space) {
  return { w: Math.max(1, s.view.w), h: Math.max(1, s.view.h) };
}

export function fitted(s: Space): { w: number; h: number } {
  const v = viewOf(s);
  const { w, h } = s.natural;
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return v;
  let scale = Math.min(v.w / w, v.h / h);
  if (!s.upscale) scale = Math.min(scale, 1);
  return { w: w * scale, h: h * scale };
}

/** The zoom that draws the picture one pixel to a point. */
export function actual(s: Space): number {
  const { w } = s.natural;
  if (!(w > 0 && Number.isFinite(w))) return 1;
  return Math.max(1, w / fitted(s).w);
}

export function most(s: Space): number {
  return Math.max(MAX_ZOOM, actual(s));
}

export function isZoomed(z: Zoom): boolean {
  return z.zoom > 1.001;
}

/** Along one side: centred when it fits, else kept covering the space. */
function along(offset: number, size: number, room: number): number {
  return size > room + 0.5 ? Math.min(0, Math.max(room - size, offset)) : (room - size) / 2;
}

export function place(z: Zoom, s: Space): Placed {
  const v = viewOf(s);
  const f = fitted(s);
  const k = Math.min(most(s), Math.max(1, z.zoom));
  const width = f.w * k;
  const height = f.h * k;
  return { left: along(z.left, width, v.w), top: along(z.top, height, v.h), width, height };
}

export function overflows(p: Placed, s: Space): boolean {
  const v = viewOf(s);
  return p.width > v.w + 0.5 || p.height > v.h + 0.5;
}

/** Zooms to `zoom`, keeping the picture's point under `at` where it is. */
function zoomTo(z: Zoom, s: Space, zoom: number, at: { x: number; y: number }): Zoom {
  if (!Number.isFinite(zoom)) return z;
  const old = place(z, s);
  const u = Math.min(1, Math.max(0, (at.x - old.left) / Math.max(1, old.width)));
  const v = Math.min(1, Math.max(0, (at.y - old.top) / Math.max(1, old.height)));
  const next = Math.min(most(s), Math.max(1, zoom));
  const f = fitted(s);
  const vw = viewOf(s);
  const width = f.w * next;
  const height = f.h * next;
  return { zoom: next, left: along(at.x - u * width, width, vw.w), top: along(at.y - v * height, height, vw.h) };
}

export function zoomAt(z: Zoom, s: Space, factor: number, at: { x: number; y: number }): Zoom {
  return Number.isFinite(factor) && factor > 0 ? zoomTo(z, s, z.zoom * factor, at) : z;
}

export function panBy(z: Zoom, s: Space, dx: number, dy: number): Zoom {
  const p = place(z, s);
  const v = viewOf(s);
  return { zoom: z.zoom, left: along(p.left + dx, p.width, v.w), top: along(p.top + dy, p.height, v.h) };
}

/** A double-click: fitted goes to actual size there (or twice the size), else back to fitted. */
export function toggleAt(z: Zoom, s: Space, at: { x: number; y: number }): Zoom {
  if (isZoomed(z)) return FITTED;
  const a = actual(s);
  return zoomTo(z, s, a > 1.01 ? a : 2, at);
}

/** ⌘0, actual size, ⌘= and ⌘- (about the middle). */
export function step(z: Zoom, s: Space, how: ZoomStep): Zoom {
  const v = viewOf(s);
  const middle = { x: v.w / 2, y: v.h / 2 };
  switch (how) {
    case 'fit':
      return FITTED;
    case 'actual':
      return zoomTo(z, s, actual(s), middle);
    case 'closer':
      return zoomTo(z, s, z.zoom * STEP, middle);
    case 'further':
      return zoomTo(z, s, z.zoom / STEP, middle);
  }
}
