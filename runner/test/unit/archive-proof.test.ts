// What a search may miss, and that it's said: of the archive in Convex
// (archive-proof.ts, tb status), and of this computer's own index
// (search_threads' answer). A test for each way text can be missing, on the
// index alone; every one of them at random, with the runner, its worker and
// Convex, is archive-schedule.test.ts's day at random.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { tmpDir } from '../helpers/tmp.ts';
import { words } from '../../src/archive-docs.ts';
import { ArchiveIndex, type Cut } from '../../src/archive-index.ts';
import { UNDATED_END, type Period } from '../../src/archive-periods.ts';
import { formatIndex, type IndexStatus } from '../../src/archive-progress.ts';
import { ArchiveSearch, formatSearch, type IndexedThread } from '../../src/archive-search.ts';
import { nullLogger } from '../../src/log.ts';
import { KnownValues } from '../../src/secret-values.ts';
import { truncateInput } from '../../src/tools.ts';
import { WROTE_INSTEAD } from '../../src/runner/carry-on.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 22, 12, 30);
const A = '11111111-aaaa-4000-8000-000000000001';
const B = '22222222-bbbb-4000-8000-000000000002';
const user = (text: string) => ({ type: 'user.message', text, images: [] });
const call = (itemId: string, command = 'make') => ({ type: 'tool.call', itemId, turnId: 't', name: 'Bash', input: { command } });
const result = (itemId: string, text: string, more: object = {}) => ({ type: 'tool.result', itemId, turnId: 't', text, truncated: false, isError: false, ...more });
const diff = (itemId: string) => ({ type: 'edit.diff', itemId, turnId: 't', path: '/tmp/x/a.ts', hunks: [{ lines: ['+one'] }] });
const ended = { type: 'turn.completed', turnId: 't' };
const others = Array.from({ length: 201 }, (_, k) => call(`r${k + 1}`));
const ago = (h: number) => NOW - h * HOUR;

// An index, two threads in it with text from 10, 6 and 5 hours ago, and all of it in Convex and its segments.
function setUp(events: Record<string, unknown>[] = []) {
  const home = tmpDir();
  const threadsDir = path.join(home, 'threads');
  // It makes a run of k one k, and fails on some.
  const scrub = (t: string) => (t.includes('checkfails') ? assert.fail('the check') : t.replace(/k{2,}/g, 'k'));
  const open = () => {
    const i = new ArchiveIndex({ dbFile: path.join(home, 'index.db'), threadsDir, scrub, holdMs: 0, clock: () => NOW });
    i.noteValues([]);
    return i;
  };
  let index = open();
  const seqs = new Map<string, number>();
  const file = (id: string) => path.join(threadsDir, id, 'events.ndjson');
  const add = (id: string, ts: number, ...evs: Record<string, unknown>[]) => {
    fs.mkdirSync(path.join(threadsDir, id, 'blobs'), { recursive: true });
    for (const e of evs) {
      seqs.set(id, (seqs.get(id) ?? 0) + 1);
      fs.appendFileSync(file(id), `${JSON.stringify({ seq: seqs.get(id), ts: new Date(ts).toISOString(), threadId: id, ...e })}\n`);
    }
  };
  const cuts = new Map<string, Cut[]>();
  const read = (id: string) => {
    while (!index.catchUp(id, cuts.get(id) ?? [], 1000).done);
  };
  let rev = 0;
  const sent = new Map<string, number>();
  const send = (id: string, through = seqs.get(id)!, holes: Cut[] = []) => {
    index.noteSent(id, through);
    index.confirm([{ id, through, rev: ++rev, holes }], { stretch: { id, from: (sent.get(id) ?? -1) + 1, to: through } });
    sent.set(id, through);
  };
  let live: (Period & { id: string; buildSeq: number })[] = [];
  let built = 0;
  const put = (at = NOW) => {
    built++;
    live = index.periods().map((p) => ({ ...p, id: `s${built}.${p.t0}`, buildSeq: built }));
    index.buildDone(index.periods().map((p) => ({ ...p, bytes: 1 })), index.lastTouch(), { buildSeq: built, at }, { live });
  };
  const proof = (ids = [...seqs.keys()]) => index.proof(ids.map((id) => ({ id, cuts: cuts.get(id) ?? [] })), live)!;
  // What may be missing: each thread's first letter, why and how many hours back from, the spans, and how far it says all is there.
  const said = (ids?: string[]) => {
    const p = proof(ids);
    const h = (t: number) => (t === 0 ? 'all' : (NOW - t) / HOUR);
    return [p.threads.map((t) => `${t.id[0]} ${t.why} ${h(t.from)}`), p.gaps.map((g) => [h(g.from), h(g.to)]), h(p.to)];
  };
  for (const id of [A, B]) {
    add(id, ago(10), user('old'));
    add(id, ago(6), user('mid'));
    add(id, ago(5), user('last'));
    if (id === A && events.length) add(id, ago(4), ...events);
    read(id);
    send(id);
  }
  index.noteNums([{ threadId: A, num: 1 }, { threadId: B, num: 2 }]);
  put();
  // Started again, with `sql` done to it before and after by something else.
  const reopen = (sql = '', after = '') => {
    index.db.exec(sql);
    index.close();
    o.index = index = open();
    index.db.exec(after);
  };
  const o = { index, reopen, file, add, read, send, put, proof, said, cuts, seqs, threadsDir, live: () => live, drop: (gone: (p: Period) => boolean) => void (live = live.filter((s) => !gone(s))) };
  return o;
}
type SetUp = ReturnType<typeof setUp>;
const WELL = [[], [], 0];

const CASES: [string, unknown[], (o: SetUp) => void][] = [
  ['a thread not in the index yet: all of it', [['3 new all'], [], 0], (o) => o.add('3', ago(4), user('x'))],
  ['new events in its file: from the first of them', [['1 unread 4'], [], 0], (o) => (o.add(A, ago(4), user('x')), o.add(A, ago(3.5), user('y')))],
  ['a file read only part way', [['1 unread 4'], [], 0], (o) => {
    o.add(A, ago(4), ...Array.from({ length: 3000 }, () => user('word '.repeat(300))));
    assert.equal(o.index.catchUp(A, [], 0).done, false);
  }],
  ['its file rewritten to the same length, its time changed: all of it', [['1 unread all'], [], 0], (o) => {
    const was = fs.readFileSync(o.file(A), 'utf8');
    fs.writeFileSync(o.file(A), was.replace('mid', 'dim'));
    fs.utimesSync(o.file(A), 1, 1);
  }],
  ['its file changed in the middle, its length the same: all of it', [['1 unread all'], [], 0], (o) => {
    o.add(A, ago(4), user('x'.repeat(50_000)), user('middle'), user('x'.repeat(50_000)));
    o.read(A);
    o.send(A);
    o.put();
    assert.deepEqual(o.said(), WELL);
    fs.writeFileSync(o.file(A), fs.readFileSync(o.file(A), 'utf8').replace('middle', 'riddle'));
    fs.utimesSync(o.file(A), 1, 1);
  }],
  ['another file in its place, of the same length and time: all of it', [['1 unread all'], [], 0], (o) => {
    const st = fs.statSync(o.file(A));
    fs.copyFileSync(o.file(A), `${o.file(A)}.x`);
    fs.utimesSync(`${o.file(A)}.x`, st.atime, st.mtime);
    fs.renameSync(`${o.file(A)}.x`, o.file(A));
  }],
  ['another file in its place, with more in it: all of it', [['1 unread all'], [], 0], (o) => {
    fs.copyFileSync(o.file(A), `${o.file(A)}.x`);
    fs.renameSync(`${o.file(A)}.x`, o.file(A));
    o.add(A, ago(4), user('x'));
  }],
  ['its file cut short: all of it', [['1 unread all'], [], 0], (o) => fs.truncateSync(o.file(A), 10)],
  ['a file that can no longer be opened: what came after it was', [['1 unread 5'], [], 0], (o) => (fs.rmSync(o.file(A)), fs.symlinkSync('events.ndjson', o.file(A)))],
  ['a new thread with nothing in its file', WELL, (o) => (o.add('3', ago(4)), fs.writeFileSync(o.file('3'), ''), o.seqs.set('3', 0))],
  ['a file that can no longer be read: what came after it was', [['1 unread 5'], [], 0], (o) => (fs.rmSync(o.file(A)), fs.mkdirSync(o.file(A)))],
  ['a file gone: nothing more to read', WELL, (o) => fs.rmSync(o.file(A))],
  ['a cut taken back, not read again yet: from before it', [['1 unread 10'], [], 0], (o) => {
    o.cuts.set(A, [{ from: 2, to: 2 }]);
    o.read(A);
    o.index.clearRedo(A, 2);
    o.send(A);
    o.put();
    assert.deepEqual(o.said(), WELL);
    o.cuts.set(A, []);
  }],
  ['a tool still running: from before its call, and all after it', [['1 tool 5'], [], 0], (o) => (o.add(A, ago(4), call('r'), user('during')), o.read(A), o.send(A, 3))],
  ['a tool still running, and the clock set back since: from what that left dated before it', [['1 tool 8'], [], 0], (o) => (o.add(A, ago(4), call('r')), o.add(A, ago(8), user('during')), o.read(A), o.send(A, 3))],
  ['a tool still running, begun with the clock set back: from then', [['1 tool 8'], [], 0], (o) => (o.add(A, ago(8), call('r')), o.read(A), o.send(A, 3))],
  ['sent, and not said to be there yet: from what Convex lacks', [['1 sending 4'], [], 0], (o) => (o.add(A, ago(4), user('x')), o.read(A), o.index.noteSent(A, 4))],
  ['in Convex, its hour put before without it: from its time', [[], [[5.2, 4.5]], 0], (o) => (o.add(A, ago(5.2), user('x')), o.read(A), o.send(A))],
  ['written over in place, and longer: all of it', [['1 unread all'], [], 0], (o) => fs.writeFileSync(o.file(A), `${fs.readFileSync(o.file(A), 'utf8').replace('mid', 'dim')}x`)],
  ['read, not sent', [['1 sending 4'], [], 0], (o) => (o.add(A, ago(4), user('x')), o.read(A))],
  ['taken out of Convex by a cut, its file since unreadable: from where the stretch began', [['1 unread 6'], [], 0], (o) => {
    o.cuts.set(A, [{ from: 3, to: 3 }]);
    o.index.applyCuts(A, o.cuts.get(A)!);
    o.index.confirm([{ id: A, through: 1, rev: 9, holes: [] }]);
    o.put();
    fs.rmSync(o.file(A));
    fs.mkdirSync(o.file(A));
  }],
  ['refused by Convex', [['1 refused 4'], [], 0], (o) => (o.add(A, ago(4), user('x')), o.read(A), o.index.noteRefusal(A, { seq: 4, tries: 2, at: NOW, until: NOW + HOUR }))],
  ['a hole Convex never got', [['1 sending 6'], [], 0], (o) => (o.send(A, 3, [{ from: 2, to: 2 }]), o.put())],
  ['set to be sent again from a seq on', [['1 sending 6'], [], 0], (o) => o.index.db.exec(`UPDATE threads SET redo = 2 WHERE id = '${A}'`)],
  ['read again from its start, all to be sent again', [['1 sending 10'], [], 0], (o) => o.index.db.exec(`UPDATE threads SET again = 1 WHERE id = '${A}'`)],
  ['sent less of than Convex is known to hold', [['1 sending 5'], [], 0], (o) => o.index.db.exec(`UPDATE threads SET sent = 2 WHERE id = '${A}'`)],
  ['with no number', [['1 number 10'], [], 0], (o) => o.index.db.exec(`DELETE FROM nums WHERE id = '${A}'`)],
  ['left out of a segment: its text in that one', [['1 left 6'], [], 0], (o) => o.index.db.prepare('INSERT INTO left_out VALUES (?, ?, ?, 2)').run(A, ago(6.5), ago(5.5))],
  ['moved here, none of its own sent: from its first after the move, not what came before', [['1 sending 6'], [], 0], (o) => o.index.db.exec(`UPDATE threads SET moved_in = 2, sent = -1 WHERE id = '${A}'`)],
  ['a segment gone from Convex: its time', [[], [[12.5, 6.5]], 0], (o) => o.drop((s) => s.t1 === ago(6.5))],
  ['Convex holding none', [[], [[12.5, 0.5]], 0], (o) => o.drop(() => true)],
];
for (const [name, want, change] of CASES)
  test(`what a search in Convex may miss: ${name}`, () => {
    const o = setUp();
    assert.deepEqual(o.said(), WELL);
    change(o);
    assert.deepEqual(o.said(), want);
    o.index.close();
  });

test("what a search in Convex may miss: nothing of a part just closed that the segment from when it was open still holds, if it's known when that was built", () => {
  const o = setUp();
  const at = o.live().findIndex((s) => s.t0 === ago(6.5));
  assert.equal(o.live()[at]!.t1, ago(0.5));
  o.live()[at] = { id: 'open', t0: ago(6.5), t1: null, buildSeq: 1 };
  assert.deepEqual(o.said(), [[], [[6.5, 0.5]], 0]);
  const { value } = o.index.db.prepare("SELECT value FROM meta WHERE key = 'builtAt'").get() as { value: string };
  o.index.db.prepare("UPDATE meta SET value = ? WHERE key = 'builtAt'").run(JSON.stringify({ ...JSON.parse(value), open: ago(0.6) }));
  assert.deepEqual(o.said(), WELL);
  o.index.close();
});

test('what a search in Convex may miss: text sent since a part was put, from the earliest of it to the end of its hour, until it is put again', () => {
  const o = setUp();
  o.add(A, ago(5.75), user('x'));
  o.add(A, ago(5.9), user('y'));
  o.read(A);
  o.send(A);
  assert.deepEqual(o.said(), [[], [[5.9, 5.5]], 0]);
  // An older runner touched the hour since, and doesn't say from when: all of it.
  o.index.db.exec('UPDATE gap_hour SET dseq = dseq - 1');
  assert.deepEqual(o.said(), [[], [[6.5, 5.5]], 0]);
  // Still, once this one has touched it again too.
  o.add(A, ago(5.6), user('z'));
  o.read(A);
  o.send(A);
  assert.deepEqual(o.said(), [[], [[6.5, 5.5]], 0]);
  // Its hours made again from their day (takeDays): the same.
  o.put();
  o.add(A, ago(5.6), user('v'));
  o.read(A);
  o.send(A);
  assert.deepEqual(o.said(), [[], [[5.6, 5.5]], 0]);
  o.reopen('DELETE FROM dirt_hour');
  assert.ok(o.proof().gaps.some((g) => g.from <= ago(6.5) && g.to >= ago(5.5)));
  o.put();
  assert.deepEqual(o.said(), WELL);
  assert.deepEqual(o.index.db.prepare('SELECT * FROM gap_hour').all(), []);
  // With no time of its own.
  o.add(A, 0, user('undated'));
  o.read(A);
  o.send(A);
  assert.deepEqual(o.proof().gaps, [{ from: 0, to: UNDATED_END }]);
  o.put();
  // Inside a longer time that no segment has.
  o.drop((s) => s.t1 === ago(0.5));
  o.add(A, ago(5.75), user('w'));
  o.read(A);
  o.send(A);
  assert.deepEqual(o.said(), [[], [[6.5, 0.5]], 0]);
  o.put();
  // Something only taken out leaves nothing missing.
  o.index.catchUp(B, [{ from: 1, to: 1 }]);
  o.cuts.set(B, [{ from: 1, to: 1 }]);
  o.index.clearRedo(B, 1);
  const { gaps } = o.proof();
  assert.ok(gaps.every((g) => g.from > ago(10)), JSON.stringify(gaps));
  o.index.close();
});

test("what a search in Convex may miss: what an hour's segment lacks stays not known, once an older runner has touched it, when something later is taken out of that segment", () => {
  for (const [older, from] of [['', 6.2], ['DELETE FROM gap_hour', 6.5], ['UPDATE gap_hour SET dseq = dseq - 1, lo = 9e15', 6.5]] as const) {
    const o = setUp();
    o.add(B, ago(0.3), user('out soon'));
    o.read(B);
    o.send(B);
    o.put();
    // Convex still has only the segment from when 6.5 hours ago was the last part, and nothing after it.
    const live = o.live();
    const open = { id: 'open', t0: ago(6.5), t1: null, buildSeq: 2 };
    live.splice(0, live.length, ...live.filter((s) => s.t0 < ago(6.5)), open);
    const { value } = o.index.db.prepare("SELECT value FROM meta WHERE key = 'builtAt'").get() as { value: string };
    o.index.db.prepare("UPDATE meta SET value = ? WHERE key = 'builtAt'").run(JSON.stringify({ ...JSON.parse(value), open: ago(0.1) }));
    o.add(A, ago(6.2), user('since'));
    o.read(A);
    o.send(A);
    o.index.db.exec(older);
    const gap = () => o.proof().gaps.find((g) => g.from >= ago(6.5) && g.from < ago(5.5));
    assert.deepEqual(gap(), { from: ago(from), to: ago(5.5) }, older);
    o.index.catchUp(B, [{ from: 4, to: 4 }]);
    o.index.dropsReach(live);
    assert.equal((o.index.db.prepare('SELECT kind FROM dirt_hour WHERE hour = ?').get(ago(6.5) / HOUR) as { kind: string }).kind, 'drop', 'noted there');
    assert.deepEqual(gap(), { from: ago(from), to: ago(5.5) }, `${older}, then a drop`);
    o.index.close();
  }
});

test('what a search in Convex may miss: worked out a part at a time when it takes long, and as if from the start each time', () => {
  const o = setUp();
  o.index.db.exec('UPDATE threads SET sent = 1');
  const known = [A, B].map((id) => ({ id, cuts: [] }));
  const whole = o.proof();
  assert.deepEqual(whole.threads.map((t) => t.why), ['sending', 'sending']);
  (o.index as unknown as { firsts: Map<string, unknown> }).firsts.clear();
  // Two threads to look at, and no time for more than one.
  assert.equal(o.index.proof(known, o.live(), 0), undefined);
  assert.deepEqual(o.index.proof(known, o.live(), 0), whole);
  // Nothing read again when nothing has changed, and only what's new when that's all that has.
  assert.deepEqual(o.index.proof(known, o.live(), -1), whole);
  o.add(A, ago(11), user('earlier'));
  o.read(A);
  assert.equal(o.index.proof(known, o.live(), -1), undefined);
  assert.deepEqual(o.said()[0], ['1 sending 11', '2 sending 6']);
  o.add(A, ago(3.5), user('later'));
  o.read(A);
  assert.deepEqual(o.said()[0], ['1 sending 11', '2 sending 6']);
  // Taken out again.
  o.cuts.set(A, [{ from: 4, to: 4 }]);
  o.read(A);
  assert.deepEqual(o.said()[0], ['1 sending 6', '2 sending 6']);
  // With none of a thread sent, its rows aren't read at all: the earliest is kept, unless an older runner has read on in it.
  o.index.db.exec('UPDATE threads SET sent = -1');
  assert.deepEqual(o.index.proof(known, o.live(), -1)!.threads.map((t) => (NOW - t.from) / HOUR), [11, 10]);
  o.reopen(`UPDATE threads SET low_at = 1 WHERE id = '${A}'`);
  assert.deepEqual(o.said()[0], ['1 sending all', '2 sending 10']);
  o.add('3', ago(4), { type: 'turn.completed', turnId: 't' });
  o.read('3');
  assert.deepEqual(o.said(['3'])[0], []);
  o.add('3', ago(4), user('x'));
  o.read('3');
  assert.deepEqual(o.said(['3'])[0], ['3 sending 4']);
  o.index.close();
});

test("what a search in Convex may miss: what's only just behind moves the time it says all is there to, and isn't listed", () => {
  const o = setUp();
  o.add(A, ago(1), user('x'));
  assert.deepEqual(o.said(), [[], [], 1]);
  o.read(A);
  assert.deepEqual(o.said(), [[], [], 1]);
  o.send(A);
  assert.deepEqual(o.said(), [[], [], 1]);
  o.put();
  assert.deepEqual(o.said(), WELL);
  o.index.close();
});

test('what a search in Convex may miss: what a tool gives out as it ends goes in before what was looked at already, and is found missing all the same', () => {
  const o = setUp();
  const lists = () => o.said()[0];
  o.add(A, ago(4.5), call('r'));
  o.add(A, ago(4), user('since'));
  o.read(A);
  o.send(A, 3);
  assert.deepEqual(lists(), ['1 tool 5']);
  o.add(A, ago(4), ended);
  o.read(A);
  assert.deepEqual(lists(), ['1 sending 4.5']);
  // From when it was begun isn't known (an older runner read on in it).
  o.add(A, ago(3.8), call('s'));
  o.read(A);
  o.index.db.exec('UPDATE threads SET open_ts = NULL');
  assert.deepEqual(lists(), ['1 tool all']);
  o.index.close();
});

test("what a search in Convex may miss: a last line cut off, though nothing's written since it was read; and nothing's said when the files take too long to look at", () => {
  const o = setUp();
  fs.appendFileSync(o.file(A), `{"seq":4,"ts":"${new Date(ago(4)).toISOString()}","type":"user.mess`);
  o.read(A);
  assert.deepEqual(o.said()[0], ['1 unread 5']);
  assert.deepEqual(o.index.search({ query: 'x', all: [{ id: A, cuts: [] }], since: ago(1) }).behind, [A]);
  assert.equal(o.index.proof([{ id: A, cuts: [] }], o.live(), Infinity, -1), undefined);
  o.index.close();
});

test("what a search in Convex may miss: from the first text not sent yet, as more of it is", () => {
  const o = setUp();
  o.add(A, ago(4.5), user('one'));
  o.add(A, ago(4), user('two'));
  o.read(A);
  assert.deepEqual(o.said([A])[0], ['1 sending 4.5']);
  o.send(A, o.seqs.get(A)! - 1);
  assert.deepEqual(o.said([A])[0], ['1 sending 4']);
  o.index.close();
});

test('what a search in Convex may miss: nothing of a thread that is not asked about, or is out for good', () => {
  const o = setUp();
  o.add(A, ago(4), user('x'));
  assert.deepEqual(o.said([B]), WELL);
  o.index.exclude(A);
  assert.deepEqual(o.proof().threads, []);
  o.index.close();
});

test('tb status: one short line when all is in it, else what may not be', () => {
  const none = { n: 0, names: [] };
  const s: IndexStatus = { progress: { open: NOW, built: NOW, behind: [] }, leftOut: { held: none, part: none, again: none, refused: none, unread: none, stuck: none, noNum: 0 }, sent: { since: NOW, puts: 0, bytes: 0 }, proof: { to: NOW, gaps: [], threads: [], lost: 0, withheld: 0 } };
  const lines = (x: Partial<NonNullable<IndexStatus['proof']>> = {}, y: Partial<IndexStatus> = {}) => formatIndex({ ...s, ...y, proof: { ...s.proof!, ...x } }, NOW).split('\n').slice(1).map((l) => l.trim());
  const at = (t: number) => `${String(new Date(t).getHours()).padStart(2, '0')}:${String(new Date(t).getMinutes()).padStart(2, '0')}`;
  assert.deepEqual(lines(), [`all text to ${at(NOW)} is in it`]);
  assert.deepEqual(lines({ lost: 2 }), [`all text to ${at(NOW)} is in it (2 events only in part)`]);
  assert.deepEqual(lines({ lost: 1, withheld: 34_138 }), [`all text to ${at(NOW)} is in it (1 event only in part, 34,138 withheld)`]);
  const { proof: _, ...unproved } = s;
  assert.match(formatIndex({ ...unproved, unproved: true }, NOW), /how much of your threads' text is in it isn't worked out yet/);
  assert.doesNotMatch(formatIndex(unproved, NOW), /worked out/);
  assert.deepEqual(lines({ gaps: [{ from: NOW - 60_000, to: NOW }], threads: [{ why: 'sending', n: 2, names: ['One'] }, { why: 'held', n: 1, names: [] }] }), [
    `all text to ${at(NOW)} is in it, but maybe not: text from ${at(NOW - 60_000)} to ${at(NOW)}; 2 threads not all uploaded yet ("One", and 1 more); 1 thread whose folder can't be read yet`,
  ]);
  // Being read in for the first time, or not all of what Convex holds known: said as that.
  for (const y of [{ wait: { reading: 4 } }, { text: { state: 'up', sent: 0, bytes: 0, behind: 0, tooManyMarks: 9 } }] as Partial<IndexStatus>[]) assert.ok(!lines({}, y).some((l) => l.includes('is in it')));
});

// ---- this computer's own search

const meta = (id: string): IndexedThread => ({ id, title: 'T', cwd: '/tmp/x', lastActivityAt: new Date(NOW).toISOString() });
const LOST: [string, RegExp, Record<string, unknown>[], number][] = [
  ['a long output whose file is gone', /A match may be missing from 1 long output of which only the start was kept \(in 11111111\)\./, [call('r'), result('r', 'start', { truncated: true, blobPath: 'r.txt' })], 1],
  ['a call with over 200 others open, and its result', /missing from 2 tool calls or results from when over 200 were open at once \(in 11111111\)/, [...Array.from({ length: 201 }, (_, k) => call(`r${k}`)), result('r0', 'late'), { type: 'turn.completed', turnId: 't' }], 2],
  ['one given out as its turn ended, before the others: only its result', /missing from 1 tool call or result from/, [call('r'), { type: 'turn.completed', turnId: 't' }, ...others.slice(1), result('r', 'late'), { type: 'turn.completed', turnId: 't' }], 1],
  ['the changes such a call made, before it was let go of and after', /missing from 3 tool calls or results from/, [call('r'), diff('r'), ...others.slice(1), diff('r'), { type: 'turn.completed', turnId: 't' }], 3],
  ['a line too long to read', /missing from 1 event too big to read \(in 11111111\)/, [user('x'.repeat(64 * 1024 * 1024 + 10)), user('after')], 1],
];
for (const [name, line, events, n] of LOST)
  test(`search_threads says what of a thread isn't indexed whole: ${name}`, () => {
    const o = setUp(events);
    const ask = (query: string, more: object = {}) => {
      const a = o.index.search({ query, mode: 'exact', all: [{ id: A, cuts: [] }, { id: B, cuts: [] }], ...more });
      return formatSearch(a, { query, mode: 'exact', thread: (id) => (id === A || id === B ? meta(id) : undefined), scrub: (s) => s });
    };
    assert.equal(o.proof().lost, n);
    // Nothing found: it may have been in that. Found in that thread: too.
    assert.match(ask('nowhere'), line);
    assert.doesNotMatch(ask('nowhere'), /Every thread here is indexed/);
    assert.match(ask('nowhere', { exclude: [A] }), /Every thread here is indexed/);
    assert.match(ask('mid'), line);
    assert.match(ask('mid', { only: [A] }), line);
    assert.match(ask('nowhere', { since: ago(4.1), until: ago(3.9) }), line);
    // Not of another thread or time, or a thread that isn't to be shown.
    for (const more of [{ only: [B] }, { until: ago(5.5) }, { since: ago(3) }, { exclude: [A] }]) for (const w of ['mid', 'nowhere']) assert.doesNotMatch(ask(w, more), /A match may be missing/);
    assert.doesNotMatch(formatSearch(o.index.search({ query: 'nowhere' }), { query: 'nowhere', mode: 'ranked', thread: (id) => (id === B ? meta(B) : undefined), scrub: (s) => s }), /A match may be missing/);
    // Taken out with the rest of it.
    o.index.catchUp(A, [{ from: 0, to: 1000 }]);
    assert.equal(o.proof().lost, 0);
    o.index.close();
  });

test("search_threads says a call was left out that may hold secrets, and its result, let go of with over 200 others open", () => {
  const o = setUp([call('r', 'cat .env'), ...others.slice(1), result('r', 'late'), { type: 'turn.completed', turnId: 't' }]);
  assert.deepEqual(o.index.search({ query: 'nowhere' }).lost, [{ threadId: A, why: 'tool', n: 1 }, { threadId: A, why: 'secret', n: 1 }]);
  o.index.close();
});

// What an answer over A and B says at its end, of a search for a word in every thread they have, or only some or some dates.
function ends(o: SetUp, query: string, more: object = {}): string {
  const all = [...o.seqs.keys()].map((id) => ({ id, cuts: o.cuts.get(id) ?? [] }));
  const a = o.index.search({ query, mode: 'exact', all, ...more });
  const said = formatSearch(a, { query, mode: 'exact', thread: (id) => (o.seqs.has(id) ? meta(id) : undefined), scrub: (s) => s });
  return said.split('\n').at(-1)!.replace(/ Only this computer's.*/, '');
}

test("search_threads says only that there are some of the events not indexed whole, when other threads answer it", () => {
  const o = setUp([call('r'), result('r', 'start', { truncated: true, blobPath: 'r.txt' })]);
  o.add(B, ago(4), user('here'));
  o.read(B);
  assert.equal(ends(o, 'here'), 'Every thread here is indexed, but some have text indexed only in part.');
  assert.match(ends(o, 'nowhere'), /^A match may be missing from 1 long output/);
  // With a tool still running too, and one not all indexed.
  o.add(A, ago(3), call('s'));
  o.read(A);
  assert.equal(ends(o, 'here'), 'Every thread here is indexed, but some have tools still running or text indexed only in part.');
  o.add(B, ago(3), user('more'));
  assert.equal(ends(o, 'here'), '1 thread is still being indexed (22222222), so a match may be missing. Some threads have tools still running or text indexed only in part.');
  o.read(B);
  // Of a thread shown, that it's one; of others, still that there are some.
  o.add(B, ago(3), call('q'), result('q', 'x', { truncated: true }));
  o.read(B);
  assert.equal(ends(o, 'here'), 'A match may be missing from 1 event cut short as it was written (in 22222222). Some threads have tools still running or text indexed only in part.');
  o.index.close();
});

test("an output that can't be cut into pieces is said, on search_threads and in tb status's count", () => {
  const o = setUp();
  // The scrub makes a run of k one k, so no place in one can be cut.
  fs.writeFileSync(path.join(o.threadsDir, A, 'blobs', 'r.txt'), 'k'.repeat(6 * 1024 * 1024));
  o.add(A, ago(4), call('r'), result('r', 'x', { truncated: true, blobPath: 'r.txt' }));
  o.read(A);
  const lost = () => o.index.search({ query: 'nowhere' }).lost;
  assert.deepEqual(lost(), [{ threadId: A, why: 'cut', n: 1 }]);
  assert.equal(o.proof().lost, 1);
  // Kept by a rebuild from before there were notes: its text says so.
  o.reopen("DELETE FROM lost; UPDATE rows SET vm = 1; UPDATE meta SET value = 'old' WHERE key = 'format'");
  fs.rmSync(path.join(o.threadsDir, A, 'blobs', 'r.txt'));
  o.read(A);
  assert.deepEqual(lost(), [{ threadId: A, why: 'cut', n: 1 }]);
  o.index.close();
});

const big = 'z'.repeat(16 * 1024);
const aKey = `API_KEY=${'aB3dE5fG7h'.repeat(100)}`;
const SHORT: [string, Record<string, unknown>[], number][] = [
  ["a tool's result", [call('r'), result('r', 'start', { truncated: true })], 1],
  ['what a command run from the app printed', [{ type: 'action.run', command: 'make', output: 'start', truncated: true, exitCode: 0 }], 1],
  ["a call's input", [{ ...call('r'), name: 'Write', input: { content: `${big}\n[truncated]` } }, result('r', 'done')], 1],
  ['one deep in it', [{ ...call('r'), input: { edits: [{ text: 'x' }, { text: `${big}\n[truncated]` }] } }, result('r', 'done')], 1],
  ['one cut sooner, to keep a secret whole', [{ ...call('r'), name: 'Write', input: truncateInput({ content: `${'z '.repeat(8000)}${aKey}` }) }, result('r', 'done')], 1],
  ['nothing: text that says so on its way', [{ ...call('r'), input: { content: 'echo\n[truncated]\n', other: big } }, result('r', 'done')], 0],
];
for (const [what, events, n] of SHORT)
  test(`search_threads says what was cut short as it was written: ${what}`, () => {
    const o = setUp(events);
    assert.equal(ends(o, 'nowhere'), n ? 'A match may be missing from 1 event cut short as it was written (in 11111111).' : 'Every thread here is indexed.');
    assert.equal(o.proof().lost, n);
    o.index.close();
  });

// Everything withheld, by why; nothing said of what a secret one is.
const secretOnes = (n: number) => new RegExp(`^A match may be missing from ${n} events? left out as (it|they) may hold secrets \\(in 11111111\\)\\.$`);
const LEFT: [string, Record<string, unknown>[], RegExp][] = [
  ["a job's output, its command not known", [{ ...call('r'), name: 'BashOutput', input: { bash_id: 'j' } }, result('r', 'x')], /^A match may be missing from 2 outputs of an earlier command left out \(in 11111111\)\.$/],
  ['a secret file', [call('r', 'cat .env'), result('r', 'x')], secretOnes(2)],
  ['the environment', [call('r', 'printenv')], secretOnes(1)],
  ['a secret command', [call('r', 'security find-generic-password -w x')], secretOnes(1)],
  ["a result whose call isn't known", [result('r', 'x')], /^A match may be missing from 1 tool call or result that couldn't be matched up \(in 11111111\)\.$/],
  ['a change whose call is not known', [diff('r')], /^A match may be missing from 1 tool call or result that couldn't be matched up \(in 11111111\)\.$/],
  ['a result, its call one of two with one id', [call('r'), diff('r'), call('r'), ended], /^A match may be missing from 2 tool calls or results that couldn't be matched up \(in 11111111\)\.$/],
  ['an input over 4 MB', [{ ...call('r'), input: { parts: Array.from({ length: 300 }, () => 'z '.repeat(8000)) } }, result('r', 'x')], /^A match may be missing from 1 event too long to index whole \(in 11111111\)\.$/],
];
for (const [what, events, line] of LEFT)
  test(`search_threads says what's left out, and why: ${what}`, () => {
    const o = setUp(events);
    assert.match(ends(o, 'nowhere'), line);
    // Of a thread that's found, only that there is some.
    assert.match(ends(o, 'mid'), /^a (result|change)/.test(what) || what.startsWith('an input') ? line : /^Every thread here is indexed, but some have output left out\.$/);
    // Known from what's stored, however old: not from a note made as it was read.
    o.reopen("DELETE FROM lost WHERE id % 256 NOT IN (1, 5)");
    assert.match(ends(o, 'nowhere'), line);
    o.index.close();
  });

test("changes a call made before it touched a secret file are each left out by a row of their own, given out already or not, with their own times", () => {
  for (const turn of [[], [ended]]) {
    const o = setUp();
    o.add(A, ago(4), call('r'));
    o.add(A, ago(3), diff('r'), ...turn);
    o.add(A, ago(2), { ...diff('r'), path: '/tmp/x/.env' });
    o.read(A);
    assert.match(ends(o, 'nowhere'), secretOnes(3));
    for (const h of [4, 3, 2]) assert.match(ends(o, 'nowhere', { since: ago(h + 0.1), until: ago(h - 0.1) }), secretOnes(1));
    assert.equal(o.proof().withheld, 3);
    o.index.close();
  }
});

test("a line that can't be read is said whatever's cut before it, and after it", () => {
  const bad = "A match may be missing from at least 1 line that couldn't be read (in 11111111).";
  for (const lines of ['broken\n', '{"type":"user.message","text":"hi"}\n', 'broken\nand again\n', '{"seq":5,"text":"bro\n']) {
    const o = setUp([user('out')]);
    // Cut before it's read, after an event that's cut.
    o.cuts.set(A, [{ from: 4, to: 4 }]);
    fs.appendFileSync(o.file(A), lines);
    o.read(A);
    assert.equal(ends(o, 'nowhere'), bad);
    // And cut after it was read, as a rewind does too, and as the next start looks for what an older runner took out.
    o.cuts.set(A, [{ from: 3, to: 4 }]);
    o.read(A);
    assert.equal(ends(o, 'nowhere'), bad);
    o.add(A, ago(1), { type: 'thread.rewound', fromSeq: 2, toSeq: 4 });
    o.read(A);
    assert.equal(ends(o, 'nowhere'), bad);
    o.reopen();
    assert.equal(ends(o, 'nowhere'), bad);
    // Its thread gone, so is the note.
    o.index.drop(A);
    assert.equal(o.proof([A]).lost, 0);
    assert.equal(o.index.db.prepare('SELECT count(*) AS n FROM lost').get()!.n, 0);
    o.index.close();
  }
});

test("a tool call still running is said in a thread read only in part, when what's left is of other dates or only seconds old", () => {
  for (const [at, more] of [[ago(2), { until: ago(3) }], [Date.now(), {}]] as const) {
    const o = setUp();
    o.add(A, ago(4), call('r'));
    o.add(A, at, user('later'), user('later still'));
    // One event a time.
    assert.equal(o.index.catchUp(A, [], 0).done, false);
    if (at > NOW) (o.index as unknown as { clock: () => number }).clock = Date.now;
    assert.equal(ends(o, 'make', more), 'A match may be missing from tool calls still running in 1 thread (in 11111111).');
    // Behind: its answer may be there to read.
    o.add(A, ago(4), result('r', 'x'));
    assert.equal(ends(o, 'make', { since: ago(5) }).includes('still running'), at > NOW);
    o.index.close();
  }
});

test("the index of what's left out is made in a call of its own for one that has rows, which the runner's told may be long", async () => {
  const o = setUp([call('r', 'cat .env')]);
  o.index.db.exec('DROP INDEX withheld');
  o.index.close();
  const home = path.dirname(o.threadsDir);
  const open = () => new ArchiveIndex({ dbFile: path.join(home, 'index.db'), threadsDir: o.threadsDir, scrub: (t) => t, sliced: true, holdMs: 0 });
  const has = (i: ArchiveIndex) => i.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'withheld'").get() !== undefined;
  let i = open();
  assert.deepEqual([i.open, i.unlisted, has(i)], [false, true, false]);
  assert.equal(i.openMore(0), true);
  assert.deepEqual([i.open, i.unlisted, has(i)], [true, false, true]);
  i.db.exec('DROP INDEX withheld');
  i.close();
  fs.mkdirSync(path.join(home, 'archive-search'));
  fs.renameSync(path.join(home, 'index.db'), path.join(home, 'archive-search', 'index.db'));
  const s = searchIn(home, mineOf([A, B]));
  const side = (s as unknown as { index: { send: (ask: { kind: string }, ms: number) => Promise<unknown> } }).index;
  const send = side.send.bind(side);
  const calls: [string, number][] = [];
  side.send = (ask, ms) => (calls.push([ask.kind, ms]), send(ask, ms));
  try {
    s.start();
    await until(async () => secretOnes(1).test(await endOf(s, 'nowhere')), 'up');
    assert.deepEqual(calls.slice(0, 2), [['init', 60_000], ['initMore', 15 * 60_000]]);
  } finally {
    await s.close();
  }
  // None there yet: made at once.
  i = new ArchiveIndex({ dbFile: path.join(home, 'new.db'), threadsDir: o.threadsDir, scrub: (t) => t, sliced: true, holdMs: 0 });
  while (!i.openMore(0)) assert.ok(!i.unlisted);
  assert.deepEqual([i.open, has(i)], [true, true]);
  i.close();
});

test("an index with no list yet of what's left out says it couldn't check, and still what else is missing", () => {
  const o = setUp([call('r', 'cat .env'), result('r', 'x'), user('fine')]);
  o.index.db.exec('DROP INDEX withheld');
  assert.equal(ends(o, 'nowhere'), "There wasn't time to check that every thread is indexed, so a match may be missing.");
  fs.appendFileSync(o.file(A), 'broken\n');
  o.add(A, ago(1), call('q'));
  o.read(A);
  assert.equal(ends(o, 'nowhere'), "There wasn't time to check that every thread is indexed, so a match may be missing. A match may be missing from at least 1 line that couldn't be read, tool calls still running in 1 thread (in 11111111).");
  o.index.db.exec('DROP TABLE lost');
  assert.match(ends(o, 'nowhere'), /^There wasn't time to check that every thread is indexed/);
  o.index.close();
});

test("search_threads says there's nothing to look for in a query of signs only", () => {
  const o = setUp();
  for (const mode of ['ranked', 'exact'] as const) assert.match(formatSearch(o.index.search({ query: '--- !', mode }), { query: '--- !', mode, thread: () => undefined, scrub: (t) => t }), /\nThere's no word or number in that to search for\. Every/);
  assert.match(ends(o, 'nowhere'), /^Every/);
  o.index.close();
});

test("search_threads says a line of a thread's file can't be read, whatever dates are asked for; and finds a word deep in a call's input", () => {
  const o = setUp();
  fs.appendFileSync(o.file(A), '{"seq":4,"ts":"2026-12-22T01:00:00.000Z","text":"wor\n');
  o.add(A, ago(4), user('after'), { ...call('r'), input: Array.from({ length: 30 }).reduce<object>((v) => ({ in: [v] }), { at: 'deepword' }) as Record<string, unknown> }, result('r', 'x'));
  o.read(A);
  for (const more of [{}, { since: ago(1) }, { until: ago(9) }]) assert.equal(ends(o, 'nowhere', more), "A match may be missing from at least 1 line that couldn't be read (in 11111111).");
  assert.equal(o.index.search({ query: 'deepword', mode: 'exact' }).threads.length, 1);
  // At the very start of one, it's that thread's all the same.
  fs.mkdirSync(path.dirname(o.file('3')), { recursive: true });
  fs.writeFileSync(o.file('3'), 'broken\n');
  o.read('3');
  assert.deepEqual(o.index.search({ query: 'nowhere', only: ['3'] }).lost, [{ threadId: '3', why: 'bad', n: 1 }]);
  o.index.close();
});

test("search_threads counts only threads it asked about: past a hundred, it's \"at least\"", () => {
  const ids = Array.from({ length: 150 }, (_, k) => `${String(k).padStart(8, '0')}-aaaa`);
  const asked = new Set<string>();
  const say = (a: object, hidden: (id: string) => boolean) => formatSearch({ threads: [], words: [], ...a }, { query: 'x', mode: 'exact', hidden: (id) => (asked.add(id), hidden(id)), thread: (id) => (hidden(id) ? undefined : meta(id)), scrub: (t) => t });
  assert.match(say({ behind: ids }, (id) => id < '00000010'), /\nAt least 90 threads are still being indexed \(00000010, 00000011, 00000012, and 87 more\)/);
  assert.equal(asked.size, 100);
  assert.match(say({ behind: ids.slice(0, 100) }, (id) => id < '00000010'), /\n90 threads are/);
  assert.match(say({ behind: ids }, (id) => id < '00000100'), /There wasn't time to check that every thread is indexed/);
  assert.match(say({ lost: ids.map((threadId) => ({ threadId, why: 'blob', n: 2 })) }, (id) => id < '00000010'), /missing from at least 180 long outputs/);
});

test("search_threads names every kind of loss there is, however many threads have the usual ones, and a real one first", () => {
  const id = (k: number) => `${String(k).padStart(8, '0')}-aaaa`;
  const usual = Array.from({ length: 300 }, (_, k) => ({ threadId: id(k), why: k % 2 ? ('secret' as const) : ('earlier' as const), n: 1 }));
  const real = Array.from({ length: 120 }, (_, k) => ({ threadId: id(300 + k), why: 'short' as const, n: 1 }));
  const last = [{ threadId: 'aaaaaaaa', why: 'blob' as const, n: 1 }, { threadId: 'bbbbbbbb', why: 'bad' as const, n: 2 }, { threadId: 'cccccccc', why: 'open' as const, n: 1 }];
  let asked = 0;
  const say = (more: object = {}, hidden: (id: string) => boolean = () => false) => ((asked = 0), formatSearch({ threads: [], words: [], lost: [...usual, ...real, ...last], ...more }, { query: 'x', mode: 'ranked', thread: (t) => (asked++, hidden(t) ? undefined : meta(t)), scrub: (t) => t, ...('mode' in more ? { mode: 'exact' as const } : {}) }));
  assert.match(say(), /missing from 1 long output of which only the start was kept, at least 16 events cut short as they were written, at least 2 lines that couldn't be read, tool calls still running in 1 thread, at least 16 outputs of an earlier command left out, at least 16 events left out as they may hold secrets \(in aaaaaaaa, 00000300, bbbbbbbb, cccccccc, 00000000, 00000001, and at least 45 more\)\./);
  assert.ok(asked < 110, `${asked}`);
  // With something found, in few words.
  const threads = [{ threadId: 'dddddddd', cursor: '1', hits: [{ seq: 1, ts: NOW, kind: 'user', snippet: 'x', cursor: 'c' }] }];
  assert.match(say({ threads }), /indexed, but some have tools still running or text indexed only in part or output left out\./);
  // Exact mode, of the thread it found only: counted whole.
  assert.match(say({ mode: 'exact', threads: [{ ...threads[0]!, threadId: id(300) }] }), /missing from 1 event cut short as it was written \(in 00000300\)\./);
  // One of the words is nowhere: what it may be in, but for what's left out on purpose.
  const some = say({ threads, none: ['x1', 'x2', 'x3', 'x4', 'x5', 'x6'] });
  assert.match(some, /\nNo event searched has "x1", "x2", "x3", "x4", "x5" or 1 more of the words\. A match may be missing from 1 long output [^.]*tool calls still running in 1 thread \(in [^.]*\)\. Some threads have output left out\./);
  // Threads not to be told of don't stand for the rest of their kind; all of a kind asked about, nothing's said.
  assert.match(say({}, (t) => t < id(200)), /at least 1 output of an earlier command left out, at least 1 event left out/);
  assert.doesNotMatch(say({}, (t) => t < id(300)), /left out|wasn't time/);
  // Too many to ask about: that's said, and nothing of what they have.
  const many = Array.from({ length: 1500 }, (_, k) => ({ threadId: id(k), why: 'secret' as const, n: 1 }));
  assert.match(say({ lost: many }, () => true), /\nThere wasn't time to check every thread for text that isn't in the index, so a match may be missing\. Only/);
});

test("search_threads says at least when more threads failed than it asked about, apart from those still being read", () => {
  const ids = Array.from({ length: 150 }, (_, k) => `${String(k).padStart(8, '0')}-aaaa`);
  const said = formatSearch({ threads: [], words: [], behind: [...ids, 'ffffffff'] }, { query: 'x', mode: 'exact', failing: new Set(['ffffffff']), thread: meta, scrub: (t) => t });
  assert.match(said, /At least 100 threads are still being indexed .* 1 thread couldn't be indexed \(ffffffff\)/);
});

test('ranked mode says which words no event has, of those it was to look in', () => {
  const o = setUp();
  o.add(B, ago(1), user('onlyinb'));
  o.read(B);
  const all = [A, B].map((id) => ({ id, cuts: [] }));
  const none = (query: string, more: object = {}) => o.index.search({ query, all, ...more }).none;
  assert.deepEqual(none('mid zebrabuild'), ['zebrabuild']);
  assert.equal(none('mid onlyinb'), undefined);
  assert.deepEqual(none('mid onlyinb', { all: [{ id: A, cuts: [] }] }), ['onlyinb']);
  assert.deepEqual(none('mid onlyinb', { exclude: [B] }), ['onlyinb']);
  assert.deepEqual(none('last onlyinb', { until: ago(2) }), ['onlyinb']);
  // As words are in other languages, each found by itself.
  const said = 'データ ベース файл не найден 한국 tiếng Việt άλλο हिन्दी café İstanbul';
  o.add(A, ago(1), user(said), user('rareword'));
  o.read(A);
  for (const w of said.split(' ')) assert.equal(none(`mid ${w}`), undefined, w);
  assert.deepEqual(none('mid 한글 หา'), ['한글', 'หา']);
  // And too common to rank by, as any other.
  o.add(A, ago(1), user('データ'), user('データ'));
  o.read(A);
  assert.deepEqual(o.index.search({ query: 'データ rareword' }).leftOut, ['データ']);
  // Nothing found at all says that itself; no time left, nothing's known.
  for (const more of [{ query: 'zebrabuild' }, { mode: 'exact' }, { deadline: Date.now() - 1000 }, { cursor: '1' }]) assert.equal(none('mid onlyinb', { all: [{ id: A, cuts: [] }], ...more }), undefined);
  // Nor of a word it runs out of time looking for, once others are found.
  const inNone = (deadline?: number) => (o.index as unknown as { inNone: (words: string[], o: object) => string[] }).inNone(['onlyinb', 'zebrabuild'], { query: 'x', deadline });
  assert.deepEqual([inNone(), inNone(Date.now() - 1000)], [['zebrabuild'], ['zebrabuild']]);
  // With dates no event's in, it isn't said once the time is out.
  const dated = (deadline?: number) => (o.index as unknown as { inNone: (words: string[], o: object) => string[] }).inNone(['onlyinb'], { query: 'x', since: ago(0.5), deadline });
  assert.deepEqual([dated(), dated(Date.now() - 1000)], [['onlyinb'], []]);
  o.index.close();
});

test('a word no event is said to have is one FTS5 finds nowhere, whatever letters it has', () => {
  const o = setUp();
  // Latin, Greek, Cyrillic, Hebrew, Arabic, India's, Thai and on to Georgian; signs of New Tai Lue that FTS5 has for no letter; Vietnamese and old Greek; signs, kana and some of Chinese; Korean; wide ones and a few past them.
  const blocks = [[0x80, 0x10ff], [0x1980, 0x19df], [0x1e00, 0x1fff], [0x2000, 0x24ff], [0x3000, 0x33ff], [0x4e00, 0x4e40], [0xac00, 0xac80], [0xf900, 0xffef], [0x10400, 0x1044f]] as const;
  const letters = blocks.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, k) => String.fromCodePoint(a + k)));
  const texts = [...letters, ...letters.map((c) => `x${c}y`)];
  o.add(A, ago(1), ...Array.from({ length: Math.ceil(texts.length / 500) }, (_, k) => user(texts.slice(k * 500, (k + 1) * 500).join(' '))));
  o.read(A);
  const inNone = (asked: string[]) => (o.index as unknown as { inNone: (words: string[], o: object) => string[] }).inNone(asked, { query: 'x' });
  assert.deepEqual(inNone(words(texts.join(' '))), []);
  // And of words that aren't there, each is; the count of a word is as FTS5 finds it.
  const other = words(letters.map((c) => `q${c}q`).join(' ')).filter((w) => o.index.search({ query: w, mode: 'exact' }).threads.length === 0);
  assert.ok(other.length > 3000, `${other.length}`);
  assert.deepEqual(inNone(other), other);
  const docsWith = (w: string) => (o.index as unknown as { docsWith: (w: string) => number }).docsWith(w);
  for (const w of words(letters.map((c) => `x${c}y`).join(' '))) assert.ok(docsWith(w) > 0, w);
  o.index.close();
});

test('exact mode finds words together in one part of a long output, and not either side of a cut', () => {
  const o = setUp();
  fs.writeFileSync(path.join(o.threadsDir, A, 'blobs', 'r.txt'), Array.from({ length: 300_000 }, (_, k) => `n${k}w`).join('\n'));
  o.add(A, ago(4), call('r'), result('r', 'x', { truncated: true, blobPath: 'r.txt' }));
  o.read(A);
  const parts = (o.index.db.prepare("SELECT z FROM rows WHERE kind = 'result' ORDER BY id").all() as { z: Uint8Array }[]).map(({ z }) => zlib.inflateRawSync(z).toString().match(/n\d+w/g)!);
  assert.ok(parts.length > 1);
  const [left, right] = [parts[0]!.at(-1)!, parts[1]![0]!];
  const found = (query: string) => o.index.search({ query, mode: 'exact' }).threads.length;
  assert.deepEqual([left, right, `${left} ${right}`, `"${left} ${right}"`, `${parts[0]![0]} ${left}`, `${right} ${parts[1]!.at(-1)}`].map(found), [1, 1, 0, 0, 1, 1]);
  o.index.close();
});

test("what the user wrote as they refused is found, and not what's written for them", () => {
  const o = setUp();
  const answer = (decision: string, message: string) => ({ type: 'approval.resolved', approvalId: 'p', decision, message });
  o.add(A, ago(4), answer('deny', 'notlikethis'), answer('deny', WROTE_INSTEAD), answer('deny', "Mike didn't answer this; he wrote you a message instead, which comes next. Read it before asking again."), answer('expired', 'Cancelled.'), answer('answered', 'answerword'));
  o.read(A);
  const found = (query: string) => o.index.search({ query, mode: 'exact' }).threads.flatMap((t) => t.hits.map((h) => h.kind));
  assert.deepEqual(['notlikethis', 'instead', 'Cancelled', 'answerword'].map(found), [['user'], [], [], []]);
  o.index.close();
});

test("search_threads says a project isn't known, rather than that nothing's in it; and looks in one that is", async () => {
  const o = setUp();
  o.index.close();
  const m = mineOf([A, B]);
  m.recs.set(A, { ...meta(A), cwd: '/tmp/1', projects: ['garden'] });
  const s = searchIn(path.dirname(o.threadsDir), m);
  // As main.ts has it: asked of whichever runner has the projects.
  (s as unknown as { deps: object }).deps = { ...(s as unknown as { deps: object }).deps, projectIds: async (q: string) => (q === 'Garden' ? ['garden'] : []) };
  try {
    s.start();
    await indexed(s);
    assert.match(await s.search('another', { query: 'mid', project: 'Garden' }), /11111111/);
    assert.doesNotMatch(await s.search('another', { query: 'mid', project: 'Garden' }), /22222222/);
    await assert.rejects(s.search('another', { query: 'mid', project: 'Gardn' }), /No one project is called Gardn/);
  } finally {
    await s.close();
  }
});

test("search_threads says a long command and what it printed are left out, as neither can be checked", () => {
  const o = setUp([call('r', `${big}\n[truncated]`), result('r', 'printed')]);
  assert.equal(ends(o, 'printed'), 'A match may be missing from 2 commands or outputs left out as the command was too long to check for secrets (in 11111111).');
  assert.deepEqual([o.proof().lost, o.proof().withheld], [0, 2]);
  o.index.close();
});

test("an event the check for secrets fails on is left out, and that's said", () => {
  const o = setUp([user('checkfails'), user('fine')]);
  assert.equal(ends(o, 'checkfails'), 'A match may be missing from 1 event left out as the check for secrets failed (in 11111111).');
  assert.equal(ends(o, 'fine'), 'Every thread here is indexed, but some have output left out.');
  assert.equal(o.index.search({ query: 'fine' }).threads.length, 1);
  assert.deepEqual([o.proof().lost, o.proof().withheld], [0, 1]);
  o.index.close();
});

test('the index built again: what it kept of an event is still noted as not whole, and one it could not put back is too', () => {
  const o = setUp([call('r'), result('r', 'start', { truncated: true, blobPath: 'r.txt' }), user('kept')]);
  const lost = () => o.index.search({ query: 'nowhere' }).lost;
  const was = [{ threadId: A, why: 'blob', n: 1 }];
  assert.deepEqual(lost(), was);
  // The rows of A kept as they were, but one of 'mid' that won't inflate; its file there now, which isn't read.
  const again = (more = '') => o.reopen(`UPDATE rows SET vm = 1; UPDATE meta SET value = 'old' WHERE key = 'format';`, more);
  fs.writeFileSync(path.join(o.threadsDir, A, 'blobs', 'r.txt'), 'start and end');
  again();
  // And again before A is read.
  again(`UPDATE kept_text SET bad = 1 WHERE id = '${A}' AND seq = 2`);
  assert.equal(lost(), undefined);
  o.read(A);
  assert.deepEqual(lost(), [...was, { threadId: A, why: 'check', n: 1 }]);
  o.read(B);
  o.reopen();
  assert.equal((o.index.db.prepare('SELECT count(*) AS n FROM kept_lost').get() as { n: number }).n, 0);
  assert.equal(lost()?.length, 2);
  o.index.close();
});

test("what an older runner's index takes out goes from the notes of what isn't whole at the next start, and only this runner's threads are counted", () => {
  const lossy = (r: string) => [call(r), result(r, 'start', { truncated: true, blobPath: 'r.txt' })];
  const o = setUp([...lossy('r'), ...lossy('s'), ...Array.from({ length: 201 }, (_, k) => call(`q${k}`)), result('q0', 'late'), { type: 'turn.completed', turnId: 't' }]);
  o.add(B, ago(4), ...lossy('t'));
  o.read(B);
  assert.deepEqual([o.proof().lost, o.proof([A]).lost, o.proof([B]).lost], [5, 4, 1]);
  // It cuts one of A's results and the calls that had no row, and drops B: its notes stay, as it knows nothing of them.
  const notes = o.index.db.prepare('SELECT id, ts FROM lost').all() as { id: number; ts: number }[];
  o.cuts.set(A, [{ from: 7, to: 300 }]);
  o.read(A);
  o.index.drop(B);
  o.seqs.delete(B);
  assert.equal(o.proof().lost, 1);
  for (const { id, ts } of notes) o.index.db.prepare('INSERT OR REPLACE INTO lost VALUES (?, ?)').run(id, ts);
  assert.equal(o.proof().lost, 4);
  o.reopen();
  assert.equal(o.proof().lost, 1);
  assert.deepEqual(o.index.search({ query: 'nowhere' }).lost, [{ threadId: A, why: 'blob', n: 1 }]);
  o.index.close();
});

test('search_threads says a tool call is still running, when nothing was found, until its turn ends', () => {
  const o = setUp();
  o.add(A, ago(4), user('here'), call('r', 'zebra'));
  o.read(A);
  const open = 'A match may be missing from tool calls still running in 1 thread (in 11111111).';
  for (const more of [{}, { only: [A] }, { since: ago(4) }, { since: ago(4.5), until: ago(3.5) }]) assert.equal(ends(o, 'zebra', more), open);
  for (const more of [{ only: [A] }, {}]) assert.equal(ends(o, 'here', more), 'Every thread here is indexed, but some have tools still running.');
  // Not from the dates asked for.
  assert.equal(ends(o, 'zebra', { since: ago(3) }), 'Every thread here is indexed.');
  for (const more of [{ only: [B] }, { exclude: [A] }, { until: ago(4) }, { since: ago(7), until: ago(5.5) }]) assert.equal(ends(o, 'zebra', more), 'Every thread here is indexed.');
  // Another begun, or something written by it, with the clock set back.
  o.add(A, ago(9), call('s'));
  o.read(A);
  assert.equal(ends(o, 'zebra', { until: ago(8.5) }), open);
  o.add(A, ago(11), diff('s'));
  o.read(A);
  assert.equal(ends(o, 'zebra', { until: ago(10.5) }), open);
  // Read by an older runner since: from when isn't known.
  o.index.db.exec('UPDATE threads SET open_ts = NULL, open_to = NULL');
  assert.equal(ends(o, 'zebra', { until: ago(11.5) }), open);
  assert.equal(ends(o, 'zebra', { since: ago(1) }), open);
  o.add(A, ago(4), { type: 'turn.completed', turnId: 't' });
  o.read(A);
  assert.equal(ends(o, 'nowhere'), 'Every thread here is indexed.');
  o.index.close();
});

test("a search says which of the threads it was to look in aren't indexed as they are on disk", () => {
  const o = setUp();
  const behind = (more: object = {}) => o.index.search({ query: 'mid', all: [{ id: A, cuts: [] }, { id: B, cuts: [] }, { id: '3' }], ...more }).behind;
  assert.equal(behind(), undefined);
  o.add('3', ago(4), user('x'));
  assert.deepEqual(behind(), ['3']);
  o.add(A, ago(4), user('x'));
  assert.deepEqual(behind(), [A, '3']);
  assert.deepEqual(behind({ exclude: [A] }), ['3']);
  o.read(A);
  o.read('3');
  // Something put back since (taken out, nothing's missing for it); unless its record can't be read, and that isn't known.
  assert.equal(behind({ all: [{ id: A, cuts: [{ from: 1, to: 1 }] }] }), undefined);
  o.index.catchUp(A, [{ from: 1, to: 1 }]);
  assert.deepEqual([behind({ all: [{ id: A, cuts: [] }] }), behind({ all: [{ id: A }] })], [[A], undefined]);
  // Written over since, or another file: any of it may be other than it was.
  const { mtimeMs } = fs.statSync(o.file('3'));
  fs.utimesSync(o.file('3'), 1, 1);
  assert.deepEqual(behind({ since: ago(1) }), [A, '3']);
  fs.utimesSync(o.file('3'), mtimeMs / 1000, mtimeMs / 1000);
  // Changed in what was read, and longer: not only what's new is of other dates.
  const was = fs.readFileSync(o.file(B), 'utf8');
  fs.writeFileSync(o.file(B), was.replace('mid', 'dim'));
  o.add(B, ago(4), user('x'));
  assert.deepEqual(behind({ all: [{ id: B, cuts: [] }], since: ago(1) }), [B]);
  // One more taken out: still nothing missing.
  assert.equal(behind({ all: [{ id: A, cuts: [{ from: 1, to: 1 }, { from: 3, to: 3 }] }] }), undefined);
  // Gone: nothing of it's to be read. There and not to be looked at: not known.
  fs.rmSync(o.file(B));
  assert.equal(behind({ all: [{ id: B, cuts: [] }] }), undefined);
  fs.symlinkSync('events.ndjson', o.file(B));
  assert.deepEqual(behind({ all: [{ id: B, cuts: [] }] }), [B]);
  // No time left to look.
  const late = o.index.search({ query: 'mid', all: [{ id: A, cuts: [] }], deadline: Date.now() - 1000 });
  assert.equal(late.unlooked, true);
  assert.match(formatSearch({ threads: [], words: [], unlooked: true }, { query: 'x', mode: 'ranked', thread: () => undefined, scrub: (t) => t }), /There wasn't time to check that every thread is indexed, so a match may be missing\. Only this/);
  o.index.close();
});

test("a search says a thread is behind only for the dates asked for, and apart when it's only by the last few seconds", () => {
  const o = setUp();
  const ask = (more: object = {}) => {
    const { behind, recent } = o.index.search({ query: 'mid', all: [{ id: A, cuts: [] }, { id: B, cuts: [] }], ...more });
    return [behind?.map((x) => x[0]), recent?.map((x) => x[0])];
  };
  o.add(A, ago(4), user('x'));
  o.add(A, ago(2), user('y'));
  o.add(B, NOW - 5000, user('z'));
  assert.deepEqual(ask(), [['1'], ['2']]);
  assert.deepEqual(ask({ since: ago(2) }), [['1'], ['2']]);
  assert.deepEqual(ask({ since: ago(1.9) }), [undefined, ['2']]);
  assert.deepEqual(ask({ until: ago(3) }), [['1'], undefined]);
  assert.deepEqual(ask({ until: ago(4) }), [undefined, undefined]);
  // Too much to look at all of, or a time that can't be read: of any.
  o.add(A, ago(2), user('x'.repeat(300_000)));
  assert.deepEqual(ask({ since: ago(1) }), [['1'], ['2']]);
  o.read(A);
  o.add(A, ago(2), user('a'), { type: 'user.message', text: 'b', ts: 'no time' });
  assert.deepEqual(ask({ since: ago(1) }), [['1'], ['2']]);
  o.index.close();
});

test("a search is of one moment: what's read in meanwhile is neither found nor passed over", () => {
  const o = setUp();
  o.add(A, NOW, user('meanwhile'));
  let n = 0;
  const query = new ArchiveIndex({ dbFile: path.join(path.dirname(o.threadsDir), 'index.db'), threadsDir: o.threadsDir, scrub: (t) => t, readOnly: true, clock: () => (n++ || o.read(A), NOW) });
  const a = query.search({ query: 'meanwhile', mode: 'exact', all: [{ id: A, cuts: [] }] });
  assert.deepEqual([a.threads.length, a.recent], [0, [A]]);
  assert.equal(query.search({ query: 'meanwhile', mode: 'exact' }).threads.length, 1);
  query.close();
  o.index.close();
});

test("whether a search found anything is what it may show: what's missing is said when all it found is hidden, and on a further page isn't said again", () => {
  const a = { threads: [{ threadId: A, cursor: '1', hits: [{ seq: 1, ts: NOW, kind: 'user', snippet: 'x', cursor: 'c' }] }], words: ['x'], lost: [{ threadId: B, why: 'blob' as const, n: 1 }] };
  for (const mode of ['ranked', 'exact'] as const) {
    const say = ({ a: own = {}, ...more }: { a?: object; [k: string]: unknown }) => formatSearch({ ...a, ...own }, { query: 'x', mode, thread: (id) => meta(id), scrub: (t) => t, ...more });
    assert.match(say({}), /Every thread here is indexed, but some have text indexed only in part\./);
    assert.match(say({ thread: (id: string) => (id === B ? meta(B) : undefined) }), /A match may be missing from 1 long output of which only the start was kept \(in 22222222\)/);
    assert.match(say({ thread: (id: string) => (id === B ? meta(B) : undefined), further: true }), /but some have text/);
    // Of a thread that's shown: told of where every event was asked for.
    assert.match(say({ thread: (id: string) => (id === A ? meta(A) : undefined), a: { lost: [{ threadId: A, why: 'blob', n: 1 }] } }), mode === 'exact' ? /A match may be missing from 1 long output/ : /but some have text/);
    // Nor any of a thread that isn't to be told of.
    assert.match(say({ thread: () => undefined }), /Every thread here is indexed\./);
  }
  const behind = (hidden: (id: string) => boolean) => formatSearch({ threads: [], words: [], behind: [A, B] }, { query: 'x', mode: 'exact', failing: new Set([B]), hidden, thread: (id) => (id === A ? meta(A) : undefined), scrub: (t) => t });
  assert.match(behind(() => false), /1 thread is still being indexed \(11111111\), so a match may be missing\. 1 thread couldn't be indexed and will be tried again\./);
  assert.match(behind((id) => id === B), /\(11111111\), so a match may be missing\. Only/);
  assert.match(behind(() => true), /Every thread here is indexed\./);
});

// ---- this computer's own search, as an agent has it: the runner's side, with its workers

const C = '33333333-cccc-4000-8000-000000000003';
const src = new URL('../../src/', import.meta.url).href;
// A runner's search over a data folder. Its threads are `recs`; `stuck`, those whose record can't be read; `secret`, private ones.
type Mine = { recs: Map<string, IndexedThread>; stuck: Set<string>; secret: Set<string>; asked: string[]; known: KnownValues };
function searchIn(home: string, m: Mine): ArchiveSearch {
  // Its workers' check for secrets fails on some text.
  const script = path.join(home, 'worker.mjs');
  if (!fs.existsSync(script)) fs.writeFileSync(script, `const { KnownValues } = await import('${src}secret-values.ts');\nconst mask = KnownValues.prototype.mask;\nKnownValues.prototype.mask = function (t) {\n  if (t.includes('checkfails')) throw new Error('the check');\n  return mask.call(this, t);\n};\nawait import('${src}archive-worker.ts');\n`);
  return new ArchiveSearch({
    home,
    log: nullLogger,
    on: () => true,
    known: m.known,
    scrub: (t) => t,
    threads: () => [...m.recs.values()],
    thread: (id) => m.recs.get(id),
    ids: () => [...m.recs.keys()],
    stuck: () => [...m.stuck],
    projectIds: (q) => (/^p/.test(q) ? [q] : []),
    isPrivate: (id) => (m.asked.push(id), m.secret.has(id) ? true : m.stuck.has(id) ? undefined : false),
    script: new URL(`file://${script}`),
  });
}
const mineOf = (ids: string[]): Mine => ({ recs: new Map(ids.map((id) => [id, { ...meta(id), cwd: `/tmp/${id[0]}` }])), stuck: new Set(), secret: new Set(), asked: [], known: new KnownValues({ env: {}, folders: false }) });
const flush = (s: ArchiveSearch) => (s as unknown as { flush: () => Promise<void> }).flush();
// One held, as the runner's tick tries it again.
const tried = (s: ArchiveSearch, id: string) => ((s as unknown as { mark: (id: string) => void }).mark(id), flush(s));
const heard = (s: ArchiveSearch, id: string) => {
  s.notify({ method: 'thread.updated', params: { thread: { id } } });
  s.notify({ method: 'thread.event', params: { threadId: id, event: { type: 'user.message', seq: 1 } } });
};
// What its answer says at the end; none of it found.
async function endOf(s: ArchiveSearch, query: string, more: object = {}): Promise<string> {
  const said = await s.search('another', { query, mode: 'exact', ...more });
  assert.match(said, /^Nothing matches/);
  return said.split('\n').at(-1)!.replace(/ Only this computer's.*/, '');
}
async function until(f: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await f().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(what);
}
const indexed = async (s: ArchiveSearch) => {
  let said = '';
  await until(async () => /thread here is indexed/.test((said = await s.search('another', { query: 'nowhere' }))), 'all indexed').catch((e) => assert.fail(`${e} ${said}`));
};
const ALL = 'Every thread here is indexed.';
const one = (id: string) => `1 thread is still being indexed (${id.slice(0, 8)}), so a match may be missing.`;

test("search_threads says a thread that's in the index has newer text on disk, whyever it isn't read: not sent yet, its folder not to be read, its record not to be, or let go of by a runner that's draining", async () => {
  const o = setUp();
  o.index.close();
  const m = mineOf([A, B]);
  let shut = '';
  m.known.folderRead = (cwd) => cwd !== shut;
  const s = searchIn(path.dirname(o.threadsDir), m);
  try {
    s.start();
    await indexed(s);
    // Heard of by nobody yet, as in the seconds before it's sent.
    o.add(A, ago(1), user('unheard'));
    assert.equal(await endOf(s, 'unheard'), one(A));
    assert.equal(await endOf(s, 'unheard', { folder: '/tmp/1' }), one(A));
    assert.equal(await endOf(s, 'unheard', { folder: '/tmp/2' }), ALL);
    heard(s, A);
    await flush(s);
    await indexed(s);
    // Held.
    shut = '/tmp/1';
    o.add(A, ago(1), user('heldword'));
    heard(s, A);
    await flush(s);
    assert.equal(await endOf(s, 'heldword'), one(A));
    shut = '';
    await tried(s, A);
    await indexed(s);
    // Its record not to be read: it may be of any folder, and nothing says it isn't private, so it isn't named.
    m.recs.delete(B);
    m.stuck.add(B);
    // Indexed or not, what's in it can't be shown.
    for (const [w, more] of [['mid', { folder: '/tmp/1' }], ['nowhere', {}]] as const) assert.match(await s.search('another', { query: w, mode: 'exact', ...more }), /\n1 thread's record can't be read now, so nothing in it is shown\. Only this/);
    m.stuck.delete(B);
    m.recs.set(B, { ...meta(B), cwd: '/tmp/2' });
    heard(s, B);
    await flush(s);
    await indexed(s);
    // Handed over, and its threads let go of: the next runner may not have read it yet.
    await s.stopWriting();
    m.recs.clear();
    o.add(A, ago(1), user('drained'));
    m.asked.length = 0;
    assert.equal(await endOf(s, 'drained'), one(A));
    // One whose record can't be read is asked about when it's found.
    m.stuck.add(B);
    assert.match(await s.search('another', { query: 'mid', mode: 'exact' }), /\n1 thread is still being indexed \(11111111\), so a match may be missing\. 1 thread's record can't be read now, so nothing in it is shown\./);
    m.stuck.clear();
    m.asked.length = 0;
    assert.equal(await endOf(s, 'drained'), one(A));
    // None of them asked about but what's shown: each is a record read from disk.
    assert.ok(m.asked.every((id) => id === A) && m.asked.length <= 3, m.asked.join());
  } finally {
    await s.close();
  }
});

test("search_threads, of a runner that's draining: a record that couldn't be read when it handed over is said, however long ago it was written", async () => {
  const o = setUp();
  o.index.close();
  const home = path.dirname(o.threadsDir);
  const m = mineOf([A, B]);
  const s = searchIn(home, m);
  const deps = (s as unknown as { deps: Record<string, unknown> }).deps;
  const file = path.join(o.threadsDir, B, 'thread.json');
  const longAgo = () => (s as unknown as { freshAt: number }).freshAt = Date.now() + 60_000;
  try {
    s.start();
    await indexed(s);
    fs.writeFileSync(file, '{');
    m.recs.delete(B);
    m.stuck.add(B);
    await s.stopWriting();
    // It has none of them now, nor asks after them.
    m.recs.clear();
    deps.stuck = () => [];
    deps.record = (id: string) => (id === B && !m.stuck.has(B) ? meta(B) : undefined);
    longAgo();
    for (const more of [{}, { folder: '/tmp/2' }]) assert.match(await endOf(s, 'nowhere', more), /1 thread's record can't be read now/);
    // It can be again.
    m.stuck.clear();
    longAgo();
    assert.match(await s.search('another', { query: 'mid', mode: 'exact' }), /^Events holding[^]*22222222/);
    assert.doesNotMatch(await s.search('another', { query: 'nowhere', mode: 'exact' }), /can't be read now/);
  } finally {
    await s.close();
  }
});

test("search_threads reads in what was just said first, and names a thread that's only seconds behind when it isn't being read", async () => {
  const o = setUp();
  o.index.close();
  const m = mineOf([A, B]);
  let shut = '';
  m.known.folderRead = (cwd) => cwd !== shut;
  const s = searchIn(path.dirname(o.threadsDir), m);
  try {
    s.start();
    await indexed(s);
    o.add(A, Date.now(), user('justsaid'));
    heard(s, A);
    assert.match(await s.search('another', { query: 'justsaid', mode: 'exact' }), /^Events holding/);
    // Not heard of: only late.
    o.add(A, Date.now(), user('unheard'));
    assert.equal(await endOf(s, 'unheard'), ALL);
    heard(s, A);
    await flush(s);
    shut = '/tmp/1';
    o.add(A, Date.now(), user('shutword'));
    heard(s, A);
    assert.equal(await endOf(s, 'shutword'), one(A));
  } finally {
    await s.close();
  }
});

test("searches that come together read what's new in once between them, for a moment at most, and not at all once that's over", async () => {
  const o = setUp();
  o.index.close();
  const ids = Array.from({ length: 30 }, (_, k) => `${String(k).padStart(8, '0')}${A.slice(8)}`);
  for (const id of ids) o.add(id, ago(1), user('first'));
  const m = mineOf(ids);
  const s = searchIn(path.dirname(o.threadsDir), m);
  type Call = { kind: string; threadId: string; by?: number; cuts?: Cut[]; maxMs?: number };
  const side = (s as unknown as { index: { call: (ask: Call, ms: number) => Promise<unknown> } }).index;
  const call = side.call.bind(side);
  const reads: [Call, number, number][] = [];
  side.call = (ask, ms) => (ask.kind === 'catchUp' && reads.push([ask, ms, Date.now()]), call(ask, ms));
  const settled = m.known.settled.bind(m.known);
  try {
    s.start();
    await indexed(s);
    const ask = async (word: string) => {
      for (const id of ids) (o.add(id, Date.now(), user(word)), heard(s, id));
      reads.length = 0;
      return Promise.all(Array.from({ length: 8 }, () => s.search('another', { query: word, mode: 'exact' })));
    };
    for (const x of await ask('together')) assert.match(x, /^Events holding/);
    assert.equal(reads.length, 20);
    // One time for them all, and a limit no big output runs past.
    for (const [r, ms, at] of reads) assert.ok(r.by === reads[0]![0].by && r.by! <= at + 300 && ms === 30_000, JSON.stringify([r, ms, at]));
    // The secrets files slow to be read: the searches don't wait for them, and nothing's read in for them later.
    let open = () => {};
    const shut = new Promise<void>((r) => (open = r));
    m.known.settled = async (ms) => (await shut, settled(ms));
    await ask('slowly');
    open();
    await until(async () => !(s as unknown as { taken: Set<string> }).taken.size, 'flushed');
    assert.equal(reads.length, 0);
    await until(async () => (await s.search('another', { query: 'slowly', mode: 'exact' })).startsWith('Events'), 'read in as any other');
    m.known.settled = settled;
    // Its time over as its turn comes: not begun, but read in soon after. read_thread's always gets a slice.
    const cuts: Cut[] = [];
    o.add(ids[0]!, ago(1), user('overdue'));
    assert.deepEqual(await call({ kind: 'catchUp', threadId: ids[0]!, cuts, by: Date.now() - 1 }, 5000), { done: false });
    await until(async () => (await s.search('another', { query: 'overdue', mode: 'exact' })).startsWith('Events'), 'read in after');
    o.add(ids[0]!, ago(1), user('opened'));
    assert.deepEqual(await call({ kind: 'catchUp', threadId: ids[0]!, cuts, maxMs: 0 }, 5000), { done: true });
  } finally {
    await s.close();
  }
});

test("what's read in for searches doesn't keep a look for a new secret value waiting till it's all done", async () => {
  const o = setUp();
  o.index.close();
  const home = path.dirname(o.threadsDir);
  // Its worker says how many reads there had been at each step of a look.
  const steps = path.join(home, 'steps');
  fs.writeFileSync(steps, '');
  fs.writeFileSync(path.join(home, 'worker.mjs'), `import fs from 'node:fs';
const [{ Looks }, { ArchiveIndex }] = [await import('${src}archive-looks.ts'), await import('${src}archive-index.ts')];
let reads = 0;
const { catchUp } = ArchiveIndex.prototype;
ArchiveIndex.prototype.catchUp = function (...a) {
  if (a[0].startsWith('2')) reads++;
  for (const end = performance.now() + 1; performance.now() < end; );
  return catchUp.apply(this, a);
};
const { setTimeout: wait } = globalThis;
globalThis.setTimeout = (f, ms) => (fs.appendFileSync(${JSON.stringify(steps)}, 'rest' + reads + ' '), wait(f, ms));
const { step } = Looks.prototype;
Looks.prototype.step = function (...a) {
  fs.appendFileSync(${JSON.stringify(steps)}, reads + ' ');
  for (const end = performance.now() + 5; performance.now() < end; );
  return step.apply(this, a);
};
await import('${src}archive-worker.ts');
`);
  const s = searchIn(home, mineOf([A, B]));
  const side = (s as unknown as { index: { call: (ask: object, ms: number) => Promise<unknown>; sendValues: (values: string[], key: string) => void } }).index;
  try {
    s.start();
    await indexed(s);
    // Convex may hold all of A.
    const db = new DatabaseSync(s.dbFile);
    db.exec(`UPDATE threads SET sent = seq, cov = 0 WHERE id = '${A}'`);
    db.close();
    fs.writeFileSync(steps, '');
    const reads = Array.from({ length: 300 }, () => side.call({ kind: 'catchUp', threadId: B, cuts: [], by: Date.now() + 60_000 }, 60_000));
    side.sendValues(['a-new-secret-value'], 'new');
    await Promise.all(reads);
    const done = () => fs.readFileSync(steps, 'utf8').split(' ');
    await until(async () => done().some((x) => /^\d/.test(x)), 'looked');
    const from = done().findIndex((x) => /^\d/.test(x));
    assert.ok(Number(done()[from]) < 100, done().join());
    // Nor does it rest after the look while they wait.
    const most = Math.max(...done().map((x) => Number(x.replace('rest', ''))));
    assert.ok(!done().slice(from).some((x) => x.startsWith('rest') && Number(x.slice(4)) < Math.min(most, 250)), done().join());
  } finally {
    await s.close();
  }
});

test("a search's read is answered once its time is over, though read_thread's go first", async () => {
  const o = setUp();
  o.index.close();
  const home = path.dirname(o.threadsDir);
  // Its worker never gets to the end of A.
  fs.writeFileSync(path.join(home, 'worker.mjs'), `const { ArchiveIndex } = await import('${src}archive-index.ts');
const { catchUp } = ArchiveIndex.prototype;
ArchiveIndex.prototype.catchUp = function (...a) {
  return a[2] === 100 && a[0].startsWith('1') ? { done: false, events: 0 } : catchUp.apply(this, a);
};
await import('${src}archive-worker.ts');
`);
  const s = searchIn(home, mineOf([A, B]));
  const side = (s as unknown as { index: { call: (ask: object, ms: number) => Promise<unknown> } }).index;
  try {
    s.start();
    await indexed(s);
    let over = false;
    const long = side.call({ kind: 'catchUp', threadId: A, cuts: [], maxMs: 3000 }, 60_000).then(() => (over = true));
    assert.deepEqual(await side.call({ kind: 'catchUp', threadId: B, cuts: [], by: Date.now() + 100 }, 60_000), { done: false });
    assert.equal(over, false);
    await long;
  } finally {
    await s.close();
  }
});

test("search_threads, of a runner that's draining: threads started, moved, cut or made private since are as they are now, one that can't be read is said, and one that's gone isn't", async () => {
  const o = setUp();
  o.index.close();
  const m = mineOf([A, B]);
  const disk = new Map<string, IndexedThread | 'private' | 'broken'>();
  const gone = new Set<string>();
  const s = searchIn(path.dirname(o.threadsDir), m);
  const deps = (s as unknown as { deps: Record<string, unknown> }).deps;
  const put = (id: string, rec: IndexedThread | 'private' | 'broken') => {
    disk.set(id, rec);
    fs.writeFileSync(path.join(o.threadsDir, id, 'thread.json'), '{}');
  };
  try {
    s.start();
    await indexed(s);
    await s.stopWriting();
    for (const [id, t] of m.recs) put(id, t);
    m.recs.clear();
    deps.isPrivate = (id: string) => ((r) => (r === undefined || r === 'broken' ? undefined : r === 'private'))(disk.get(id));
    deps.record = (id: string) => ((r) => (typeof r === 'object' ? r : undefined))(disk.get(id));
    deps.gone = (id: string) => gone.has(id);
    // Read in by the runner that took over, or not yet.
    o.add(C, ago(2), user('begunsince'));
    put(C, { ...meta(C), cwd: '/tmp/3' });
    assert.match(await s.range(C, { fromSeq: 1 }), /Events 1 to/);
    assert.equal(await endOf(s, 'begunsince'), one(C));
    assert.equal(await endOf(s, 'begunsince', { folder: '/tmp/3' }), one(C));
    assert.equal(await endOf(s, 'begunsince', { folder: '/tmp/1' }), ALL);
    const writer = new ArchiveIndex({ dbFile: s.dbFile, threadsDir: o.threadsDir, scrub: (t) => t, holdMs: 0 });
    writer.noteValues([]);
    while (!writer.catchUp(C, [], 1000).done);
    writer.close();
    assert.match(await s.search('another', { query: 'begunsince', mode: 'exact' }), /^Events holding[^]*33333333/);
    assert.match(await s.range(C, { fromSeq: 1 }), /begunsince/);
    // Moved to another folder.
    put(C, { ...meta(C), cwd: '/tmp/4' });
    assert.match(await s.search('another', { query: 'begunsince', mode: 'exact', folder: '/tmp/4' }), /33333333/);
    assert.equal(await endOf(s, 'begunsince', { folder: '/tmp/3' }), ALL);
    // Its record not to be read: said, till it can be.
    put(C, 'broken');
    const broken = "1 thread's record can't be read now, so nothing in it is shown.";
    for (const w of ['begunsince', 'nowhere']) assert.equal(await endOf(s, w), broken);
    disk.set(C, { ...meta(C), cwd: '/tmp/4' });
    // However long ago it was written.
    (s as unknown as { freshAt: number }).freshAt = Date.now() + 60_000;
    assert.match(await s.search('another', { query: 'begunsince', mode: 'exact' }), /33333333/);
    (s as unknown as { freshAt: number }).freshAt = 0;
    // Moved to another computer, or deleted: nothing of it, though its record's still there.
    gone.add(C);
    o.add(C, ago(2), user('begunsince'));
    for (const again of [false, true]) {
      // Its record read again before the search, or not.
      (s as unknown as { freshAt: number }).freshAt = again ? 0 : Date.now() + 3_600_000;
      assert.equal(await endOf(s, 'begunsince'), ALL);
      await assert.rejects(s.range(C, { fromSeq: 1 }));
    }
    put(C, 'broken');
    deps.ids = () => [C];
    assert.equal(await endOf(s, 'begunsince'), ALL);
    deps.ids = () => [];
    gone.clear();
    put(C, 'private');
    assert.equal(await endOf(s, 'begunsince'), ALL);
    disk.delete(B);
    fs.rmSync(path.join(o.threadsDir, B), { recursive: true });
    assert.doesNotMatch(await s.search('another', { query: 'mid', mode: 'exact' }), /22222222|can't be read/);
  } finally {
    await s.close();
  }
});

test("search_threads says what isn't whole on the first page that shows nothing, not on a further one", async () => {
  const o = setUp([call('r'), result('r', 'start', { truncated: true })]);
  o.index.close();
  const s = searchIn(path.dirname(o.threadsDir), mineOf([A, B]));
  try {
    s.start();
    await until(async () => (await endOf(s, 'nowhere')) === 'A match may be missing from 1 event cut short as it was written (in 11111111).', 'all indexed');
    const cursor = /with cursor "([^"]+)"/.exec(await s.search('another', { query: 'mid', mode: 'exact', limit: 1 }))![1]!;
    assert.equal(await endOf(s, 'nowhere', { cursor }), 'Every thread here is indexed, but some have text indexed only in part.');
  } finally {
    await s.close();
  }
});

test("search_threads says a thread couldn't be indexed when only some were asked for, and nothing of a private one", async () => {
  const o = setUp();
  o.index.close();
  fs.mkdirSync(o.file(C), { recursive: true });
  const m = mineOf([A, B, C]);
  const s = searchIn(path.dirname(o.threadsDir), m);
  try {
    s.start();
    const failed = "1 thread couldn't be indexed (33333333) and will be tried again.";
    await until(async () => (await endOf(s, 'nowhere')) === failed, 'failed');
    assert.equal(await endOf(s, 'nowhere', { folder: '/tmp/3' }), failed);
    assert.equal(await endOf(s, 'nowhere', { folder: '/tmp/1' }), ALL);
    // Its file gone since: the index still has it to try again.
    fs.rmdirSync(o.file(C));
    assert.equal(await endOf(s, 'nowhere', { folder: '/tmp/3' }), failed);
    m.secret.add(C);
    assert.equal(await endOf(s, 'nowhere'), ALL);
    assert.ok(!('failing' in s.status()!));
  } finally {
    await s.close();
  }
});

// Words said every way there is, in threads whose folder or record can't be
// read, or that a draining runner let go of, with the index built again, an
// older runner's in between, and things taken out: each is found,
// or the answer says why not, of that thread and of that kind of loss.
for (const seed of (process.env.LOCAL ?? '1,2,3,4').split(',').map(Number))
  test(`search_threads at random: every word said is found, or the answer says what it's missing from (${seed})`, async () => {
    let x = seed * 2654435761;
    const rnd = () => ((x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) | 0), ((x ^ (x >>> 13)) >>> 0) / 2 ** 32);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const o = setUp();
    o.index.close();
    const home = path.dirname(o.threadsDir);
    fs.mkdirSync(path.join(home, 'archive-search'));
    const dbFile = path.join(home, 'archive-search', 'index.db');
    const ids = [A, B, C];
    o.add(C, ago(9), user('first'));
    const secret = new Set<string>();
    // Every other time, more threads than an answer asks about have something left out, or lost.
    const crowd = seed % 2 ? Array.from({ length: 130 }, (_, k) => `f${String(k).padStart(7, '0')}${A.slice(8)}`) : [];
    crowd.forEach((id, k) => o.add(id, ago(9), user('first'), ...(k % 3 ? [call('r', 'printenv'), result('r', 'x')] : [call('r'), result('r', 'x', { truncated: true })])));
    // `why`: what the answer says of a word that's indexed as far as it will be; `from`: the seqs it was said with.
    type Word = { id: string; ts: number; why?: RegExp; from: number; to: number };
    const words = new Map<string, Word>();
    const cuts: { id: string; from: number; to: number }[] = [];
    // Those said as it's said: the index may be seconds behind, and that isn't.
    const recent: { id: string; ts: number; from: number }[] = [];
    const log: string[] = [];
    let [found, covered, n] = [0, 0, 0];
    const kinds = new Set<string>();
    const say = (id: string) => {
      let ts = ago(12 * rnd());
      const from = o.seqs.get(id)! + 1;
      const w = (why?: RegExp) => (words.set(`w${n}x`, { id, ts, from, to: Infinity, ...(why ? { why } : {}) }), `w${n++}x`);
      const r = `r${n++}`;
      let ends = false;
      const long = (after: string) => `${'z '.repeat(8192)}${after}`;
      const how = pick(['words', 'words', 'words', 'tool', 'blob', 'gone', 'solid', 'cut', 'action', 'input', 'heredoc', 'fails', 'open', 'ended', 'many', 'deep', 'huge', 'sooner', 'job', 'another job', 'env', 'stray', 'broken', 'parts', 'refused', 'late secret', 'torn', 'just now']);
      if (how === 'just now') (ts = Date.now()), recent.push({ id, ts, from });
      const blob = (text: string) => fs.writeFileSync(path.join(o.threadsDir, id, 'blobs', `${r}.txt`), text);
      // What it was cut to leaves no word of the rest on disk at all.
      const evs: Record<string, () => object[]> = {
        words: () => [user(w())],
        tool: () => [call(r, w()), result(r, w())],
        blob: () => {
          const [start, rest] = [w(), w()];
          blob(`${start} and ${rest}`);
          return [call(r), result(r, start, { truncated: true, blobPath: `${r}.txt` })];
        },
        gone: () => (w(/long outputs? of which only the start/), [call(r), result(r, w(), { truncated: true, blobPath: `${r}.txt` })]),
        solid: () => {
          blob(`${'k'.repeat(5 * 1024 * 1024)} ${w(/too long to index whole/)}`);
          return [call(r), result(r, 'start', { truncated: true, blobPath: `${r}.txt` })];
        },
        cut: () => (w(/cut short/), [call(r), result(r, w(), { truncated: true })]),
        action: () => (w(/cut short/), [{ type: 'action.run', command: w(), output: 'some', truncated: true, exitCode: 0 }]),
        input: () => (w(/cut short/), [{ ...call(r), name: 'Write', input: { content: `${long('').slice(0, 16_384)}\n[truncated]` } }, result(r, w())]),
        heredoc: () => [call(r, long(w(/too long to check/))), result(r, w(/too long to check/))],
        fails: () => [user(`checkfails ${w(/check for secrets failed/)}`)],
        open: () => [call(r, w(/tool calls still running|over 200 were open/))],
        ended: () => [ended],
        deep: () => [{ ...call(r), input: Array.from({ length: 20 }).reduce<object>((v) => ({ in: [v] }), { at: w() }) as Record<string, unknown> }, result(r, 'done')],
        huge: () => [{ ...call(r), name: 'Write', input: { parts: [...Array.from({ length: 300 }, () => long('').slice(0, 16_000)), w(/too long to index whole/)] } }, result(r, w())],
        sooner: () => [{ ...call(r), name: 'Write', input: truncateInput({ content: `${'z '.repeat(8000)}${aKey}${w(/cut short/)}` }) }, result(r, w())],
        job: () => [
          { ...call(r), input: { command: 'make', run_in_background: true } },
          result(r, `Command running in background with ID: ${r}`),
          { ...call(`${r}b`), name: 'BashOutput', input: { bash_id: r } },
          result(`${r}b`, w()),
        ],
        'another job': () => [{ ...call(r), name: pick(['BashOutput', 'write_stdin']), input: pick([{ bash_id: r }, { session_id: 7 }]) }, result(r, w(/of an earlier command left out/))],
        env: () => [call(r, `cat .env ${w(/may hold secrets/)}`), result(r, w(/may hold secrets/))],
        stray: () => [result(r, w(/couldn't be matched up/))],
        broken: () => (fs.appendFileSync(o.file(id), `{"seq":${o.seqs.get(id)! + 1},"text":"${w(/couldn't be read/)}\n`), [user('after')]),
        // Long enough to be cut in parts, with a word in the first and one in the last.
        parts: () => {
          const [start, rest] = [w(), w()];
          blob(`${start} ${'z '.repeat(1_200_000)}${rest}`);
          return [call(r), result(r, 'start', { truncated: true, blobPath: `${r}.txt` })];
        },
        // A change of one file, then of a secret one, before its turn ends or after.
        'late secret': () => {
          const change = (more: object) => ({ ...diff(r), hunks: [{ lines: [`+${w(/may hold secrets/)}`] }], ...more });
          return [call(r, w(/may hold secrets/)), change({}), ...(rnd() < 0.5 ? ((ends = true), [ended]) : []), change({ path: '/tmp/x/.env' })];
        },
        // Two lines with no seq, one after the other.
        torn: () => (fs.appendFileSync(o.file(id), `"text":"${w(/couldn't be read/)}\n${rnd() < 0.5 ? `{"type":"user.message","text":"${w(/couldn't be read/)}"}` : 'broken'}\n`), [user('after')]),
        'just now': () => [user(w())],
        refused: () => [{ type: 'approval.resolved', approvalId: r, decision: 'deny', message: w() }],
        many: () => {
          const c = w(/over 200 were open/);
          return [call(r, c), ...Array.from({ length: 200 }, (_, k) => call(`${r}.${k}`)), result(r, w(/over 200 were open/)), ended];
        },
      };
      o.add(id, ts, ...(evs[how]!() as Record<string, unknown>[]));
      // A call open till now has ended with its turn.
      if (how === 'ended' || how === 'many' || ends) for (const t of words.values()) if (t.id === id && t.to === Infinity && String(t.why).includes('still running')) (t.why = /over 200 were open/), kinds.add('ended');
      for (const t of words.values()) if (t.id === id && t.to === Infinity) t.to = o.seqs.get(id)!;
      log.push(`${how} in ${id[0]} ${from}-${o.seqs.get(id)}`);
    };
    const m = mineOf([...crowd, ...ids]);
    // Every record as it's on disk, which is all a draining runner has of a thread it let go of, or that was started since.
    const save = (id: string) => fs.writeFileSync(path.join(o.threadsDir, id, 'thread.json'), m.stuck.has(id) ? '{' : JSON.stringify({ ...rec(id), wasPrivate: secret.has(id) }));
    const onDisk = (id: string): (IndexedThread & { wasPrivate?: boolean }) | undefined => {
      try {
        return JSON.parse(fs.readFileSync(path.join(o.threadsDir, id, 'thread.json'), 'utf8'));
      } catch {
        return undefined;
      }
    };
    m.secret = secret;
    let shut = '';
    m.known.folderRead = (cwd) => cwd !== shut;
    // While the secrets files are slow to be read.
    let slow: Promise<void> | undefined;
    const settled = m.known.settled.bind(m.known);
    m.known.settled = async (ms) => (await slow, settled(ms));
    let s = searchIn(home, m);
    // One that's draining, whose threads the other now has.
    let old: ArchiveSearch | undefined;
    const rec = (id: string): IndexedThread => ({ ...meta(id), cwd: `/tmp/${id[0]}`, projects: [`p${id[0]}`], rewinds: cuts.filter((c) => c.id === id) });
    for (const id of [...crowd, ...ids]) (m.recs.set(id, rec(id)), save(id));
    const update = async (id: string) => (m.recs.has(id) && m.recs.set(id, rec(id)), save(id), heard(s, id), rnd() < 0.7 && (await flush(s)));
    const look = async (side: ArchiveSearch, w: string, t: Word, at: object = pick([{}, { folder: `/tmp/${t.id[0]}` }, { project: `p${t.id[0]}` }, { since: new Date(t.ts - 1000).toISOString(), until: new Date(t.ts + 1000).toISOString() }])): Promise<void> => {
      const mode = pick(['exact', 'exact', 'ranked'] as const);
      const said = await side.search('another', { query: w, mode, ...at });
      const end = said.split('\n').at(-1)!;
      const id = t.id.slice(0, 8);
      if (secret.has(t.id)) {
        kinds.add('private');
        return assert.ok(!said.includes(id) && !said.startsWith('Events') && !said.startsWith('Threads'), `${w} of ${id}, private now: ${said}\n${log.join('\n')}`);
      }
      if (cuts.some((c) => c.id === t.id && c.from <= t.from && t.to <= c.to)) return;
      if (said.startsWith('Events holding') || said.startsWith('Threads that best')) {
        if (mode === 'ranked' && rnd() < 0.5) assert.doesNotMatch(await side.search('another', { query: `${w} first`, mode, ...at }), new RegExp(`No event searched has [^.]*"${w}"`));
        return void found++;
      }
      // Behind, by its name, or one of more than are named; or its record can't be read.
      const behind = m.stuck.has(t.id) ? /thread(?:'s record|s' records) can't be read now/.test(end) : new RegExp(`indexed \\([^)]*(${id}|\\d more\\))`).test(end);
      const partly = /A match may be missing from (.*?) \(in ([^)]*)\)/.exec(end);
      const lost = Boolean(t.why && partly && t.why.test(partly[1]!) && new RegExp(`${id}|\\d more$`).test(partly[2]!));
      // Beside a word that's found, it's said that this one's in nothing, and of what may have it as before, but for what's left out on purpose.
      if (mode === 'ranked') {
        const both = await side.search('another', { query: `${w} first`, mode, ...at });
        // Read in between the two: found.
        if (new RegExp(`\n   #.*${w}`).test(both)) return void found++;
        if (both.startsWith('Threads that best')) {
          assert.ok(both.includes(`No event searched has "${w}".`), `${w} of ${id}: ${both}\n${log.join('\n')}`);
          const purpose = t.why && /hold secrets|too long to check|earlier command|check for secrets/.test(String(t.why));
          if (lost && !behind) assert.match(both, purpose ? /output left out/ : t.why!, log.join('\n'));
          kinds.add('beside');
        }
      }
      // Only seconds behind: not said.
      if (recent.some((y) => y.id === t.id && y.from <= t.from && Date.now() - y.ts < 15_000)) return void kinds.add('recent');
      // Of its own folder it's one of those named, more often than not.
      if (!('folder' in at) && !m.stuck.has(t.id) && !end.includes(id)) await look(side, w, t, { folder: `/tmp/${t.id[0]}` });
      assert.ok(behind || lost, `${w} of ${id} (${t.from}, ${t.why}) not found, and not said (${JSON.stringify(at)}): ${end}\n${log.join('\n')}`);
      kinds.add(behind ? 'behind' : /[a-z]+ [a-z]+/.exec(String(t.why))![0]);
      covered++;
    };
    try {
      s.start();
      await until(async () => s.status()?.state === 'up', 'up');
      for (let i = 0; i < 45; i++) {
        for (let k = 0; k < 1 + 3 * rnd(); k++) say(pick(ids));
        if (rnd() < 0.8) await update(pick(ids));
        if (rnd() < 0.15) (shut = shut ? '' : `/tmp/${pick(ids)[0]}`), log.push(`shut ${shut}`);
        if (rnd() < 0.15) {
          const id = pick(ids);
          if (m.stuck.delete(id)) m.recs.set(id, rec(id));
          else if (!secret.has(id)) (m.recs.delete(id), m.stuck.add(id));
          save(id);
          log.push(`stuck ${[...m.stuck].map((y) => y[0])}`);
        }
        if (rnd() < 0.12 && words.size) {
          const t = pick([...words.values()]);
          cuts.push({ id: t.id, from: t.from, to: t.to });
          log.push(`out ${t.id[0]} ${t.from}-${t.to}`);
          await update(t.id);
        }
        // Another started, by the runner that takes new ones.
        if (rnd() < 0.12 && ids.length < 9) {
          const id = `${ids.length + 1}`.repeat(8) + A.slice(8);
          ids.push(id);
          o.add(id, ago(9), user('first'));
          say(id);
          m.recs.set(id, rec(id));
          await update(id);
          if (old) kinds.add('started since');
          log.push(`${id[0]} started`);
        }
        if (rnd() < 0.03) {
          const id = pick(ids);
          if (!m.stuck.has(id)) (secret.add(id), m.recs.delete(id), await update(id), log.push(`${id[0]} private`));
        }
        const how = rnd();
        if (how < 0.08 && !old) {
          old = s;
          await old.stopWriting();
          // It lets go of its threads, but one it's still at work in; from then on it hears nothing.
          const its = { recs: new Map([...m.recs].slice(0, 1)) };
          Object.assign((old as unknown as { deps: object }).deps, {
            threads: () => [...its.recs.values()].filter((t) => m.recs.has(t.id)).map((t) => m.recs.get(t.id)!),
            thread: (id: string) => (its.recs.has(id) ? m.recs.get(id) : undefined),
            ids: () => [...its.recs.keys()],
            stuck: () => [],
            isPrivate: (id: string) => onDisk(id)?.wasPrivate ?? (onDisk(id) && false),
            record: (id: string) => ((t) => (t && !t.wasPrivate ? t : undefined))(onDisk(id)),
          });
          s = searchIn(home, m);
          s.start();
          log.push('handed over');
        } else if (how < 0.2) {
          await old?.close();
          old = undefined;
          if (how > 0.12) {
            await s.close();
            if (how < 0.16) {
              const db = new DatabaseSync(dbFile);
              db.exec("UPDATE rows SET vm = 1 WHERE id % 3 = 0; UPDATE meta SET value = 'old' WHERE key = 'format'");
              db.close();
              log.push('built again');
            } else {
              // An older runner reads one, and takes out what's cut in it, knowing nothing of the notes.
              const index = new ArchiveIndex({ dbFile, threadsDir: o.threadsDir, scrub: (t) => (t.includes('checkfails') ? assert.fail('the check') : t), holdMs: 0 });
              index.noteValues([]);
              const notes = index.db.prepare('SELECT id, ts FROM lost').all() as { id: number; ts: number }[];
              const id = pick(ids);
              while (!index.catchUp(id, rec(id).rewinds as Cut[], 1000).done);
              for (const y of notes) index.db.prepare('INSERT OR REPLACE INTO lost VALUES (?, ?)').run(y.id, y.ts);
              index.close();
              log.push(`an older runner read ${id[0]}`);
              // Or one read only in part, by a runner that stopped, and no more of it for now.
              if (rnd() < 0.6) {
                const part = pick(ids);
                for (let k = 0; k < 4; k++) say(part);
                const reader = new ArchiveIndex({ dbFile, threadsDir: o.threadsDir, scrub: (t) => (t.includes('checkfails') ? assert.fail('the check') : t), holdMs: 0 });
                reader.noteValues([]);
                for (let k = 0; k < 1 + 3 * rnd(); k++) reader.catchUp(part, rec(part).rewinds as Cut[], 0);
                reader.close();
                shut = `/tmp/${part[0]}`;
                log.push(`part of ${part[0]} read, and shut`);
              }
            }
            s = searchIn(home, m);
            s.start();
          }
          await until(async () => s.status()?.state === 'up', 'up again');
        }
        const all = [...words];
        for (const [w, t] of [...all.slice(-3), ...Array.from({ length: 4 }, () => pick(all))]) for (const side of old ? [s, old] : [s]) await look(side, w, t);
        // Some that come together, with secrets files slow to be read.
        if (rnd() < 0.2) {
          say(pick(ids));
          let read = () => {};
          slow = new Promise<void>((r) => (read = r));
          for (const id of ids) heard(s, id);
          const looks = Array.from({ length: 6 }, () => look(s, ...pick([...words])));
          if (rnd() < 0.7) await Promise.race(looks).finally(read);
          await Promise.all(looks).finally(read);
          slow = undefined;
        }
      }
      // In the end, all of them read: said of nothing but what isn't whole.
      await old?.close();
      old = undefined;
      shut = '';
      m.stuck.clear();
      for (const id of ids) {
        if (!secret.has(id)) m.recs.set(id, rec(id));
        save(id);
        await tried(s, id);
      }
      await until(async () => !/being indexed/.test(await s.search('another', { query: 'nowhere', mode: 'exact' })), 'all read');
      for (const [w, t] of words) await look(s, w, t);
      for (const id of ids) {
        if (secret.has(id)) continue;
        const left = [...words.values()].filter((t) => t.id === id && t.why && (/couldn't be read/.test(String(t.why)) || !cuts.some((c) => c.id === id && c.from <= t.from && t.to <= c.to)));
        const strict = await endOf(s, 'nowhere', { folder: `/tmp/${id[0]}` });
        if (!left.length) assert.doesNotMatch(strict, /A match may be missing from (?!tool calls still)/, log.join('\n'));
        // Nor of any kind there's none of.
        for (const kind of /A match may be missing from (.*?) \(in/.exec(strict)?.[1]!.split(', ') ?? []) assert.ok(/still running|over 200/.test(kind) || left.some((t) => t.why!.test(kind)), `${kind} of ${id[0]}\n${log.join('\n')}`);
      }
      assert.ok(found > 30 && covered > 50 && kinds.size > 4, `${found} found, ${covered} covered: ${[...kinds].join(', ')}`);
    } finally {
      await old?.close();
      await s.close();
    }
  });
