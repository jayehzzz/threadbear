// How wide a review option's lone shot is drawn in the pane beside a thread
// (review-pane-host.tsx), so that it and its words fit without scrolling.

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
