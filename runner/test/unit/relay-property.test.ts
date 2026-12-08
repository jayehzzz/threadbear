// Property tests for another runner's thread on this Mac (src/relay.ts): its
// rows read by tails, pages and gap reads, trimmed, turned into events eight
// relay seqs a row, with cards placed between them.
//
// Bug family "relay rows and cards: seq collisions, holes after paging or
// trimming":
//   dfadca3c0  Relay: a card's seq that isn't one, or is a row's, places it
//              after the newest row
//   2c9188196  Review fixes: ... relay cards don't share a seq ...
//   4fd53ff51  Thread pane: an older page asked for before a reread or trim
//              is let go (the desktop's side of a trim; here, trimHeld's)
//   2d21f5436  A thread's phone commands go in order; another thread's don't
//              wait
//   db98ac572  ... notes keep their order
// The last two are ordering fixes elsewhere (sync.ts, runner.ts); here the
// order is the rows': events come out sorted by seq, whatever order the rows
// were read in.
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CARDS, MAX_HELD, MAX_RELAY_SEQ, SCALE, isRelaySeq, mergeTail, relayEvents, trimCards, trimHeld, type Card, type HeldBody, type RelayRow, type RelayThreadRow } from '../../src/relay.ts';
import { array, bool, chain, check, constant, elementOf, frequency, int, map, record, tuple, type Gen } from '../helpers/prop.ts';

const T = 'thread-on-mac-mini';
const at = (s: number) => new Date(Date.parse('2026-11-05T10:00:00Z') + s * 1000).toISOString();
const CARD_TYPES = new Set(['approval.requested', 'question.requested', 'secret.requested', 'approval.resolved']);

// A small seeded stream, for building big inputs inside a property from one
// generated seed (thousands of rows don't need to shrink one by one).
function stream(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function shuffled<T>(items: T[], seed: number): T[] {
  const next = stream(seed);
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---------------------------------------------------------------- isRelaySeq

const seqLike: Gen<unknown> = frequency<unknown>(
  [4, int(-5, 50)],
  [2, map(int(-3, 3), (d) => MAX_RELAY_SEQ + d)],
  [1, map(int(-3, 3), (d) => Number.MAX_SAFE_INTEGER + d)],
  [2, elementOf<unknown>(NaN, Infinity, -Infinity, -0, 0.5, 1.5, 2 ** 53, -(2 ** 49), 1e300, Number.EPSILON)],
  [1, elementOf<unknown>('5', null, undefined, true, 5n, [5], { seq: 5 })],
);

test('isRelaySeq takes exactly the whole numbers from 0 to MAX_RELAY_SEQ, and every one it takes keeps its eight relay seqs exact and in order', async () => {
  await check('isRelaySeq', tuple(seqLike, seqLike), ([a, b]) => {
    for (const n of [a, b]) {
      const want = typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_RELAY_SEQ;
      assert.equal(isRelaySeq(n), want, String(n));
      if (want) {
        const base = (n as number) * SCALE;
        assert.ok(Number.isSafeInteger(base + SCALE - 1), 'the last of its relay seqs is exact');
        assert.equal(base + SCALE - 1 - base, SCALE - 1);
      }
    }
    if (isRelaySeq(a) && isRelaySeq(b) && a < b) assert.ok(a * SCALE + SCALE - 1 < b * SCALE, 'blocks never overlap');
  }, { runs: 300 });
});

// ---------------------------------------------------------------- mergeTail

// The other runner's rows as the backend has them: seqs going up with gaps
// (events that weren't mirrored), rewritten now and then (a plan's
// decision), read as a tail, as older pages, and trimmed.
type Op =
  | { kind: 'grow'; n: number; step: number }
  | { kind: 'rewrite'; pick: number }
  | { kind: 'tail'; size: number }
  | { kind: 'older'; size: number }
  | { kind: 'trim'; keep: number };

const op: Gen<Op> = frequency<Op>(
  [4, map(tuple(int(0, 25), int(1, 3)), ([n, step]) => ({ kind: 'grow', n, step }))],
  [1, map(int(0, 1000), (pick) => ({ kind: 'rewrite', pick }))],
  [5, map(int(1, 15), (size) => ({ kind: 'tail', size }))],
  [1, map(int(1, 10), (size) => ({ kind: 'older', size }))],
  [1, map(int(1, 20), (keep) => ({ kind: 'trim', keep }))],
);

const row = (seq: number, v: number): RelayRow => ({ seq, role: 'assistant', text: `row ${seq} v${v}`, at: at(seq) });

test('mergeTail: a tail that leaves no gap leaves no hole, a hole is always reported, and a gap read closes it', async () => {
  let holes = 0;
  await check('tails', array(op, { max: 40 }), (ops) => {
    const truth: RelayRow[] = [];
    const version = new Map<number, number>();
    const held = new Map<number, RelayRow>();
    let next = 0;
    const holdsTruth = (what: string) => {
      if (!held.size) return;
      const seqs = [...held.keys()];
      const lo = Math.min(...seqs);
      const hi = Math.max(...seqs);
      const want = truth.filter((r) => r.seq >= lo && r.seq <= hi).map((r) => r.seq);
      assert.deepEqual(seqs.sort((x, y) => x - y), want, `${what}: held rows are every row from the oldest held to the newest`);
    };
    for (const o of ops) {
      if (o.kind === 'grow') {
        for (let i = 0; i < o.n; i++) {
          truth.push(row(next, 0));
          version.set(next, 0);
          next += o.step;
        }
      } else if (o.kind === 'rewrite' && truth.length) {
        const i = o.pick % truth.length;
        const v = version.get(truth[i]!.seq)! + 1;
        version.set(truth[i]!.seq, v);
        truth[i] = row(truth[i]!.seq, v);
      } else if (o.kind === 'tail') {
        const messages = truth.slice(-o.size);
        const hasMore = truth.length > o.size;
        const newest = held.size ? Math.max(...held.keys()) : undefined;
        const first = messages[0]?.seq;
        const missing = newest !== undefined && first !== undefined ? truth.filter((r) => r.seq > newest && r.seq < first && !held.has(r.seq)) : [];
        const { gapAfter } = mergeTail(held, { messages, hasMore });
        for (const m of messages) assert.equal(held.get(m.seq), m, 'a tail row replaces what was held');
        if (missing.length) holes++;
        if (missing.length) assert.equal(gapAfter, newest, `rows ${missing.map((r) => r.seq).join(', ')} were skipped and no gap was reported`);
        if (gapAfter !== undefined) {
          // Its own definition: the tail starts past what's held, and isn't the whole thread.
          assert.ok(hasMore && first !== undefined && newest !== undefined && first > newest);
          assert.equal(gapAfter, newest);
          // The gap read (Relay.fill): every row after gapAfter up to the tail.
          for (const r of truth) if (r.seq > gapAfter && r.seq < first!) held.set(r.seq, r);
        }
        holdsTruth(gapAfter === undefined ? 'no gap reported' : 'after the gap read');
      } else if (o.kind === 'older' && held.size) {
        // Scrolling back (Relay.page): the page before the oldest held.
        const oldest = Math.min(...held.keys());
        for (const r of truth.filter((x) => x.seq < oldest).slice(-o.size)) held.set(r.seq, r);
        holdsTruth('after an older page');
      } else if (o.kind === 'trim' && held.size > o.keep) {
        // trimHeld drops the oldest.
        const seqs = [...held.keys()].sort((x, y) => x - y);
        for (const s of seqs.slice(0, seqs.length - o.keep)) held.delete(s);
        holdsTruth('after a trim');
      }
    }
  }, { runs: 300 });
  assert.ok(holes > 30, `the runs reach holes (${holes})`);
});

// ---------------------------------------------------------------- trimHeld

// What's held from a seed: n rows with gaps, inserted in a random order, a
// few cards before and among them (the shape Relay.noteRow gives: 8p+1, or
// 8m+3 and 8m+5), and seqs given to the app.
type Held = {
  rows: Map<number, RelayRow>;
  olderMore: boolean;
  given: Set<number>;
  bodies: Map<number, unknown>;
  cards: Map<string, Card>;
  pictures: Map<number, unknown>;
  pictureAsked: Map<number, number>;
  pictureWait: Map<number, number>;
  pictureFresh: Map<number, number>;
};

const pending = (id: string): Card['pending'] => ({ approvalId: id, kind: 'approval', name: 'Bash', title: 'Run it', options: ['allow', 'deny'] });

function buildHeld(n: number, seed: number, nCards: number): Held {
  const rnd = stream(seed);
  const seqs: number[] = [];
  let s = rnd(5);
  for (let i = 0; i < n; i++) {
    seqs.push(s);
    s += 1 + (rnd(4) === 0 ? rnd(5) : 0);
  }
  const rows = new Map<number, RelayRow>();
  for (const q of shuffled(seqs, seed ^ 0x1234)) rows.set(q, row(q, 0));
  const pick = () => seqs[rnd(seqs.length)]!;
  const cards = new Map<string, Card>();
  const slots = new Set<number>();
  for (let i = 0; i < nCards && seqs.length; i++) {
    const slot = pick() * SCALE + [1, 3, 5][rnd(3)]!;
    if (slots.has(slot)) continue;
    slots.add(slot);
    cards.set(`c${i}`, { pending: pending(`c${i}`), slot, ...(rnd(2) ? { resolved: { decision: 'allow' } } : {}) });
  }
  const given = new Set<number>();
  for (const q of seqs) if (rnd(3) === 0) given.add(q * SCALE + rnd(SCALE));
  for (const c of cards.values()) {
    if (rnd(2)) given.add(c.slot);
    if (rnd(2)) given.add(c.slot + 1);
  }
  const keyed = <V>(v: () => V) => new Map(seqs.filter(() => rnd(8) === 0).map((q) => [q, v()] as [number, V]));
  return { rows, olderMore: false, given, bodies: keyed(() => ({ state: 'expired' })), cards, pictures: keyed(() => []), pictureAsked: keyed(() => 1), pictureWait: keyed(() => 2), pictureFresh: keyed(() => 3) };
}

const snapshot = (h: Held) => ({
  rows: [...h.rows.keys()].sort((a, b) => a - b),
  olderMore: h.olderMore,
  given: [...h.given].sort((a, b) => a - b),
  cards: [...h.cards.keys()].sort(),
  maps: [h.bodies, h.pictures, h.pictureAsked, h.pictureWait, h.pictureFresh].map((m) => [...m.keys()].sort((a, b) => a - b)),
});

const heldCase = record({
  n: frequency([1, int(0, MAX_HELD)], [3, int(MAX_HELD + 900, MAX_HELD + 1200)], [1, int(2 * MAX_HELD - 10, 2 * MAX_HELD + 50)]),
  seed: int(0, 2 ** 30),
  nCards: int(0, 40),
});

test('trimHeld keeps the newest MAX_HELD rows once past its slack, every unanswered card and the seqs given for held cards, and a floor just below what it keeps', async () => {
  await check('trimHeld', heldCase, ({ n, seed, nCards }) => {
    const h = buildHeld(n, seed, nCards);
    const was = snapshot(h);
    const cardsWas = new Map(h.cards);
    const rowsWas = new Map(h.rows);
    trimHeld(h);
    if (n <= MAX_HELD) return assert.deepEqual(snapshot(h), was, 'under MAX_HELD nothing changes');
    if (h.rows.size === n) {
      assert.ok(n < 2 * MAX_HELD, 'past twice MAX_HELD (what paging may hold) it always trims');
      return assert.deepEqual(snapshot(h), was, 'not trimmed: nothing changes');
    }
    const kept = was.rows.slice(-MAX_HELD);
    assert.deepEqual(snapshot(h).rows, kept, 'the newest MAX_HELD rows');
    for (const q of kept) assert.equal(h.rows.get(q), rowsWas.get(q));
    assert.equal(h.olderMore, true);
    const from = kept[0]! * SCALE;
    for (const [i, m] of [h.bodies, h.pictures, h.pictureAsked, h.pictureWait, h.pictureFresh].entries()) {
      assert.deepEqual([...m.keys()].sort((a, b) => a - b), was.maps[i]!.filter((q) => h.rows.has(q)), 'what was kept for a row goes with it');
    }
    for (const [id, c] of cardsWas) {
      const stays = !c.resolved || c.slot >= from;
      assert.equal(h.cards.get(id), stays ? c : undefined, `card at ${c.slot} (${c.resolved ? 'answered' : 'open'})`);
    }
    const cardSeqs = new Set([...h.cards.values()].flatMap((c) => [c.slot, c.slot + 1]));
    const wantGiven = new Set(was.given.filter((q) => q >= from || cardSeqs.has(q)));
    wantGiven.add(from - 1);
    assert.deepEqual(snapshot(h).given, [...wantGiven].sort((a, b) => a - b));
    // emit's floor: below every event of a kept row.
    assert.ok(Math.min(...h.given) <= from - 1);
    // Each run builds thousands of rows (about 0.2 s): few by default.
  }, { runs: 12 });
});

// ---------------------------------------------------------------- trimCards

const cardsCase = chain(int(0, MAX_CARDS + 60), (n) =>
  record({
    resolved: array(bool, { min: n, max: n }),
    order: int(0, 2 ** 30),
    extraGiven: array(int(0, 400 * SCALE), { max: 20 }),
    givenMask: int(0, 2 ** 30),
  }),
);

test('trimCards holds at most MAX_CARDS, dropping only the oldest answered ones and their seqs, and keeps the oldest seq given', async () => {
  await check('trimCards', cardsCase, ({ resolved, order, extraGiven, givenMask }) => {
    const rnd = stream(givenMask);
    // Distinct slots in Relay.noteRow's shape, inserted in a random order.
    const all = resolved.map((r, i) => ({ id: `c${i}`, card: { pending: pending(`c${i}`), slot: (i >> 1) * SCALE + (i % 2 ? 5 : 3), ...(r ? { resolved: { decision: 'allow' } } : {}) } as Card }));
    const cards = new Map(shuffled(all, order).map((x) => [x.id, x.card]));
    const given = new Set(extraGiven);
    for (const { card } of all) {
      if (rnd(2)) given.add(card.slot);
      if (rnd(2)) given.add(card.slot + 1);
    }
    const givenWas = [...given];
    const floor = given.size ? Math.min(...given) : undefined;
    trimCards(cards, given);
    if (all.length <= MAX_CARDS) {
      assert.equal(cards.size, all.length);
      return assert.deepEqual([...given].sort((a, b) => a - b), givenWas.sort((a, b) => a - b));
    }
    const answered = all.filter((x) => x.card.resolved).sort((a, b) => a.card.slot - b.card.slot);
    const gone = new Set(answered.slice(0, all.length - MAX_CARDS).map((x) => x.id));
    assert.equal(cards.size, all.length - gone.size);
    assert.ok(cards.size <= MAX_CARDS || all.every((x) => !x.card.resolved || gone.has(x.id)), 'only answered cards can go');
    for (const { id, card } of all) assert.equal(cards.get(id), gone.has(id) ? undefined : card, id);
    const goneSeqs = new Set(all.filter((x) => gone.has(x.id)).flatMap((x) => [x.card.slot, x.card.slot + 1]));
    const want = new Set(givenWas.filter((q) => !goneSeqs.has(q)));
    if (floor !== undefined) want.add(floor);
    assert.deepEqual([...given].sort((a, b) => a - b), [...want].sort((a, b) => a - b));
    if (floor !== undefined) assert.equal(Math.min(...given), floor, "emit's floor stays");
  }, { runs: 200 });
});

// ---------------------------------------------------------------- relayEvents

// One row's shape, before its seq: turns come in runs, with the runner's
// notes among them (in a turn, or between turns with none, as sync.ts
// toMessageDoc writes them), rows of no turn, and a role from a newer backend
// now and then.
type Shape = { role: 'user' | 'assistant' | 'tool' | 'note' | 'plan' | 'newer'; newTurn: boolean; noTurn: boolean; gap: number; body: number; diffs: number; decided: number };
const shape: Gen<Shape> = record<Shape>({
  role: frequency<Shape['role']>([3, constant('user')], [3, constant('assistant')], [4, constant('tool')], [1, constant('note')], [1, constant('plan')], [1, constant('newer')]),
  newTurn: frequency([1, constant(true)], [3, constant(false)]),
  noTurn: frequency([1, constant(true)], [6, constant(false)]),
  gap: int(1, 3),
  // 0 none, 1 text, 2 withheld, 3 expired, 4 null
  body: int(0, 4),
  diffs: int(0, 3),
  // 0 none, 1 go, 2 revise
  decided: int(0, 2),
});

type Built = { rows: RelayRow[]; bodies: Map<number, HeldBody> };
function buildRows(shapes: Shape[], start: number): Built {
  const rows: RelayRow[] = [];
  const bodies = new Map<number, HeldBody>();
  let seq = start;
  let turn = 0;
  for (const [i, s] of shapes.entries()) {
    if (s.newTurn) turn++;
    const base = { seq, text: `row ${i}`, at: at(i), ...(s.noTurn ? {} : { turn: `turn-${turn}` }) };
    const r: RelayRow =
      s.role === 'plan'
        ? { ...base, role: 'assistant', plan: true, ...(s.decided ? { planDecision: s.decided === 1 ? 'go' : 'revise' } : {}) }
        : s.role === 'newer'
          ? ({ ...base, role: 'system' } as unknown as RelayRow)
          : s.role === 'tool'
            ? { ...base, role: 'tool', toolKind: 'command' }
            : { ...base, role: s.role };
    rows.push(r);
    if (s.role === 'tool' && s.body) {
      const diffs = JSON.stringify(Array.from({ length: s.diffs }, (_, n) => ({ path: `f${n}.ts`, hunks: [] })));
      bodies.set(seq, s.body === 1 ? { state: 'text', text: 'out', diffs } : s.body === 2 ? { state: 'withheld' } : s.body === 3 ? { state: 'expired' } : null);
    }
    seq += s.gap;
  }
  return { rows, bodies };
}

const threadRow: Gen<RelayThreadRow | null> = frequency<RelayThreadRow | null>(
  [1, constant(null)],
  [2, constant({ runnerId: 'mac-mini', status: 'running' })],
  [3, map(elementOf('idle', 'error', 'stopped'), (status) => ({ runnerId: 'mac-mini', status, needs: 'you' as const, asks: [{ action: 'Pick', ticked: true }] }))],
);

const eventsCase = record({
  shapes: array(shape, { max: 30 }),
  start: int(0, 3),
  row: threadRow,
  olderMore: bool,
  settled: bool,
  order: int(0, 2 ** 30),
  // Rows a runner key wrote with a seq that isn't one.
  bad: array(elementOf(NaN, Infinity, -1, 1.5, MAX_RELAY_SEQ + 1), { max: 3 }),
});

test('relayEvents: a row gives events only in its own eight relay seqs, a row whose seq is not one gives none, and every seq is a whole number', async () => {
  await check('row blocks', eventsCase, ({ shapes, start, row, olderMore, settled, bad }) => {
    const { rows, bodies } = buildRows(shapes, start);
    const junk = bad.map((seq, i) => ({ seq, role: 'user', text: `junk ${i}`, turn: 'junk', at: at(0) }) as RelayRow);
    const ev = relayEvents(T, [...rows, ...junk], row, [], olderMore, 'mac-mini', settled, bodies);
    for (const e of ev) {
      assert.ok(Number.isSafeInteger(e.seq), String(e.seq));
      assert.ok(!CARD_TYPES.has(e.type));
      assert.notEqual(e.turnId, 'junk', 'nothing from a row whose seq is not one');
      const owner = rows.find((r) => Math.floor(e.seq / SCALE) === r.seq);
      assert.ok(owner, `event ${e.type} at ${e.seq} has no row of its own`);
      assert.equal(e.ts, owner.at, 'its row made it');
    }
    for (let i = 1; i < ev.length; i++) assert.ok(ev[i]!.seq > ev[i - 1]!.seq, `seq ${ev[i]!.seq} after ${ev[i - 1]!.seq}`);
  }, { runs: 300 });
});

test('relayEvents: rows read in any order (a page, a tail, a gap read) give the same events', async () => {
  await check('order', eventsCase, ({ shapes, start, row, olderMore, settled, order, bad }) => {
    const { rows, bodies } = buildRows(shapes, start);
    const junk = bad.map((seq, i) => ({ seq, role: 'user', text: `junk ${i}`, at: at(0) }) as RelayRow);
    const a = relayEvents(T, [...rows, ...junk], row, [], olderMore, 'mac-mini', settled, bodies);
    const b = relayEvents(T, shuffled([...rows, ...junk], order), row, [], olderMore, 'mac-mini', settled, bodies);
    assert.deepEqual(b, a);
  }, { runs: 300 });
});

test('relayEvents: while its turn runs, rows arriving in order only add events, so what went out live is on every later page', async () => {
  await check('live then page', eventsCase, ({ shapes, start, olderMore }) => {
    const { rows, bodies } = buildRows(shapes, start);
    const running: RelayThreadRow = { runnerId: 'mac-mini', status: 'running' };
    let before = new Map<number, string>();
    for (let n = 1; n <= rows.length; n++) {
      const ev = relayEvents(T, rows.slice(0, n), running, [], olderMore, 'mac-mini', true, bodies);
      const now = new Map(ev.map((e) => [e.seq, e.type]));
      for (const [seq, type] of before) assert.equal(now.get(seq), type, `${type} at ${seq} went out live, then left the page once row ${n} came`);
      before = now;
    }
  }, { runs: 200 });
});

// A row with no turn inside a turn's rows splits it in two (a second
// turn.started and an early turn.completed). Not checked: the runner gives
// every row of a turn its turn, notes too (sync.ts toMessageDoc; a login
// note mid-turn carries it, runner/pools.ts), so a turn-less row comes only
// between turns.
const splitsATurn = (rows: RelayRow[]) => rows.some((r, i) => !r.turn && rows.slice(0, i).some((p) => p.turn) && rows.slice(i + 1).some((n) => n.turn === rows.slice(0, i).findLast((p) => p.turn)?.turn));

test('relayEvents: each turn starts at most once and ends at most once', async () => {
  await check('one start, one end', eventsCase, ({ shapes, start, row, olderMore, settled }) => {
    const { rows, bodies } = buildRows(shapes, start);
    if (splitsATurn(rows)) return;
    const ev = relayEvents(T, rows, row, [], olderMore, 'mac-mini', settled, bodies);
    for (const type of ['turn.started', 'turn.completed']) {
      const ids = ev.filter((e) => e.type === type).map((e) => e.turnId);
      assert.equal(new Set(ids).size, ids.length, `${type} twice for one turn: ${ids.join(', ')}`);
    }
  }, { runs: 300 });
});

// Cards, placed as Relay.noteRow places them (relay.ts, noteRow): at 8p+1
// when the row says p and p is a seq no held row or card has; otherwise at
// 8m+3, then 8m+5, after the newest row m held. A copy, as noteRow is
// private; keep it in step.
function place(held: Map<number, RelayRow>, cards: Map<string, Card>, open: Card['pending']): void {
  if (cards.has(open.approvalId)) return;
  const newest = held.size ? Math.max(...held.keys()) : 0;
  const used = new Set([...cards.values()].map((c) => c.slot));
  const own = isRelaySeq(open.seq) && open.seq >= 1 && !held.has(open.seq) && !used.has(open.seq * SCALE + 1) ? open.seq : undefined;
  const slot = own !== undefined ? own * SCALE + 1 : [3, 5].map((k) => newest * SCALE + k).find((s) => !used.has(s));
  if (slot !== undefined) cards.set(open.approvalId, { pending: open, slot });
}

// What a card's row says its seq is: honest (a seq no row has), none (an
// older runner), one that isn't a seq, a held row's, or another card's.
type CardSeq = { kind: 'free' | 'none' | 'bad' | 'held' | 'card'; pick: number };
type Arrival = { rows: number; card?: CardSeq; answer: boolean };
const arrival: Gen<Arrival> = record<Arrival>({
  rows: int(0, 4),
  card: frequency<CardSeq | undefined>([2, constant(undefined)], [3, record<CardSeq>({ kind: elementOf('free', 'none', 'bad', 'held', 'card'), pick: int(0, 1000) })]),
  answer: bool,
});

const cardsEventsCase = record({
  shapes: array(shape, { min: 1, max: 25 }),
  start: int(0, 3),
  arrivals: array(arrival, { max: 12 }),
  row: threadRow,
});

function cardSeqsUnique({ shapes, start, arrivals, row }: { shapes: Shape[]; start: number; arrivals: Arrival[]; row: RelayThreadRow | null }, withBodies: boolean) {
    const { rows, bodies: all } = buildRows(shapes, start);
    const bodies = withBodies ? all : undefined;
    const rowSeqs = new Set(rows.map((r) => r.seq));
    const held = new Map<number, RelayRow>();
    const cards = new Map<string, Card>();
    let next = 0;
    for (const [i, a] of arrivals.entries()) {
      for (let k = 0; k < a.rows && next < rows.length; k++, next++) held.set(rows[next]!.seq, rows[next]!);
      if (a.answer) for (const c of cards.values()) c.resolved ??= { decision: 'allow' };
      if (!a.card) continue;
      const { kind, pick } = a.card;
      const free = Array.from({ length: (rows.at(-1)!.seq + 4) }, (_, s) => s + 1).filter((s) => !rowSeqs.has(s));
      const heldSeqs = [...held.keys()];
      const cardPs = [...cards.values()].filter((c) => c.slot % SCALE === 1).map((c) => (c.slot - 1) / SCALE);
      const seq =
        kind === 'free' ? free[pick % free.length]
        : kind === 'bad' ? [NaN, Infinity, -1, 0, 2.5, MAX_RELAY_SEQ + 1][pick % 6]
        : kind === 'held' ? heldSeqs[pick % Math.max(1, heldSeqs.length)]
        : kind === 'card' ? cardPs[pick % Math.max(1, cardPs.length)]
        : undefined;
      place(held, cards, { ...pending(`card-${i}`), ...(seq !== undefined ? { seq } : {}) });
    }
    for (; next < rows.length; next++) held.set(rows[next]!.seq, rows[next]!);
    const ev = relayEvents(T, [...held.values()], row, [...cards.values()], false, 'mac-mini', true, bodies);
    const seen = new Map<number, string>();
    for (const e of ev) {
      assert.ok(!seen.has(e.seq), `${e.type} and ${seen.get(e.seq)} both at ${e.seq} (row ${Math.floor(e.seq / SCALE)})`);
      seen.set(e.seq, e.type);
    }
}

test('relayEvents: with cards placed as noteRow places them, however their row names their seq, no two events share a seq (tools not opened)', async () => {
  // Tools opened (with a held body) are in the test below.
  await check('card seqs', cardsEventsCase, (c) => cardSeqsUnique(c, false), { runs: 300 });
});

// Was a bug: a second card placed after the same newest row (an older
// runner's card with no usable seq) goes at 8m+5, its answer at 8m+6, where a
// tool's opened body put its tool.call and tool.result: two events on one seq,
// and emit sends a seq once. Shrunk: rows 0 (tool, body text) and 1 (tool),
// two cards with no seq seen before any row was held (slots 3 and 5).
test('relayEvents: with cards placed as noteRow places them, no two events share a seq, tools opened too', async () => {
  await check('card seqs with bodies', cardsEventsCase, (c) => cardSeqsUnique(c, true), { runs: 300 });
});
