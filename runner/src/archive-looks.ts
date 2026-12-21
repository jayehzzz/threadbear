// The index worker's looks through what the archive may hold in Convex for
// values it wasn't masked with (ArchiveIndex.scanNext, scanStep), one at a
// time. A look whose thread is part read (new events coming in) is parked
// where it is, nothing recorded, so the looks go on with other threads
// (decision 1 of the stage 2 review, round 6); it goes on, ahead of any
// other, once its thread is read to the end (`changed`), or tried again
// after SCAN_WAIT_MS, so a busy thread's look still gets through.
import type { ScanCursor } from './archive-index.ts';

type Found = (text: string, before: string, after: string) => boolean;
// `waits`: how many times in a row it found its thread part read.
type Look = { cursor: ScanCursor; found: Found; waits?: number };

type LooksOptions = {
  next: () => ScanCursor | undefined;
  step: (found: Found, cursor: ScanCursor, maxMs: number) => ScanCursor;
  // The values a thread's look looks for: those known now newer than its `cov`.
  found: (cov: number) => Found;
  now?: () => number;
};

const SCAN_WAIT_MS = 1000;
// A look parked this many times in a row (about five minutes: a thread
// whose indexing keeps failing stays part read for good) gives up, nothing
// recorded: the thread still owes it, and scanNext takes it up again once
// it's read whole.
export const MAX_WAITS = 300;
// Whether a thread may be due a look is asked of the index when something changed, or at most this often.
const SCAN_ASK_MS = 5000;

export class Looks {
  private look: Look | undefined;
  private parked = new Map<string, { look: Look; at: number }>();
  private maybe = true;
  private askedAt = -Infinity;

  private o: LooksOptions;

  constructor(o: LooksOptions) {
    this.o = o;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Something changed that may make a thread due; `id`: that thread is read to the end, so its parked look goes on now. */
  changed(id?: string): void {
    this.maybe = true;
    const p = id === undefined ? undefined : this.parked.get(id);
    if (p) p.at = 0;
  }

  /** The thread dropped or taken out: its look stops, nothing recorded. */
  stop(id: string): void {
    if (this.look?.cursor.id === id) this.look = undefined;
    this.parked.delete(id);
    this.maybe = true;
  }

  /** Every look forgotten (the index opened again). */
  reset(): void {
    this.look = undefined;
    this.parked.clear();
    this.maybe = true;
  }

  /** When a parked look is next due, if any is. */
  nextAt(): number | undefined {
    return this.parked.size ? Math.min(...[...this.parked.values()].map((p) => p.at)) : undefined;
  }

  /** Whether a look has a step to take now. */
  due(): boolean {
    if (this.look) return true;
    const now = this.now();
    for (const [id, p] of this.parked) {
      if (p.at > now) continue;
      this.parked.delete(id);
      this.look = p.look;
      return true;
    }
    if (!this.maybe && now - this.askedAt < SCAN_ASK_MS) return false;
    this.maybe = false;
    this.askedAt = now;
    const cursor = this.o.next();
    if (!cursor) return false;
    // Already begun and parked: it goes on from where it was.
    const p = this.parked.get(cursor.id);
    this.parked.delete(cursor.id);
    this.look = p?.look ?? { cursor, found: this.o.found(cursor.cov) };
    return true;
  }

  /** One step of the look due (call due first). True once a thread's look is through. */
  step(maxMs: number): boolean {
    const look = this.look;
    if (!look) return false;
    let next: ScanCursor;
    try {
      next = this.o.step(look.found, look.cursor, maxMs);
    } catch (e) {
      this.look = undefined;
      throw e;
    }
    if (next.done) {
      this.look = undefined;
      this.maybe = true;
      return true;
    }
    look.cursor = next;
    if (next.waiting) {
      this.look = undefined;
      look.waits = (look.waits ?? 0) + 1;
      if (look.waits < MAX_WAITS) this.parked.set(next.id, { look, at: this.now() + SCAN_WAIT_MS });
      this.maybe = true;
    } else look.waits = 0;
    return false;
  }
}
