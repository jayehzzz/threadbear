// Property tests for the web app's paging: a thread's live tail with older
// pages read once (transcript-merge.ts, driven as transcript.ts drives it),
// a shared page's live answer with older chunks (share-history.ts), and the
// turns a transcript folds into (turns.ts).
//
// Bug family "transcript merging: holes after paging or trimming, duplicate
// rows, rows lost or reordered":
//   4fd53ff51  Thread pane: an older page asked for before a reread or trim is
//              let go (the Mac app's twin of transcript.ts's ticket: a late
//              page went in above the new rows and left a hole for good)
//   6a8da158e  Convex I/O: restarts send only what changed (added
//              transcript-merge.ts: a tail past everything held starts again)
//   90b6291fc  Shared pages scroll back past a thread's newest 2,000 messages
//              (share-history.ts: rows sliding off the live answer are kept)
//   c66ffadf6  iPhone and shared pages: the live query stays small, older
//              messages are read once
//   778f9bb72  Daybreak 10 Nov: history on the phone and web (older's caps,
//              pictures kept once, rows let go earn no room)
//   2a29dec23  A transcript row is drawn once when a turn starts or runs again
//              (the Mac app's; here, fold showing every row exactly once)
//
// The server is a model: a true list of rows, growing only at the top (seqs
// increase, with gaps where a row isn't sent), answering a tail with its
// newest rows and a page with the rows before a seq, either cut short at
// random as a byte cap would. Sizes are scaled down from the real ones so
// pages turn over often.
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeOlder, mergeTail, type Held } from './transcript-merge.ts';
import { empty, firstSeq, hasMore, LOADED_MAX, nextBefore, OLDER_MAX_BYTES, OLDER_MAX_PICTURES, OLDER_MAX_ROWS, pictures, rowBytes, rows, takeLive, takeOlder, type History, type Page } from './share-history.ts';
import { fold, splitTurns, startsTurn, type Item, type TurnMessage } from './turns.ts';
import { array, bool, check, constant, elementOf, frequency, int, map, record, tuple, type Gen } from '../../runner/test/helpers/prop.ts';

// ---- the thread's transcript: mergeTail and mergeOlder ----

type Row = { seq: number };

// transcript.ts's TAIL, FIRST_OLDER and OLDER_PAGE, scaled down.
const TAIL = 4;
const FIRST_OLDER = 3;
const OLDER_PAGE = 5;

// The newest `limit` rows (fewer when `cut`, as a page of big rows stops
// short, but at least one), and whether there are more before them.
function newest(truth: Row[], limit: number, cut: number): { messages: Row[]; hasMore: boolean } {
  const k = truth.length ? Math.max(1, Math.min(limit - cut, truth.length)) : 0;
  return { messages: truth.slice(truth.length - k), hasMore: truth.length > k };
}

const before = (truth: Row[], seq: number) => truth.filter((r) => r.seq < seq);

// What transcript.ts's useTranscript does with each answer, without React:
// a tail merged in, a gap starting the reading over (its ticket goes up, so
// a page asked for before it is let go), the opening and a gap reading the
// first older page, and one page read at a time.
class Pane {
  held?: Held<Row>;
  reading = 0;
  busy = false;
  pending: { mine: number; beforeSeq: number; from: Held<Row>; limit: number }[] = [];

  tail(tail: { messages: Row[]; hasMore: boolean }): boolean {
    const opening = !this.held;
    const { held, gap } = mergeTail(this.held, tail);
    this.held = held;
    if (gap) {
      this.reading++;
      this.busy = false;
    }
    if (opening || gap) this.older(FIRST_OLDER);
    return gap;
  }

  older(limit: number): void {
    const from = this.held;
    if (this.busy || !from?.hasMore || !from.rows.size) return;
    const mine = ++this.reading;
    this.busy = true;
    this.pending.push({ mine, beforeSeq: Math.min(...from.rows.keys()), from, limit });
  }

  // A page answered (or failed: undefined), against the truth as it is now.
  land(i: number, truth: Row[], cut: number, fail: boolean): void {
    const p = this.pending.splice(i, 1)[0]!;
    if (!fail && p.mine === this.reading) {
      const page = newest(before(truth, p.beforeSeq), p.limit, cut);
      const once = mergeOlder(this.held ?? p.from, page);
      // The same page again changes nothing.
      assert.deepEqual(heldSeqs(mergeOlder(once, page)), heldSeqs(once));
      this.held = once;
    }
    if (p.mine === this.reading) this.busy = false;
  }
}

const heldSeqs = (h: Held<Row>) => [...h.rows.keys()].sort((a, b) => a - b);

type PaneAction =
  | { k: 'grow'; steps: number[] }
  | { k: 'tail'; cut: number; twice: boolean }
  | { k: 'land'; which: number; cut: number; fail: boolean }
  | { k: 'more' };

const step: Gen<number> = frequency([6, constant(1)], [3, int(2, 3)], [1, int(4, 40)]);

const paneAction: Gen<PaneAction> = frequency<PaneAction>(
  [4, map(array(step, { min: 1, max: 6 }), (steps) => ({ k: 'grow' as const, steps }))],
  [4, map(tuple(int(0, TAIL - 1), bool), ([cut, twice]) => ({ k: 'tail' as const, cut, twice }))],
  [4, map(tuple(int(0, 7), int(0, OLDER_PAGE - 1), frequency([5, elementOf(false)], [1, elementOf(true)])), ([which, cut, fail]) => ({ k: 'land' as const, which, cut, fail }))],
  [2, elementOf<PaneAction>({ k: 'more' })],
);

const paneCase = record({ start: array(step, { max: 30 }), actions: array(paneAction, { max: 60 }) });

function grow(truth: Row[], steps: number[]): void {
  for (const s of steps) truth.push({ seq: (truth.at(-1)?.seq ?? 0) + s });
}

// The truth's seqs from lo to hi: what a held run with no hole is.
const truthBetween = (truth: Row[], lo: number, hi: number) => truth.map((r) => r.seq).filter((s) => s >= lo && s <= hi);

function checkHeld(pane: Pane, truth: Row[]): void {
  const h = pane.held;
  if (!h) return;
  for (const [seq, r] of h.rows) assert.equal(r.seq, seq, 'each row is held under its own seq');
  const seqs = heldSeqs(h);
  if (!seqs.length) return;
  assert.deepEqual(seqs, truthBetween(truth, seqs[0]!, seqs.at(-1)!), 'what is held is a run of the truth with no hole');
  if (!h.hasMore) assert.equal(seqs[0], truth[0]!.seq, 'nothing above to load means the thread start is held');
}

test('the transcript held is always a run of the thread with no hole, and loading earlier reaches its start', async () => {
  await check('pane', paneCase, ({ start, actions }) => {
    const truth: Row[] = [];
    grow(truth, start);
    const pane = new Pane();
    let lastTail: Row[] = [];
    for (const a of actions) {
      if (a.k === 'grow') grow(truth, a.steps);
      else if (a.k === 'tail') {
        const tail = newest(truth, TAIL, a.cut);
        const gap = pane.tail(tail);
        lastTail = tail.messages;
        if (gap) {
          assert.deepEqual(heldSeqs(pane.held!), tail.messages.map((r) => r.seq), 'a gap holds exactly the tail');
          assert.equal(pane.held!.hasMore, true);
        }
        if (a.twice) {
          // The same answer again (a re-render, a live query re-sent).
          const again = mergeTail(pane.held, tail);
          assert.equal(again.gap, false, 'the same tail twice is never a gap');
          assert.deepEqual(heldSeqs(again.held), heldSeqs(pane.held!));
          assert.equal(again.held.hasMore, pane.held!.hasMore);
        }
      } else if (a.k === 'land') {
        if (pane.pending.length) pane.land(a.which % pane.pending.length, truth, a.cut, a.fail);
      } else pane.older(OLDER_PAGE);
      checkHeld(pane, truth);
      if (pane.held) for (const r of lastTail) assert.ok(pane.held.rows.has(r.seq), 'the last tail is always held');
    }
    // Then the thread goes quiet: a tail, every page on its way lands, and
    // "Load earlier messages" is pressed until there's no more.
    pane.tail(newest(truth, TAIL, 0));
    while (pane.pending.length) pane.land(0, truth, 0, false);
    for (let fuel = truth.length + 2; pane.held!.hasMore && fuel > 0; fuel--) {
      pane.older(OLDER_PAGE);
      assert.equal(pane.pending.length, 1, 'one page is asked for at a time');
      pane.land(0, truth, 0, false);
      checkHeld(pane, truth);
    }
    assert.equal(pane.held!.hasMore, false);
    assert.deepEqual(heldSeqs(pane.held!), truth.map((r) => r.seq), 'every row, once, in order');
  });
});

// A page that was asked for before a gap is what 4fd53ff51 let go: merged
// in, it would end far below the new rows. This pins why the ticket exists,
// so a later change to mergeOlder or the pane can't quietly lean on it.
test('only the ticket stops a page from before a gap leaving a hole', async () => {
  const gen = record({ held: int(3, 20), jump: int(2, 40), page: int(1, 5) });
  await check('stale page', gen, ({ held, jump, page }) => {
    const truth: Row[] = [];
    grow(truth, Array.from({ length: held + jump + TAIL }, () => 1));
    const old = mergeTail(undefined, newest(truth.slice(0, held), TAIL, 0)).held;
    const asked = Math.min(...old.rows.keys());
    const { held: now, gap } = mergeTail(old, newest(truth, TAIL, 0));
    assert.equal(gap, true);
    const late = mergeOlder(now, newest(before(truth, asked), page, 0));
    const seqs = heldSeqs(late);
    if (asked > 1) assert.notDeepEqual(seqs, truthBetween(truth, seqs[0]!, seqs.at(-1)!), 'merged anyway, it leaves a hole');
  });
});

// ---- a shared thread's page: share-history.ts ----

type SRow = { seq: number; text?: string };
type Pic = { seq: number; url: string };
type Truth = { rows: SRow[]; pics: Pic[]; urls: number };

// share.tsx's FIRST_PAGE and MORE, scaled down.
const LIVE = 6;
const MORE = 5;

// share:view: the newest rows (cut short at random, as its byte cap does),
// and the pictures from the page's first row on, or from 0 when it reaches
// the start; with beforeSeq, only below it.
function shareView(t: Truth, cut: number, limit: number, beforeSeq?: number): Page<SRow, Pic> {
  const below = beforeSeq === undefined ? t.rows : t.rows.filter((r) => r.seq < beforeSeq);
  const { messages, hasMore } = newest(below, limit, cut);
  const from = hasMore ? (messages[0]?.seq ?? 0) : 0;
  const images = t.pics.filter((p) => p.seq >= from && (beforeSeq === undefined || p.seq < beforeSeq));
  return { messages, images, hasMore };
}

type NewRow = { step: number; pic: number; big: number };
type ShareAction =
  | { k: 'grow'; rows: NewRow[] }
  | { k: 'live'; cut: number; twice: boolean }
  | { k: 'ask' }
  | { k: 'land'; cut: number; fail: boolean; twice: boolean };

const BIG = 'x'.repeat(1_500_000);
const BIG_URL = 'https://x/' + 'p'.repeat(700_000);

function growShare(t: Truth, adds: NewRow[], big: boolean): void {
  for (const { step: s, pic, big: b } of adds) {
    const seq = (t.rows.at(-1)?.seq ?? 0) + s;
    t.rows.push(big && b ? { seq, text: b === 2 ? BIG + BIG : BIG } : { seq });
    // A picture on the row, or between it and the row before (a seq no
    // row has), each with its own url.
    if (pic) t.pics.push({ seq: pic === 2 && s > 1 ? seq - 1 : seq, url: `${big && pic === 2 ? BIG_URL : 'https://x/'}${t.urls++}.png` });
  }
}

const newRow: Gen<NewRow> = record({ step, pic: frequency([3, elementOf(0)], [1, int(1, 2)]), big: frequency([3, elementOf(0)], [2, int(1, 2)]) });
const shareAction: Gen<ShareAction> = frequency<ShareAction>(
  [4, map(array(newRow, { min: 1, max: 8 }), (rows) => ({ k: 'grow' as const, rows }))],
  [4, map(tuple(int(0, LIVE - 1), bool), ([cut, twice]) => ({ k: 'live' as const, cut, twice }))],
  [3, elementOf<ShareAction>({ k: 'ask' })],
  [3, map(tuple(int(0, MORE - 1), frequency([5, elementOf(false)], [1, elementOf(true)]), bool), ([cut, fail, twice]) => ({ k: 'land' as const, cut, fail, twice }))],
);
const shareCase = record({ start: array(newRow, { max: 30 }), firstPic: bool, actions: array(shareAction, { max: 60 }) });

const sSeqs = (h: History<SRow, Pic>) => rows(h).map((r) => r.seq);

function olderBytes(h: History<SRow, Pic>): number {
  return h.older.reduce((n, r) => n + rowBytes(r), 0) + h.olderImages.reduce((n, p) => n + rowBytes(p), 0);
}

// `capped`: rows and pictures big enough for the caps to let some go.
function checkShare(h: History<SRow, Pic>, t: Truth, capped: boolean): void {
  const seqs = sSeqs(h);
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i - 1]! < seqs[i]!, `rows strictly increase: ${seqs[i - 1]} then ${seqs[i]}`);
  if (seqs.length) assert.deepEqual(seqs, truthBetween(t.rows, seqs[0]!, seqs.at(-1)!), 'the rows shown are a run of the thread with no hole');
  const bySeq = new Map(t.rows.map((r) => [r.seq, r]));
  for (const r of rows(h)) assert.equal(r, bySeq.get(r.seq), 'each row shown is the thread row');
  if (h.live?.messages.length) assert.equal(seqs.at(-1), h.live.messages.at(-1)!.seq, 'the rows end with the live answer');
  const pics = pictures(h);
  const urls = pics.map((p) => p.url);
  assert.equal(new Set(urls).size, urls.length, 'each picture once');
  const truePics = new Map(t.pics.map((p) => [p.url, p]));
  for (const p of pics) assert.equal(truePics.get(p.url)?.seq, p.seq, 'each picture is the thread picture');
  if (seqs.length) {
    // With nothing more to load, the pictures before every row too (the cap
    // dropped one for good until 4 Dec: the test pinned below).
    const lo = hasMore(h) || h.stuck ? seqs[0]! : -Infinity;
    const want = t.pics.filter((p) => p.seq >= lo && p.seq <= seqs.at(-1)!).map((p) => p.url);
    const have = new Set(urls);
    for (const u of want) assert.ok(have.has(u), `the picture ${u.slice(-12)} among the rows shown is shown`);
    // A chunk that brings nothing ends loading (stuck): far below the caps
    // that's only an empty one at the start.
    if (!hasMore(h) && (!h.stuck || !capped)) assert.equal(seqs[0], t.rows[0]!.seq, 'nothing more to load means the thread start is shown');
  }
  assert.equal(nextBefore(h), hasMore(h) ? firstSeq(h) : undefined);
  // The caps: what slides off the live page fits them, plus what loading
  // earlier added, which stops at LOADED_MAX times them.
  const loaded = h.loaded ?? { rows: 0, pictures: 0, bytes: 0 };
  assert.ok(loaded.rows <= OLDER_MAX_ROWS * LOADED_MAX && loaded.pictures <= OLDER_MAX_PICTURES * LOADED_MAX && loaded.bytes <= OLDER_MAX_BYTES * LOADED_MAX);
  assert.ok(h.older.length <= OLDER_MAX_ROWS + loaded.rows);
  assert.ok(h.olderImages.length <= OLDER_MAX_PICTURES + loaded.pictures);
  assert.ok(olderBytes(h) <= OLDER_MAX_BYTES + loaded.bytes, `older holds ${olderBytes(h)} bytes, allowed ${OLDER_MAX_BYTES + loaded.bytes}`);
}

// One run of the shared page: the reader's page taking live answers as the
// thread grows, asking for older chunks (one at a time, as share.tsx's
// loadingChunk does) that land late, fail or come twice.
function runShare(start: NewRow[], firstPic: boolean, actions: ShareAction[], big: boolean): { h: History<SRow, Pic>; t: Truth } {
  const t: Truth = { rows: [], pics: [], urls: 0 };
  // A picture before every row.
  if (firstPic) t.pics.push({ seq: 0, url: `https://x/${t.urls++}.png` });
  growShare(t, start, big);
  let h = empty<SRow, Pic>();
  let asked: number | undefined;
  for (const a of actions) {
    if (a.k === 'grow') growShare(t, a.rows, big);
    else if (a.k === 'live') {
      const page = shareView(t, a.cut, LIVE);
      h = takeLive(h, page);
      if (a.twice) {
        const again = takeLive(h, page);
        assert.deepEqual(sSeqs(again), sSeqs(h), 'the same live answer twice changes no rows');
        assert.deepEqual(pictures(again), pictures(h), 'nor pictures');
        assert.equal(hasMore(again), hasMore(h));
        h = again;
      }
    } else if (a.k === 'ask') {
      if (asked === undefined) asked = nextBefore(h);
    } else if (asked !== undefined) {
      if (!a.fail) {
        const chunk = shareView(t, a.cut, MORE, asked);
        h = takeOlder(h, chunk, asked) ?? h;
        if (a.twice) h = takeOlder(h, chunk, asked) ?? h;
      }
      asked = undefined;
    }
    checkShare(h, t, big);
  }
  return { h, t };
}

test('a shared page shows a run of the thread with no hole, each picture once, and loading earlier reaches the start', async () => {
  await check('share', shareCase, ({ start, firstPic, actions }) => {
    const { h: last, t } = runShare(start, firstPic, actions, false);
    // The thread goes quiet: a live answer, then Load earlier until the start.
    let h = takeLive(last, shareView(t, 0, LIVE));
    for (let fuel = t.rows.length + 2, b = nextBefore(h); b !== undefined && fuel > 0; fuel--, b = nextBefore(h)) {
      const next = takeOlder(h, shareView(t, 0, MORE, b), b);
      assert.ok(next, 'a chunk asked for at once is taken');
      h = next;
      checkShare(h, t, false);
    }
    assert.equal(hasMore(h), false);
    assert.deepEqual(sSeqs(h), t.rows.map((r) => r.seq), 'every row, once, in order');
    assert.deepEqual(new Set(pictures(h).map((p) => p.url)), new Set(t.pics.map((p) => p.url)), 'and every picture');
  });
});

// Rows and pictures of megabytes, so the byte cap and the loaded ceiling are
// reached within a few dozen rows.
// Load earlier pressed over and over always stops (the phone presses it by
// itself when it comes into view): at the start, or where the caps say.
test('with rows and pictures big enough to reach the caps, a shared page still has no hole, keeps within them, and loading earlier ends', async () => {
  await check('share caps', shareCase, ({ start, firstPic, actions }) => {
    const { h: last, t } = runShare(start, firstPic, actions, true);
    let h = takeLive(last, shareView(t, 0, LIVE));
    let loads = 0;
    for (let b = nextBefore(h); b !== undefined; b = nextBefore(h)) {
      assert.ok(++loads <= t.rows.length + 1, 'Load earlier ends');
      h = takeOlder(h, shareView(t, 0, MORE, b), b)!;
      checkShare(h, t, true);
    }
    if (!h.stuck) assert.equal(sSeqs(h)[0], t.rows[0]?.seq, 'it ends at the start unless a cap stopped it');
  }, { runs: 150, maxSize: 60 });
});

// Was a bug (found by the capped property, PROP_SEED=98765 PROP_RUNS=5000; shrunk
// by hand): a picture before every row (seq 1 here, under rows from 2) is let
// go by capOlder's byte cap while every row stays, and as keepFrom is 0
// olderHasMore stays false: the page says it has reached the start, so the
// picture can't be loaded again. share-history.ts capOlder, the return's
// `olderHasMore: keepFrom > 0 ? true : h.olderHasMore`; a fix is
// `keepFrom > 0 || kept < pics.length`.
test('a picture before every row let go by the cap can be loaded again', () => {
  const small = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => ({ seq: a + i }));
  // Two rows a little over the byte cap between them.
  const big = (seq: number) => ({ seq, text: 'x'.repeat(OLDER_MAX_BYTES / 2 + 100_000) });
  const pic = { seq: 1, url: `https://x/${'p'.repeat(700_000)}.png` };
  let h = takeLive(empty<SRow, Pic>(), { messages: [big(10), big(11), { seq: 12 }], images: [], hasMore: true });
  h = takeOlder(h, { messages: small(2, 9), images: [pic], hasMore: false }, 10)!;
  assert.deepEqual(pictures(h), [pic]);
  h = takeLive(h, { messages: [{ seq: 12 }], images: [], hasMore: true });
  assert.deepEqual(sSeqs(h), small(2, 12).map((r) => r.seq), 'every row stays');
  assert.ok(pictures(h).includes(pic) || hasMore(h), 'the picture is kept, or can be loaded again');
});

// Was a bug (found while reading the share property's first failure): an empty
// chunk at the very start (the live page's top had moved down a row, so it
// said there was more) sets `stuck`, and stuck outlives what it was for.
// Rows the cap lets go later, as the thread goes on, can never be loaded
// again: hasMore is false while olderHasMore says there's more.
// share-history.ts takeOlder's last line; a fix is to set stuck only when the
// chunk brought rows (`messages.length && ...`), leaving an empty one to say
// olderHasMore: false, which capOlder turns back to true when it lets go.
test('rows the cap lets go after loading reached the start can be loaded again', () => {
  const page = (a: number, b: number, more: boolean) => ({ messages: Array.from({ length: b - a + 1 }, (_, i) => ({ seq: a + i })), images: [], hasMore: more });
  let h = takeLive(empty<SRow, Pic>(), page(1, 2, false));
  h = takeLive(h, page(2, 2, true));
  h = takeOlder(h, page(1, 0, false), 1)!;
  assert.deepEqual(sSeqs(h), [1, 2]);
  for (let i = 0; i < 300; i++) h = takeLive(h, page(2 + i * 10, 401 + i * 10, true));
  assert.ok(sSeqs(h)[0]! > 1, 'the cap let the oldest go');
  assert.equal(hasMore(h), true, 'and they can be loaded again');
});

// Was a bug (cross-lab review of the fix above, 4 Dec): clearing `stuck`
// whenever the cap let something go meant that once the caps were full every
// live answer let a row go, offered Load earlier again, and the chunk it
// asked for was let go at once: a load that brought nothing on every update.
test('once a chunk brings nothing that stays, live answers that let rows go never offer it again', () => {
  const big = (seq: number) => ({ seq, text: 'x'.repeat(OLDER_MAX_BYTES / 4) });
  const page = (a: number) => ({ messages: [big(a), big(a + 1)], images: [], hasMore: true });
  let h = takeLive(empty<SRow, Pic>(), page(1));
  for (let a = 2; a <= 10; a++) h = takeLive(h, page(a));
  const before = nextBefore(h);
  assert.ok(before !== undefined && before > 2, 'the cap let the oldest go, and they can be asked for');
  h = takeOlder(h, { messages: [big(before - 2), big(before - 1)], images: [], hasMore: true }, before)!;
  assert.equal(firstSeq(h), before, 'nothing it brought stayed');
  assert.equal(hasMore(h), false);
  for (let a = 11; a <= 20; a++) {
    h = takeLive(h, page(a));
    assert.equal(hasMore(h), false, `live answer ${a} offered the same doomed load`);
  }
});

// Were bugs (third cross-lab round, 4 Dec): a chunk of pictures only, or
// nothing, that says there's more asked before the same row for ever; and
// rows moving back onto the live page made room that stuck never saw.
test('a chunk that leaves the first row where it was, saying there is more, is asked for once', () => {
  const pic = { seq: 10, url: 'https://x/10.png' };
  for (const images of [[pic], []]) {
    let h = takeLive(empty<SRow, Pic>(), { messages: [{ seq: 20 }, { seq: 21 }], images: [], hasMore: true });
    h = takeOlder(h, { messages: [], images, hasMore: true }, 20)!;
    assert.equal(nextBefore(h), undefined, `asked before 20 again with ${images.length} pictures`);
  }
  // Rows back on the live page: room again.
  let h = takeLive(empty<SRow, Pic>(), { messages: [{ seq: 20 }, { seq: 21 }], images: [], hasMore: true });
  h = takeLive(h, { messages: [{ seq: 21 }, { seq: 22 }], images: [], hasMore: true });
  h = takeOlder(h, { messages: [], images: [], hasMore: true }, 20)!;
  assert.equal(nextBefore(h), undefined);
  h = takeLive(h, { messages: [{ seq: 20 }, { seq: 21 }, { seq: 22 }], images: [], hasMore: true });
  assert.equal(nextBefore(h), 20);
});

// Was a bug (fourth round, 4 Dec): the last chunk, one picture, let go by a
// full picture allowance, said there was more again, and was asked for on
// every click.
test('a last chunk the caps let go is asked for once', () => {
  // Rows over half the byte cap, so the first lets go of the row before it.
  const big = (seq: number) => ({ seq, text: 'x'.repeat(OLDER_MAX_BYTES / 2 + 100_000) });
  let h = takeLive(empty<SRow, Pic>(), { messages: [big(99), { seq: 200 }], images: [], hasMore: true });
  h = takeLive(h, { messages: [big(100), { seq: 200 }], images: [], hasMore: true });
  h = takeLive(h, { messages: [big(101), { seq: 200 }], images: [], hasMore: true });
  h = takeLive(h, { messages: [{ seq: 200 }], images: [], hasMore: true });
  assert.equal(firstSeq(h), 101, 'the cap let rows 99 and 100 go');
  // A picture at 99 was seen before, so it earns no room, and too big to
  // fit beside row 101 it goes again.
  const pic = { seq: 99, url: `https://x/${'p'.repeat(OLDER_MAX_BYTES / 2)}.png` };
  for (let i = 0; i < 3 && nextBefore(h) !== undefined; i++) h = takeOlder(h, { messages: [], images: [pic], hasMore: false }, nextBefore(h)!)!;
  assert.equal(nextBefore(h), undefined, 'asked for the same last chunk again');
});

// ---- turns.ts: folding never loses or repeats a row ----

const at = (s: number) => new Date(Date.UTC(2026, 10, 3, 9, 0, s)).toISOString();

type Shape = {
  role: TurnMessage['role'];
  origin: number;
  text: number;
  summary: boolean;
  plan: boolean;
  turn: number;
  answers: boolean;
  wait: number;
};
const TEXTS: Record<TurnMessage['role'], string[]> = {
  user: ['go', 'Claude reviewed the change you just made (thread abc)', 'Codex reviewed the change you just made (review round 2) (thread x)', 'A review panel checked the change you just made', 'Resumed after a restart'],
  assistant: ['Done.', '- tests pass', 'Looking into it, a longer note than the bullets', '# Plan\n\n1. A step'],
  tool: ['Bash npm test', 'threadbear: end_turn', 'Find tools: x', 'Read a.ts'],
  note: ['Hibernating until "Review: abc"', 'Moved to another login'],
};
const shape: Gen<Shape> = record({
  role: frequency<TurnMessage['role']>([3, elementOf('user')], [4, elementOf('assistant')], [4, elementOf('tool')], [1, elementOf('note')]),
  origin: int(0, 2),
  text: int(0, 4),
  summary: frequency([3, elementOf(false)], [1, elementOf(true)]),
  plan: frequency([5, elementOf(false)], [1, elementOf(true)]),
  turn: int(0, 3),
  answers: frequency([5, elementOf(false)], [1, elementOf(true)]),
  wait: frequency([4, int(0, 30)], [1, int(60, 4000)]),
});

function messages(shapes: Shape[]): TurnMessage[] {
  let s = 0;
  return shapes.map((x, i) => {
    s += x.wait;
    const texts = TEXTS[x.role];
    const m: TurnMessage = { seq: i + 1, role: x.role, text: texts[x.text % texts.length]!, at: at(s) };
    if (x.origin === 1) m.origin = 'runner';
    if (x.origin === 2) m.origin = 'phone';
    if (x.role === 'assistant' && x.summary) m.summary = true;
    if (x.role === 'assistant' && x.plan) m.plan = true;
    if (x.turn) m.turn = `t${x.turn}`;
    if (x.role === 'user' && x.answers) m.answers = [{ action: 'a', answer: 'yes' }];
    if (x.role === 'user' && x.origin === 1 && x.text === 4) m.wakeReason = 'Codex answered';
    if (x.turn && x.wait > 60 && x.role !== 'user') m.wokeBy = [{ kind: 'agent', description: 'Mine the repo' }];
    return m;
  });
}

function flat(items: Item[]): TurnMessage[] {
  return items.flatMap((i): TurnMessage[] => {
    if (i.kind === 'message' || i.kind === 'note') return [i.m];
    if (i.kind === 'tools') return i.items;
    if (i.kind === 'worked') return flat(i.items);
    return [];
  });
}

const turnsCase = record({ shapes: array(shape, { max: 40 }), busy: bool, keepTurn: elementOf<string | undefined>(undefined, 't1', 't2') });

test('folding a transcript shows every row exactly once', async () => {
  await check('fold', turnsCase, ({ shapes, busy, keepTurn }) => {
    const ms = messages(shapes);
    const shown = flat(fold(ms, busy, keepTurn));
    assert.deepEqual(shown.map((m) => m.seq).sort((a, b) => a - b), ms.map((m) => m.seq));
    // The very rows, not copies.
    for (const m of shown) assert.equal(m, ms[m.seq - 1]);
  });
});

test('splitting into turns keeps every row in order, each turn opening at its starter', async () => {
  await check('splitTurns', turnsCase, ({ shapes }) => {
    const ms = messages(shapes);
    const turns = splitTurns(ms);
    assert.deepEqual(turns.flatMap((t) => t.messages), ms);
    turns.forEach((t, i) => {
      assert.ok(t.messages.length > 0);
      if (t.starter) assert.equal(t.starter, t.messages[0]);
      if (i > 0) assert.ok(t.starter && startsTurn(t.starter), 'only the first turn may open without a starter');
      assert.ok(t.messages.slice(1).every((m) => !startsTurn(m)), 'a turn holds no other starter');
    });
  });
});
