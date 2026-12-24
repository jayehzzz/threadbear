// How wide a review option's lone shot is drawn in the pane beside a thread
// (review-pane-host.tsx), so that it and its words fit without scrolling.

/** A page that doesn't say its size is laid out this wide, in its still's shape, as on the board. */
export const PAGE_WIDTH = 1024;

/** How big a page is laid out before it's scaled to its box: the size it says it is, or `PAGE_WIDTH` by its still's shape. */
export function pageLayout(aspect: number, saidWidth?: number, saidHeight?: number): { width: number; height: number; aspect: number } {
  if (saidWidth && saidHeight) return { width: saidWidth, height: saidHeight, aspect: saidWidth / saidHeight };
  return { width: PAGE_WIDTH, height: Math.max(320, Math.round(PAGE_WIDTH / aspect)), aspect };
}

/** Below this height a shot isn't shrunk to fit: it's too small to judge, so the pane scrolls instead. */
export const FIT_FLOOR = 200;

/**
 * The width for a lone shot's box: the full width while that fits, or as
 * wide as the room left under the pane's padding and the shot's own words
 * allows (`room`, its height), kept to the shot's shape. Never narrower than
 * `FIT_FLOOR` tall would make it, and never wider than `full`. A size not
 * measured yet (0) leaves the full width.
 */
export function fitWidth(full: number, room: number, aspect: number, floor = FIT_FLOOR): number {
  if (full <= 0 || room <= 0 || !(aspect > 0)) return full;
  if (full / aspect <= room) return full;
  return Math.min(full, Math.floor(Math.max(room, floor) * aspect));
}
