// The put sequence (docs/archive-search-plan.md, stage 3, S6; section f's
// Decisions 1 and 2; docs/protocol/keys.md's `liveSegments`,
// `indexUploadUrl` and `putSegment`): a built period's segment into Convex,
// one put a period, a group's periods newest first.
//
// - Each try at a period is a put under a fresh random name (putId); only
//   putSegment's own retry after a lost answer or a thrown `retryLater`
//   repeats it.
// - `replaces` is exactly the runner's live segments whose t0 is in the
//   period (replacesFor). A put that would retire a segment reaching past
//   the period, with what's past it covered by nothing else, isn't made
//   (leavesGap): newest first (putOrder) puts that part first.
// - Only a put Convex took (`{ ok }`, a lost answer's repeat too) clears
//   the period's dirt (the worker's buildDone). Anything else keeps it.
// - One budget of tries a period a run (PUT_TRIES), whatever the answers:
//   retryLater, a lost answer, stale or gone and the replan, a part whose
//   upload got no answer. So no mix of them loops.
import crypto from 'node:crypto';
import { periodOf, periodSpan, type Period } from './archive-periods.ts';

export type LiveSegment = { id: string; t0: number; t1: number | null; builtRev?: number; buildSeq?: number; parts?: number; bytes?: number; at?: number };
export type Live = { segments: LiveSegment[]; more: boolean };
type PutRefused = 'stale' | 'gone' | 'front' | 'tooMany' | 'badArgs';
export type PutAnswer = { ok: true; id?: string } | { refused: PutRefused; message: string };
// What the backend gives the sequence (sync.ts archiveText, API 169).
export type SegmentBackend = {
  liveSegments(): Promise<Live>;
  indexUploadUrl(a: { bytes: number; replaces: string[]; put: string }): Promise<string>;
  upload(url: string, bytes: Uint8Array): Promise<string>;
  putSegment(a: { put: string; span: Period; replaces: string[]; segment?: { builtRev: number; buildSeq: number; parts: string[] } }): Promise<PutAnswer>;
};

// Tries at one period in one run, of every kind together.
const PUT_TRIES = 6;
// The first wait before the same put again after a `retryLater`, doubling.
const PUT_RETRY_MS = 2_000;

/** A put's name: fresh and random for every try at a period (PUT_ID's letters). */
export function putId(): string {
  return crypto.randomBytes(12).toString('base64url');
}

/** Whether `t` is in the period. */
export const inPeriod = (t: number, p: Period) => t >= p.t0 && (p.t1 === null || t < p.t1);

/** The live segments a put of `p` must name: exactly those whose t0 is in it, sorted. */
export function replacesFor(live: LiveSegment[], p: Period): string[] {
  return live
    .filter((s) => inPeriod(s.t0, p))
    .map((s) => s.id)
    .sort();
}

// The first time in [a, b) the spans don't cover (b null: on for ever), or undefined.
function firstUncovered(spans: readonly Period[], a: number, b: number | null): number | undefined {
  let at = a;
  for (;;) {
    if (b !== null && at >= b) return undefined;
    // The furthest a span holding `at` reaches (null: for ever; undefined: none holds it).
    let reach: number | null | undefined;
    for (const s of spans) {
      if (s.t0 > at || (s.t1 !== null && s.t1 <= at)) continue;
      if (s.t1 === null) reach = null;
      else if (reach !== null && (reach === undefined || s.t1 > reach)) reach = s.t1;
    }
    if (reach === undefined) return at;
    if (reach === null) return undefined;
    at = reach;
  }
}

/**
 * Whether putting `p` now would leave time no segment covers: a segment it
 * retires that reaches past `p`'s end, its part past it covered by no live
 * segment starting at or after that end and no period done this run (put,
 * or found to have no words). Only those count: a live segment starting
 * before `p` (an old today whose period's put failed) was put before the
 * one retired, so it doesn't hold that one's later rows; one starting at or
 * after `p`'s end was put after it (that put would have replaced it
 * otherwise). R3's newest first puts that part first.
 */
export function leavesGap(live: LiveSegment[], p: Period, done: readonly Period[]): boolean {
  return gapAt(live, p, done) !== undefined;
}

// Where that gap would start: the time a newer put has to hold first.
function gapAt(live: LiveSegment[], p: Period, done: readonly Period[]): number | undefined {
  if (p.t1 === null) return undefined;
  const end = p.t1;
  const gone = live.filter((s) => inPeriod(s.t0, p));
  const later = [...live.filter((s) => s.t0 >= end), ...done];
  const gaps = gone.filter((s) => s.t1 === null || s.t1 > end).flatMap((s) => firstUncovered(later, end, s.t1) ?? []);
  return gaps.length ? Math.min(...gaps) : undefined;
}

/** Why `p` may not be put yet (leavesGap), naming the newer period it waits on (of `layout`, if given), or undefined. */
export function waitsOn(live: LiveSegment[], p: Period, done: readonly Period[], layout: readonly Period[] = []): string | undefined {
  const gap = gapAt(live, p, done);
  if (gap === undefined) return undefined;
  const first = layout.length ? periodSpan(periodOf([...layout], gap)) : `the one holding ${new Date(gap).toISOString().slice(0, 16)}`;
  return `putting it now would retire a segment whose later part no newer put holds yet: it waits on a newer period, ${first}`;
}

/**
 * The periods to put, newest first (R3): the dirty ones, and every period
 * of the layout that has to be put before one of them, as it holds what a
 * segment that one retires has past its end and nothing newer does (gapAt:
 * a midnight or a month end passed since it was put).
 */
export function putOrder(dirty: readonly Period[], live: LiveSegment[], layout: readonly Period[]): Period[] {
  const want = [...dirty];
  for (let i = 0; i < want.length; i++) {
    const p = want[i]!;
    // Each turn adds a period of the layout, so it ends.
    for (;;) {
      const gap = gapAt(live, p, want.filter((q) => p.t1 !== null && q.t0 >= p.t1));
      const first = gap === undefined ? undefined : periodOf([...layout], gap);
      if (!first || want.some((q) => q.t0 === first.t0)) break;
      want.push(first);
    }
  }
  return want.sort((a, b) => b.t0 - a.t0);
}

/** Whether `live` lists every live segment starting in `p` (all of them do, unless Convex has `more` than it lists, oldest first). */
export function allListed(live: Live, p: Period): boolean {
  const last = live.segments.at(-1);
  return !live.more || (p.t1 !== null && last !== undefined && p.t1 <= last.t0);
}

// A thrown error's kind (ConvexError's `data.kind`, or as convexPoster words it).
function errorKind(e: unknown): string | undefined {
  const k = (e as { data?: { kind?: unknown } } | null)?.data?.kind;
  if (typeof k === 'string') return k;
  return /"kind"\s*:\s*"(\w+)"/.exec(String((e as Error | null)?.message ?? ''))?.[1];
}

/** Convex refused this runner for good (`forbidden`): the whole sequence stops. */
export class PutForbidden extends Error {}
// The handover guard said no mid-put (putPeriod's own: it gives the period up).
class PutStopped extends Error {}

// How one period's put ended. `done`: Convex took it (`id`: the segment,
// none for a put that only retired, `none` when there was nothing to put
// or retire). `room`: Convex had no room for it. `stopped`: the handover
// guard said no, so no other period goes either. `lost`: its last try had
// no answer from Convex, so another period's may not either; `limited`: no
// more upload URLs this hour, so it wouldn't. `unsure`: a putSegment had no
// answer and nothing since says whether Convex took it. Anything but done keeps the period's dirt.
export type PutOutcome = { done: true; id?: string; none?: true; replaced: string[]; tries: number } | { done: false; why: string; room?: true; stopped?: true; lost?: true; limited?: true; unsure?: true; refused?: PutRefused; tries: number };

const MORE_LIVE = 'Convex has more live segments of this runner than it lists';

/**
 * One built period into Convex. `parts`: its segment's files in order
 * (none: no words, so the put only retires what it replaces, or there is
 * nothing to do). `live` is read and kept up to date: a DONE put's
 * replaced segments go and its own comes in. `done`: periods done this
 * run, for leavesGap; `layout`, the plan it's of, to name the one it waits
 * on. `mayPut` (the handover guard) is asked before every listing, ticket,
 * part and putSegment: a handover starting mid-put stops it there (one
 * whose answer is pending goes on). A try lists the live segments at most
 * once, and none goes on from a listing known to be out of date. Throws
 * PutForbidden.
 */
export async function putPeriod(
  be: SegmentBackend,
  p: Period,
  built: { builtRev: number; buildSeq: number; parts: Uint8Array[] },
  state: { live: Live; done: Period[] },
  o: { mayPut: () => string | undefined; wait: (ms: number) => Promise<void>; retryMs?: number; tries?: number; layout?: readonly Period[] },
): Promise<PutOutcome> {
  const most = o.tries ?? PUT_TRIES;
  let tries = 0;
  let put = putId();
  let stored: string[] | undefined;
  let last = '';
  let lost = false;
  let unsure = false;
  let later = 0;
  // `state.live` is out of date: the next try reads it before anything else.
  let relist = false;
  let uploadsRefused = 0;
  // What a ticket refused as badArgs named, until the next listing says whether that had changed.
  let ticketRefused: { replaces: string[]; why: string } | undefined;
  // A retire-only put whose answer was lost: what it named, so a later
  // look that finds them gone says it retired them.
  let retiring: string[] = [];
  const give = (why: string, more: { room?: true; stopped?: true; lost?: true; limited?: true; refused?: PutRefused } = {}): PutOutcome => ({ done: false, why, tries, ...(unsure ? { unsure } : {}), ...more });
  const noRoom = (e: unknown) => give(`no room for it in Convex now (${messageOf(e)})`, { room: true });
  const guard = () => {
    const busy = o.mayPut();
    if (busy) throw new PutStopped(busy);
  };
  const list = async (): Promise<void> => {
    guard();
    state.live = await be.liveSegments();
    relist = unsure = false;
  };
  // This put is over (its parts with it): a fresh name, from what's live now.
  const afresh = () => {
    put = putId();
    stored = undefined;
    relist = true;
  };
  tryLoop: while (tries < most) {
    tries++;
    const lastTry = tries >= most;
    try {
      if (relist) await list();
      if (!allListed(state.live, p)) return give(MORE_LIVE);
      guard();
      const replaces = replacesFor(state.live.segments, p);
      if (ticketRefused && sameIds(replaces, ticketRefused.replaces)) return give(`Convex refused a ticket for a part (${ticketRefused.why})`, { refused: 'badArgs' });
      ticketRefused = undefined;
      const behind = waitsOn(state.live.segments, p, state.done, o.layout);
      if (behind) return give(behind);
      if (!built.parts.length && !replaces.length) {
        // A lost retire-only answer that did go in: the segments it named are gone.
        const retired = retiring.filter((id) => !state.live.segments.some((s) => s.id === id));
        return retired.length ? { done: true, replaced: retired, tries } : { done: true, none: true, replaced: [], tries };
      }
      if (built.parts.length && !stored) {
        // Every part's ticket before any part goes: Convex counts the
        // tickets of a put as if stored, so the last one asks for room for
        // the whole segment, and none of it is sent when there isn't any.
        const urls: string[] = [];
        for (const bytes of built.parts) {
          guard();
          try {
            urls.push(await be.indexUploadUrl({ bytes: bytes.length, replaces, put }));
          } catch (e) {
            const kind = errorKind(e);
            if (kind === 'retryLater') return noRoom(e);
            if (kind === 'rateLimited') return give(`no more uploads for now (${messageOf(e)})`, { limited: true });
            if (kind === 'tooMany') return give(`Convex refused a ticket for a part (${messageOf(e)})`, { refused: 'badArgs' });
            if (kind !== 'badArgs') throw e;
            // A segment it names retired since the listing reads as badArgs
            // too: the next try reads the live set again, and if what it
            // replaces changed, that was it (a replan); if not, the call
            // itself is wrong (ticketRefused). Not known on the last try.
            lost = false;
            last = `Convex refused a ticket for a part, or a segment it replaces went since the listing (${messageOf(e)})`;
            ticketRefused = { replaces, why: messageOf(e) };
            afresh();
            continue tryLoop;
          }
        }
        const ids: string[] = [];
        for (const [i, bytes] of built.parts.entries()) {
          guard();
          try {
            ids.push(await be.upload(urls[i]!, bytes));
          } catch (e) {
            // The route refused it (a lapsed claim, a segment it replaces
            // retired since, or for good): one fresh put, never every part again and again.
            if (errorKind(e) === 'tooMany' && ++uploadsRefused > 1) return give(`Convex refused a part's upload again under a fresh put (${messageOf(e)})`);
            throw e;
          }
        }
        stored = ids;
      }
      guard();
      let a: PutAnswer;
      try {
        a = await be.putSegment({ put, span: p, replaces, ...(stored ? { segment: { builtRev: built.builtRev, buildSeq: built.buildSeq, parts: stored } } : {}) });
      } catch (e) {
        const kind = errorKind(e);
        if (kind === 'forbidden') throw e;
        // retryLater (its front couldn't be read), or no answer: the same put again.
        lost = kind === undefined;
        unsure ||= lost;
        last = kind === 'retryLater' ? `Convex couldn't read it back yet (${messageOf(e)})` : `putSegment got no answer (${messageOf(e)})`;
        if (!stored && kind !== 'retryLater') retiring = replaces;
        if (kind === 'retryLater' && !lastTry) await o.wait((o.retryMs ?? PUT_RETRY_MS) * 2 ** later++);
        continue;
      }
      unsure = false;
      if ('ok' in a) {
        state.live.segments = [...state.live.segments.filter((s) => !replaces.includes(s.id)), ...(a.id ? [{ id: a.id, t0: p.t0, t1: p.t1, buildSeq: built.buildSeq, bytes: built.parts.reduce((n, x) => n + x.length, 0) }] : [])].sort((x, y) => x.t0 - y.t0);
        return { done: true, ...(a.id ? { id: a.id } : {}), replaced: replaces, tries };
      }
      if (a.refused !== 'stale' && a.refused !== 'gone') return give(`Convex refused it as ${a.refused} (${a.message})`, { refused: a.refused });
      // What's live changed (or the put went): read it again, and a fresh put.
      lost = false;
      last = `Convex said ${a.refused} (${a.message})`;
      afresh();
    } catch (e) {
      if (e instanceof PutStopped) return give(e.message, { stopped: true });
      const kind = errorKind(e);
      if (kind === 'forbidden') throw new PutForbidden(messageOf(e));
      if (kind === 'retryLater') return noRoom(e);
      // A part's upload, or a listing, with no answer (or a refused
      // upload): the part may be stored or not, so the put is abandoned and
      // a fresh one started (its first ticket drops this one), from what's
      // live then.
      lost = kind === undefined;
      last = `a call got no answer, or an upload was refused (${messageOf(e)})`;
      afresh();
    }
  }
  return give(`tried ${most} times (${last})`, lost ? { lost } : {});
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
