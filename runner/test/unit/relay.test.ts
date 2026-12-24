// Other runners' threads through the backend (relay.ts): rows become
// transcript events in relay seqs, a tail merges without holes, and actions
// go to the thread's runner as commands, with nothing published to the
// runner's own listeners (sync would mirror them as this runner's).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CARDS, MAX_HELD, MAX_RELAY_SEQ, PICTURE_WAIT_MS, Relay, SCALE, isRelaySeq, mergeTail, relayEvents, type RelayRow, type RelayThreadRow } from '../../src/relay.ts';
import { ErrorCode, RpcError } from '../../src/protocol.ts';
import { convexPoster } from '../../src/sync.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import type { RemoteThread, RemoteThreads } from '../../src/thread-index.ts';
import { patiently } from '../helpers/patience.ts';

const T = 'thread-on-mac-mini';
const at = (s: number) => new Date(Date.parse('2026-11-05T10:00:00Z') + s * 1000).toISOString();
const rows: RelayRow[] = [
  { seq: 3, role: 'user', text: 'Fix it', turn: 'aaaa1111', at: at(0) },
  { seq: 5, role: 'tool', text: 'Read ~/x.ts', toolKind: 'read', turn: 'aaaa1111', at: at(2) },
  { seq: 9, role: 'assistant', text: 'Done', summary: true, turn: 'aaaa1111', at: at(10) },
  { seq: 12, role: 'user', text: 'Again', turn: 'bbbb2222', at: at(20) },
  { seq: 14, role: 'tool', text: 'Ran tests', toolKind: 'command', turn: 'bbbb2222', at: at(21) },
];
const idle: RelayThreadRow = { runnerId: 'mac-mini', status: 'idle', needs: 'nothing' };

test('rows become events eight seqs apart, with turns, results and ends made up beside them', () => {
  const ev = relayEvents(T, rows, idle, [], false, 'mac-mini');
  const types = ev.map((e) => `${e.seq}:${e.type}`);
  assert.deepEqual(types, [
    '24:turn.started',
    '25:user.message',
    '41:tool.call',
    '42:tool.result',
    '73:assistant.text',
    '79:turn.completed',
    '96:turn.started',
    '97:user.message',
    '113:tool.call',
    '114:tool.result',
    '119:turn.completed',
  ]);
  assert.equal(ev.find((e) => e.type === 'tool.result')!.text, 'The output is kept on mac-mini.');
  assert.deepEqual(ev.find((e) => e.type === 'tool.result')!.heldBack, { seq: 5 });
  assert.equal(ev.find((e) => e.seq === 79)!.durationMs, 10_000);
  assert.equal(ev.find((e) => e.seq === 73)!.summary, true);
});

test('a running turn has no end, and its last tool is still running', () => {
  const ev = relayEvents(T, rows, { runnerId: 'mac-mini', status: 'running' }, [], false, 'mac-mini');
  assert.equal(ev.some((e) => e.seq === 114), false);
  assert.equal(ev.some((e) => e.seq === 119), false);
  // The earlier turn still ended, at its next row.
  assert.ok(ev.some((e) => e.seq === 79 && e.type === 'turn.completed'));
  // Nor does one whose row has only just said it stopped.
  assert.equal(relayEvents(T, rows, idle, [], false, 'mac-mini', false).some((e) => e.seq === 119), false);
});

test('no turn.started for the first row held when older rows may still be its turn', () => {
  const ev = relayEvents(T, rows.slice(1), idle, [], true, 'mac-mini');
  assert.equal(ev[0]!.type, 'tool.call');
});

test("the open card is the last turn's end, and an approval sits at its own seq", () => {
  const asksRow: RelayThreadRow = { runnerId: 'mac-mini', status: 'idle', needs: 'you', asks: [{ action: 'Pick one', options: ['A', 'B'], ticked: true }] };
  const ev = relayEvents(T, rows, asksRow, [{ slot: 13 * SCALE + 1, pending: { approvalId: 'ap1', kind: 'approval', name: 'Bash', title: 'Run it', options: ['allow', 'deny'], inputSummary: 'npm test' } }], false, 'mac-mini');
  const end = ev.find((e) => e.seq === 119)!;
  assert.equal(end.needs, 'you');
  // No reason on the row: none on the card. One (API 113) comes back on it.
  assert.equal((ev.find((e) => e.type === 'approval.requested') as { reason?: string }).reason, undefined);
  const why = relayEvents(T, rows, asksRow, [{ slot: 13 * SCALE + 1, pending: { approvalId: 'ap1', kind: 'approval', name: 'Bash', title: 'Run it', options: ['allow', 'deny'], reason: 'A rule in your settings asks.' } }], false, 'mac-mini');
  assert.equal((why.find((e) => e.type === 'approval.requested') as { reason?: string }).reason, 'A rule in your settings asks.');
  assert.deepEqual(end.asks, [{ action: 'Pick one', options: ['A', 'B'], ticked: true }]);
  // What each answer does comes through, so the Mac draws rows as it does
  // for its own runner's threads, not plain buttons (8 Nov).
  const noted = relayEvents(T, rows, { ...asksRow, asks: [{ action: 'Pick one', options: ['A', 'B'], optionNotes: ['Does A', 'Does B'] }] }, [], false, 'mac-mini');
  const notedEnd = noted.filter((e) => e.type === 'turn.completed').at(-1) as { asks?: unknown };
  assert.deepEqual(notedEnd.asks, [{ action: 'Pick one', options: ['A', 'B'], optionNotes: ['Does A', 'Does B'] }]);
  const pickOne = relayEvents(T, rows, { runnerId: 'mac-mini', status: 'idle', needs: 'nothing', next: ['Try A', 'Try B'], nextPick: 'one', nextSuggested: 0 }, [], false, 'mac-mini');
  const pickOneEnd = pickOne.filter((e) => e.type === 'turn.completed').at(-1) as { next?: string[]; nextPick?: string; nextSuggested?: number };
  assert.deepEqual(pickOneEnd.next, ['Try A', 'Try B']);
  assert.equal(pickOneEnd.nextPick, 'one');
  assert.equal(pickOneEnd.nextSuggested, 0);
  const ap = ev.find((e) => e.type === 'approval.requested')!;
  assert.equal(ap.seq, 13 * SCALE + 1);
  assert.equal(ap.turnId, 'bbbb2222');
});

test('a tail past what is held asks for the gap; one that overlaps just merges', () => {
  const held = new Map(rows.map((r) => [r.seq, r]));
  assert.deepEqual(mergeTail(held, { messages: [{ seq: 14, role: 'tool', text: 'x', at: at(1) }, { seq: 15, role: 'assistant', text: 'y', at: at(2) }], hasMore: true }), {});
  assert.deepEqual(mergeTail(held, { messages: [{ seq: 40, role: 'assistant', text: 'z', at: at(3) }], hasMore: true }), { gapAfter: 15 });
  assert.ok(held.has(40));
  // A tail that's the whole thread has no gap.
  assert.deepEqual(mergeTail(new Map([[1, rows[0]!]]), { messages: [{ seq: 50, role: 'user', text: 'q', at: at(4) }], hasMore: false }), {});
});

type Call = { kind: string; fn: string; args: Record<string, unknown> };
type HarnessOpts = { usagePools?: unknown[]; paged?: boolean; online?: boolean; row?: () => RelayThreadRow & { share?: unknown }; apiVersion?: number; queueFails?: boolean | 'missing' | Error; uploadMs?: number; rows?: RelayRow[]; readMessages?: (args: Record<string, unknown>) => unknown; pictures?: (args: Record<string, unknown>) => unknown; remoteBody?: (args: Record<string, unknown>) => unknown; ownRunnerId?: string; isLocal?: (threadId: string) => boolean };
function harness(opts: HarnessOpts = {}) {
  const calls: Call[] = [];
  const subs = new Map<string, { args: Record<string, unknown>; onUpdate: (v: unknown) => void; closed: boolean }[]>();
  const published: unknown[] = [];
  const subscribed = new Set<string>();
  const clock = new FakeClock();
  const remote: RemoteThreads = {
    runners: [{ id: 'mac-mini', name: 'mac-mini', online: opts.online ?? true, lastSeenAt: at(0) }],
    threads: [{ runnerId: 'mac-mini', threadId: T, title: 'A thread', cwd: '/Users/b/x', accountId: 'claude-main', provider: 'claude', status: 'idle', needsYou: false, unread: true, preview: '', createdAt: at(0), lastActivityAt: at(0) }],
  };
  let commandN = 0;
  let uploadN = 0;
  // What was uploaded to Convex, as [upload URL, bytes, type].
  const uploads: [string, string, string][] = [];
  const moving = new Map<string, RemoteThread['moving']>();
  const relay = new Relay({
    source: () => ({
      key: 'owner',
      apiVersion: opts.apiVersion ?? 68,
      upload: async (url, bytes, mediaType) => {
        if (opts.uploadMs) clock.advance(opts.uploadMs);
        uploads.push([url, Buffer.from(bytes).toString(), mediaType]);
        return `st${uploads.length}`;
      },
      // File storage, as the backend's URL for a picture answers.
      download: async (url) => new Uint8Array(Buffer.from(`bytes at ${url}`)),
      post: async (kind, fn, args) => {
        calls.push({ kind, fn, args });
        if (fn === 'relay:picturesAtSeqs') return opts.pictures?.(args) ?? [];
        if (fn === 'sync:remoteBody') return opts.remoteBody?.(args) ?? null;
        if (fn === 'relay:remoteThread') return opts.row?.() ?? idle;
        if (fn === 'relay:remoteMessages' && opts.readMessages) return opts.readMessages(args);
        if (fn === 'relay:remoteMessages' && opts.paged) {
          // As convex/relay.ts pages: ascending after afterSeq, else the newest page.
          const all = opts.rows ?? rows;
          const limit = Number(args.limit ?? 50);
          if (typeof args.afterSeq === 'number') {
            const from = all.findIndex((r) => r.seq > (args.afterSeq as number));
            const page = from < 0 ? [] : all.slice(from, from + limit);
            return { messages: page, hasMore: from >= 0 && from + limit < all.length };
          }
          const before = typeof args.beforeSeq === 'number' ? all.filter((r) => r.seq < (args.beforeSeq as number)) : all;
          return { messages: before.slice(-limit), hasMore: before.length > limit };
        }
        if (fn === 'relay:remoteMessages') return { messages: opts.rows ?? rows, hasMore: false };
        if (fn === 'relay:queueCommand') {
          if (opts.queueFails === 'missing') throw Object.assign(new Error('queue failed'), { data: { kind: 'notFound', message: 'no such thread' } });
          if (opts.queueFails instanceof Error) throw opts.queueFails;
          if (opts.queueFails) throw new Error('Convex is away');
          return `cmd${++commandN}`;
        }
        if (fn === 'relay:pictureUploadUrl') return `https://upload.example/${++uploadN}`;
        if (fn === 'relay:remotePools') return opts.usagePools ?? null;
        if (fn === 'relay:remoteAccounts') return [{ runnerId: 'mac-mini', id: 'claude-main', provider: 'claude', title: 'Claude' }];
        return null;
      },
      subscribe: (fn, args, onUpdate) => {
        const list = subs.get(fn) ?? [];
        const s = { args, onUpdate, closed: false };
        list.push(s);
        subs.set(fn, list);
        return () => {
          s.closed = true;
        };
      },
    }),
    remote: () => remote,
    movingOf: (id) => moving.get(id),
    // This runner's inbox: what the app's media.import made.
    readPicture: (file) => (file.startsWith('/inbox/') ? { bytes: Buffer.from(`bytes of ${file}`), mediaType: 'image/png' } : { skip: "it isn't in this runner's inbox" }),
    subscribed: (id) => subscribed.has(id),
    publish: (n) => published.push(n),
    ...(opts.ownRunnerId ? { ownRunnerId: () => opts.ownRunnerId } : {}),
    ...(opts.isLocal ? { isLocal: opts.isLocal } : {}),
    clock,
    log: nullLogger,
  });
  return { relay, calls, subs, published, subscribed, clock, remote, uploads, moving };
}

test('it answers only for threads other runners have, and pages in relay seqs', async () => {
  const h = harness();
  assert.equal(h.relay.owns(T), true);
  assert.equal(h.relay.owns('mine'), false);
  const page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 4 })) as { events: { seq: number }[]; relay: { atStart?: boolean } };
  assert.deepEqual(page.events.map((e) => e.seq), [97, 113, 114, 119]);
  assert.equal(page.relay.atStart, undefined);
  const older = (await h.relay.call(T, 'threads.events', { threadId: T, beforeSeq: 97, limit: 200 })) as { events: { seq: number }[]; relay: { atStart?: boolean } };
  assert.deepEqual(older.events.map((e) => e.seq), [24, 25, 41, 42, 73, 79, 96]);
  assert.equal(older.relay.atStart, true);
});

test('a subscribe watches a tail and the row, and new rows reach clients only', async () => {
  const h = harness();
  await h.relay.call(T, 'threads.events', { threadId: T });
  const back = (await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 })) as { events: { seq: number }[] };
  // Nothing new; only what could have come late, again (the app ignores seqs it has).
  assert.ok(back.events.every((e) => e.seq <= 119 && [0, 2, 3, 4, 7].includes(e.seq % SCALE)));
  const tail = h.subs.get('relay:remoteTail')![0]!;
  assert.equal(tail.args.limit, 15);
  assert.ok(h.subs.get('relay:remoteThread'));
  // The next turn arrives while the thread runs.
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ runnerId: 'mac-mini', status: 'running' });
  tail.onUpdate({ messages: [...rows.slice(-2), { seq: 20, role: 'user', text: 'More', turn: 'cccc3333', at: at(30) }], hasMore: true });
  await new Promise((r) => setImmediate(r));
  const seqs = h.published.map((n) => (n as { params: { event: { seq: number; type: string } } }).params.event).map((e) => `${e.seq}:${e.type}`);
  assert.deepEqual(seqs, ['160:turn.started', '161:user.message']);
  // An approval comes and is answered from here: its card, then its answer, both late-safe.
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ runnerId: 'mac-mini', status: 'waiting', pendingApproval: { approvalId: 'ap9', kind: 'approval', seq: 22, name: 'Bash', title: 'Run', options: ['allow', 'deny'] } });
  const respond = h.relay.call(T, 'approvals.respond', { threadId: T, approvalId: 'ap9', decision: 'deny' });
  await new Promise((r) => setImmediate(r));
  const cmd = h.calls.find((c) => c.fn === 'relay:queueCommand')!;
  assert.deepEqual(cmd.args, { key: 'owner', runnerId: 'mac-mini', threadId: T, kind: 'respond', args: { approvalId: 'ap9', decision: 'deny' } });
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await respond;
  const last = h.published.map((n) => (n as { params: { event: { seq: number; type: string; decision?: string } } }).params.event).slice(-2);
  assert.deepEqual(last.map((e) => `${e.seq}:${e.type}`), ['177:approval.requested', '178:approval.resolved']);
  assert.equal(last[1]!.decision, 'deny');
});

test('a subscriber receives only its missing late events, independent of another reader', async () => {
  const h = harness();
  await h.relay.call(T, 'threads.events', { threadId: T });
  // This reader has only the last page. Another reader loaded the earlier
  // turn, whose results must not appear in this reader's reply.
  const seen = [[96, 97], [113, 114], [119, 119]];
  const same = await h.relay.call(T, 'threads.subscribe', { afterSeq: 119, relaySeen: seen }) as { events: { seq: number }[] };
  assert.deepEqual(same.events, []);
  // A hole below afterSeq is real: the last tool result arrived late.
  const missing = await h.relay.call(T, 'threads.subscribe', { afterSeq: 119, relaySeen: [[96, 97], [113, 113], [119, 119]] }) as { events: { seq: number }[] };
  assert.deepEqual(missing.events.map((e) => e.seq), [114]);
  const fresh = await h.relay.call(T, 'threads.subscribe', { afterSeq: 0, relaySeen: [] }) as { events: { seq: number }[] };
  assert.ok(fresh.events.some((e) => e.seq === 25));
});

test('invalid relay seen ranges are refused rather than hiding events', async () => {
  const h = harness();
  for (const relaySeen of [null, [1], [[0, 1]], [[2, 1]], [[1, 120]], [[1.5, 2]], [[1, 3], [3, 4]], [[5, 6], [1, 2]], Array(20_001).fill([1, 1])]) {
    await assert.rejects(h.relay.call(T, 'threads.subscribe', { afterSeq: 119, relaySeen }), /relaySeen/);
  }
});

test('a page or subscription read does not consume live events owed to another subscriber', async () => {
  for (const method of ['threads.events', 'threads.subscribe']) {
    let release!: (value: unknown) => void;
    const gap = new Promise((resolve) => { release = resolve; });
    const h = harness({ readMessages: (args) => args.afterSeq === undefined ? { messages: rows, hasMore: false } : gap });
    await h.relay.call(T, 'threads.events', { threadId: T });
    await h.relay.call(T, 'threads.subscribe', { afterSeq: 119 });
    h.subscribed.add(T);
    h.subs.get('relay:remoteThread')![0]!.onUpdate({ runnerId: 'mac-mini', status: 'running' });
    h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'More', turn: 'cccc3333', at: at(30) }], hasMore: true });
    // The tail merged seq 20 but is waiting for the missing rows 15..19.
    const reading = h.relay.call(T, method, { afterSeq: 119, relaySeen: [[96, 97], [113, 114], [119, 119]] });
    release({ messages: [], hasMore: false });
    await reading;
    await new Promise((r) => setImmediate(r));
    const got = h.published.map((n) => (n as { params: { event?: { seq: number } } }).params.event?.seq);
    assert.equal(got.filter((seq) => seq === 161).length, 1, `${method}: the already-subscribed reader still gets it once`);
  }
});

test('a gap fill cannot publish an invented early turn end to a reader or live listener', async () => {
  let release!: (value: unknown) => void;
  const gap = new Promise((resolve) => { release = resolve; });
  const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'running' }), readMessages: (args) => args.afterSeq === undefined ? { messages: rows, hasMore: false } : gap });
  await h.relay.call(T, 'threads.subscribe', { afterSeq: 0 });
  h.subscribed.add(T);
  h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'Next turn', turn: 'cccc3333', at: at(30) }], hasMore: true });
  const page = await h.relay.call(T, 'threads.events', {}) as { events: { seq: number; type: string }[] };
  await new Promise((r) => setImmediate(r));
  assert.ok(page.events.some((e) => e.seq === 161), 'the known messages show without waiting for the fill');
  assert.ok(!page.events.some((e) => e.seq === 119 || e.seq === 160), 'the two turn boundaries are not known yet');
  release({ messages: [{ seq: 18, role: 'assistant', text: 'The real end', turn: 'bbbb2222', at: at(29) }], hasMore: false });
  await new Promise((r) => setImmediate(r));
  const events = h.published.map((n) => (n as { params: { event: { seq: number; type: string } } }).params.event);
  assert.ok(events.some((e) => e.seq === 151 && e.type === 'turn.completed'));
  assert.ok(!events.some((e) => e.seq === 119 && e.type === 'turn.completed'));
});

test('a stale final gap page cannot erase a newer tail hole', async () => {
  for (const empty of [false, true]) {
    let release!: (value: unknown) => void;
    const gap = new Promise((resolve) => { release = resolve; });
    const readAfter: number[] = [];
    const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'running' }), readMessages: (args) => {
      if (args.afterSeq === undefined) return { messages: rows, hasMore: false };
      readAfter.push(Number(args.afterSeq));
      if (readAfter.length === 1) return gap;
      return { messages: [{ seq: 45, role: 'assistant', text: 'Must not disappear', turn: 'c', at: at(45) }], hasMore: false };
    } });
    await h.relay.call(T, 'threads.subscribe', { afterSeq: 0 });
    const tail = h.subs.get('relay:remoteTail')![0]!;
    tail.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'Second turn', turn: 'c', at: at(30) }], hasMore: true });
    tail.onUpdate({ messages: [{ seq: 50, role: 'user', text: 'Third turn', turn: 'd', at: at(50) }], hasMore: true });
    release({ messages: empty ? [] : [{ seq: 30, role: 'assistant', text: 'Earlier page', turn: 'c', at: at(40) }], hasMore: false });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(readAfter, [14, empty ? 14 : 30], 'read again after the new tail, even though the old answer said final');
    const page = await h.relay.call(T, 'threads.events', {}) as { events: { text?: string }[] };
    assert.ok(page.events.some((e) => e.text === 'Must not disappear'));
  }
});

test('a failed gap fill leaves the thread readable and a read retries it without a new tail', async () => {
  let reads = 0;
  const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'running' }), readMessages: (args) => {
    if (args.afterSeq === undefined) return { messages: rows, hasMore: false };
    if (++reads === 1) throw new Error('network still waking up');
    return { messages: [{ seq: 18, role: 'assistant', text: 'The real end', turn: 'bbbb2222', at: at(29) }], hasMore: false };
  } });
  await h.relay.call(T, 'threads.subscribe', { afterSeq: 0 });
  h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'Next turn', turn: 'cccc3333', at: at(30) }], hasMore: true });
  await new Promise((r) => setImmediate(r));
  const page = await h.relay.call(T, 'threads.events', {}) as { events: { seq: number }[] };
  assert.ok(page.events.some((e) => e.seq === 161));
  await new Promise((r) => setImmediate(r));
  assert.equal(reads, 2, 'the page retried it without another tail update');
  const got = h.published.map((n) => (n as { params: { event: { seq: number } } }).params.event.seq);
  assert.ok(got.includes(151));
  assert.ok(!got.includes(119));
});

test('another tail during a gap fill cannot publish boundaries inside the merged holes', async () => {
  let release!: (value: unknown) => void;
  const gap = new Promise((resolve) => { release = resolve; });
  const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'running' }), readMessages: (args) => args.afterSeq === undefined ? { messages: rows, hasMore: false } : gap });
  await h.relay.call(T, 'threads.subscribe', { afterSeq: 0 });
  const tail = h.subs.get('relay:remoteTail')![0]!;
  tail.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'Second turn', turn: 'c', at: at(30) }], hasMore: true });
  tail.onUpdate({ messages: [{ seq: 50, role: 'user', text: 'Third turn', turn: 'd', at: at(50) }], hasMore: true });
  const page = await h.relay.call(T, 'threads.events', {}) as { events: { seq: number; type: string }[] };
  assert.ok(page.events.some((e) => e.seq === 401));
  assert.ok(!page.events.some((e) => e.seq >= 112 && e.seq <= 400 && ['turn.started', 'turn.completed'].includes(e.type)));
  release({ messages: [{ seq: 18, role: 'assistant', text: 'End', turn: 'bbbb2222', at: at(29) }, { seq: 30, role: 'assistant', text: 'End', turn: 'c', at: at(49) }], hasMore: false });
  await new Promise((r) => setImmediate(r));
  const events = h.published.map((n) => (n as { params: { event: { seq: number; type: string } } }).params.event);
  assert.ok(!events.some((e) => e.seq === 119 || e.seq === 167));
  assert.ok(events.some((e) => e.seq === 247));
});

test('an idle subscribed thread retries a failed gap read without any app read or tail change', async () => {
  let reads = 0;
  const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'running' }), readMessages: (args) => {
    if (args.afterSeq === undefined) return { messages: rows, hasMore: false };
    if (++reads === 1) throw new Error('network still waking up');
    return { messages: [{ seq: 18, role: 'assistant', text: 'End', turn: 'bbbb2222', at: at(29) }], hasMore: false };
  } });
  await h.relay.call(T, 'threads.subscribe', { afterSeq: 0 });
  h.subscribed.add(T);
  h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'Next', turn: 'c', at: at(30) }], hasMore: true });
  await new Promise((r) => setImmediate(r));
  h.clock.advance(15_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(reads, 2);
  assert.ok(h.published.some((n) => (n as { params: { event: { seq: number } } }).params.event.seq === 151));
});

test('an older client gets turn starts that a gap delayed below its last seq', async () => {
  let release!: (value: unknown) => void;
  const gap = new Promise((resolve) => { release = resolve; });
  const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'running' }), readMessages: (args) => args.afterSeq === undefined ? { messages: rows, hasMore: false } : gap });
  await h.relay.call(T, 'threads.subscribe', { afterSeq: 0 });
  h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'Next', turn: 'c', at: at(30) }], hasMore: true });
  const page = await h.relay.call(T, 'threads.events', {}) as { events: { seq: number }[] };
  assert.ok(page.events.some((e) => e.seq === 161));
  assert.ok(!page.events.some((e) => e.seq === 160));
  release({ messages: [{ seq: 18, role: 'assistant', text: 'End', turn: 'bbbb2222', at: at(29) }], hasMore: false });
  await new Promise((r) => setImmediate(r));
  const sub = await h.relay.call(T, 'threads.subscribe', { afterSeq: 161 }) as { events: { seq: number }[] };
  assert.ok(sub.events.some((e) => e.seq === 160), 'no relaySeen in an older client');
});

test("a turn ends a moment after the row says it stopped, so its last messages come first", async () => {
  const h = harness();
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const row = h.subs.get('relay:remoteThread')![0]!;
  const tail = h.subs.get('relay:remoteTail')![0]!;
  row.onUpdate({ runnerId: 'mac-mini', status: 'running' });
  tail.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'More', turn: 'cccc3333', at: at(30) }], hasMore: true });
  await new Promise((r) => setImmediate(r));
  row.onUpdate({ runnerId: 'mac-mini', status: 'idle', needs: 'nothing' });
  const kinds = () => h.published.map((n) => (n as { params: { event: { seq: number; type: string } } }).params.event).map((e) => `${e.seq}:${e.type}`);
  assert.equal(kinds().includes('167:turn.completed'), false);
  // Its reply lands after the row said idle.
  tail.onUpdate({ messages: [{ seq: 20, role: 'user', text: 'More', turn: 'cccc3333', at: at(30) }, { seq: 23, role: 'assistant', text: 'Done', turn: 'cccc3333', at: at(31) }], hasMore: true });
  await new Promise((r) => setImmediate(r));
  h.clock.advance(4000);
  assert.deepEqual(kinds().slice(-2), ['185:assistant.text', '191:turn.completed']);
});

// The daily canary (16 Nov) polls threads.events without subscribing, and
// read the Pixel's turn as ended before its last reply and its card came.
test('a reader that polls also waits a moment after the row says it stopped', async () => {
  let row: RelayThreadRow = { runnerId: 'mac-mini', status: 'running' };
  let held = rows;
  const h = harness({ row: () => row, readMessages: (args) => ({ messages: held.filter((r) => r.seq > Number(args.afterSeq ?? 0)), hasMore: false }) });
  const ends = async () => ((await h.relay.call(T, 'threads.events', { threadId: T })) as { events: { seq: number; type: string; asks?: unknown }[] }).events.filter((e) => e.type === 'turn.completed').map((e) => e.seq);
  assert.deepEqual(await ends(), [79]);
  row = { runnerId: 'mac-mini', status: 'idle', needs: 'nothing' };
  h.clock.advance(3000);
  assert.deepEqual(await ends(), [79], 'not ended the moment the row says so');
  held = [...rows, { seq: 18, role: 'assistant', text: 'All green', turn: 'bbbb2222', at: at(25) }];
  h.clock.advance(4000);
  assert.deepEqual(await ends(), [79, 151]);
});

test('a thread made from here opens before the sidebar lists it', async () => {
  const h = harness();
  const made = h.relay.create('mac-mini', { text: 'Start', permissionMode: 'ask' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'fresh' });
  await made;
  assert.equal(h.calls.at(-1)!.args.args && (h.calls.at(-1)!.args.args as { permissionMode?: string }).permissionMode, 'ask');
  assert.equal(h.relay.owns('fresh'), true);
});

// The Done card's "Start it in a new thread" on another runner's thread
// (API 166): a create naming that thread, with the row inside carryOn, so
// only the runner with the thread starts it, and one from before refuses it.
test("a follow-up started in a new thread goes to the thread's runner as a create with carryOn, once the backend takes it, and opens before the sidebar lists it", async () => {
  const old = harness({ apiVersion: 165 });
  await assert.rejects(old.relay.call(T, 'threads.carryOn', { threadId: T, index: 0, text: 'Ship it' }), /once your Convex backend is updated/);
  assert.ok(!old.calls.some((c) => c.fn === 'relay:queueCommand'), 'nothing queued for a backend that would drop carryOn');
  const h = harness({ apiVersion: 166 });
  for (const bad of [{ index: -1, text: 'Ship it' }, { index: 1.5, text: 'Ship it' }, { index: 0, text: ' ' }, { index: 0 }]) {
    await assert.rejects(h.relay.call(T, 'threads.carryOn', { threadId: T, ...bad }), /isn't on the card any more/);
  }
  const made = h.relay.call(T, 'threads.carryOn', { threadId: T, index: 1, text: 'Ship it' });
  await new Promise((r) => setImmediate(r));
  const queued = h.calls.find((c) => c.fn === 'relay:queueCommand')!;
  assert.deepEqual(queued.args, { key: 'owner', runnerId: 'mac-mini', threadId: T, kind: 'create', args: { text: '', carryOn: { threadId: T, index: 1, text: 'Ship it' } } });
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'fresh' });
  const { thread } = (await made) as { thread: { id: string; cwd: string; accountId: string; runnerId: string } };
  assert.deepEqual([thread.id, thread.cwd, thread.accountId, thread.runnerId], ['fresh', '/Users/b/x', 'claude-main', 'mac-mini']);
  assert.equal(h.relay.owns('fresh'), true);
  // A box runs its one thread: refused here, before anything is queued.
  const box = harness({ apiVersion: 166 });
  box.remote.runners[0]!.box = { service: 'svc' } as never;
  await assert.rejects(box.relay.call(T, 'threads.carryOn', { threadId: T, index: 0, text: 'Ship it' }), /virtual runner/);
  assert.ok(!box.calls.some((c) => c.fn === 'relay:queueCommand'));
});

test('the watch stops a minute after nobody is subscribed', async () => {
  const h = harness();
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  h.subscribed.add(T);
  h.clock.advance(30_000);
  assert.equal(h.subs.get('relay:remoteTail')![0]!.closed, false);
  h.subscribed.delete(T);
  for (let i = 0; i < 6; i++) h.clock.advance(15_000);
  assert.equal(h.subs.get('relay:remoteTail')![0]!.closed, true);
  assert.equal(h.subs.get('relay:remoteThread')![0]!.closed, true);
});

test('sends, stops and changes go to the thread runner; settings that only work there are refused', async () => {
  const h = harness();
  const send = h.relay.call(T, 'threads.send', { threadId: T, text: 'hi', answers: [{ action: 'a', answer: 'b' }] });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'taken' });
  assert.deepEqual(await send, { turnId: '' });
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'hi', answers: [{ action: 'a', answer: 'b' }] });
  const stop = h.relay.call(T, 'threads.interrupt', { threadId: T, byAgent: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done' });
  await stop;
  assert.equal(h.calls.at(-1)!.args.kind, 'interrupt');
  assert.deepEqual(h.calls.at(-1)!.args.args, { by: 'agent' });
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, cwd: '/elsewhere' }), /isn't possible through Convex yet/);
});

// 13 Nov: Continue now on for a Pixel thread at its limit was refused as
// "Changing its login, model or settings isn't possible through Convex yet".
test("a login or model change goes to the thread's runner as one update, once the backend takes it, and shows what it applied", async () => {
  const old = harness();
  await assert.rejects(old.relay.call(T, 'threads.update', { threadId: T, accountId: 'claude-2' }), /once your Convex backend is updated/);
  assert.ok(!old.calls.some((c) => c.fn === 'relay:queueCommand'), 'nothing queued for a backend that would refuse it');
  const h = harness({ apiVersion: 77 });
  h.remote.threads[0]!.poolId = 'personal';
  const moved = h.relay.call(T, 'threads.update', { threadId: T, accountId: 'claude-2', model: 'opus', carryOn: true });
  await new Promise((r) => setImmediate(r));
  // That runner put its own default in place of a model its login can't run.
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', result: { accountId: 'claude-2', model: 'claude-sonnet-5-5' } });
  const { thread } = (await moved) as { thread: { accountId: string; model?: string; poolId?: string } };
  const queued = h.calls.find((c) => c.fn === 'relay:queueCommand')!;
  assert.equal(queued.args.kind, 'update');
  assert.deepEqual(queued.args.args, { accountId: 'claude-2', model: 'opus', carryOn: true });
  assert.equal(thread.accountId, 'claude-2', 'the reply has the new login at once');
  assert.equal(thread.poolId, undefined, 'a login pick pins it before its sidebar row catches up');
  assert.equal(thread.model, 'claude-sonnet-5-5', 'and the model that runner applied, not the one asked for');
  // An agent's goes as one, so that runner keeps a sandboxed thread in.
  const agent = h.relay.call(T, 'threads.update', { threadId: T, model: 'haiku', byAgent: true, agentThreadId: '8a30a7b3' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done' });
  await agent;
  assert.deepEqual(h.calls.filter((c) => c.fn === 'relay:queueCommand').at(-1)!.args.args, { model: 'haiku', by: 'agent' });
  // Effort waits for API 112 (tested below); folder, pool and mode stay refused.
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, effort: 'high' }), /once your Convex backend is updated/);
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, poolId: 'main' }), /isn't possible through Convex yet/);
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, accountId: 'claude-2', title: 'x' }), /on its own/);
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, model: 'opus', carryOn: true }), /carryOn goes with accountId/);
});

test('effort changes go to another runner from API 112, publish thread.updated, and stay across list overlays until the row catches up', async () => {
  const old = harness({ apiVersion: 111 });
  await assert.rejects(old.relay.call(T, 'threads.update', { threadId: T, effort: 'high' }), /once your Convex backend is updated/);
  assert.ok(!old.calls.some((c) => c.fn === 'relay:queueCommand'), 'nothing queued on an older backend');

  const h = harness({ apiVersion: 112 });
  // Open the thread so the watch holds its threads row (with effortInUse / modelInUse).
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const rowSub = h.subs.get('relay:remoteThread')![0]!;
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'low', effortInUse: 'low' });
  const updates = () =>
    (h.published as { method: string; params: { thread?: Record<string, unknown> } }[])
      .filter((n) => n.method === 'thread.updated')
      .map((n) => n.params.thread!);
  assert.equal(updates().at(-1)!.effort, 'low');
  assert.equal(updates().at(-1)!.effortInUse, 'low');
  assert.equal(updates().at(-1)!.modelInUse, 'gpt-6.2-sol');
  assert.equal((h.relay.overlay(h.remote).threads[0] as Record<string, unknown>).effort, 'low');

  // Invalid effort or mixing effort with title is refused before queueing.
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, effort: 'turbo' }), /effort must be one of/);
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, effort: 'high', title: 'x' }), /on its own/);
  assert.equal(h.calls.filter((c) => c.fn === 'relay:queueCommand').length, 0);

  // Set effort to high: queued, remembered, published, and preserved in overlay before w.row catches up.
  const setHigh = h.relay.call(T, 'threads.update', { threadId: T, effort: 'high' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', result: { accountId: 'claude-1', model: 'gpt-6.2-sol', effort: 'high' } });
  const { thread: highThread } = (await setHigh) as { thread: { effort?: string; effortInUse?: string; modelInUse?: string } };
  assert.deepEqual(h.calls.filter((c) => c.fn === 'relay:queueCommand').at(-1)!.args.args, { effort: 'high' });
  assert.equal(highThread.effort, 'high');
  assert.equal(updates().at(-1)!.effort, 'high');
  assert.equal((h.relay.overlay(h.remote).threads[0] as Record<string, unknown>).effort, 'high');

  // Stale w.row still showing low does not clobber high; once w.row catches up, high stays cleanly.
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'low', effortInUse: 'low' });
  assert.equal((h.relay.overlay(h.remote).threads[0] as Record<string, unknown>).effort, 'high');
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'high', effortInUse: 'low' });
  assert.equal((h.relay.overlay(h.remote).threads[0] as Record<string, unknown>).effort, 'high');

  // Clearing effort (null) or a remote runner dropping an unsupported effort clears it in thread.updated and overlay.
  const clear = h.relay.call(T, 'threads.update', { threadId: T, effort: null });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done', result: { accountId: 'claude-1', model: 'gpt-6.2-sol', effort: null } });
  const { thread: cleared } = (await clear) as { thread: { effort?: string } };
  assert.equal(cleared.effort, undefined);
  assert.equal(updates().at(-1)!.effort, undefined);
  assert.equal((h.relay.overlay(h.remote).threads[0] as Record<string, unknown>).effort, undefined, 'cleared effort overrides stale w.row until it catches up');

  // Remote runner on API 107-111 omits `effort` from result when dropped while still returning `model`.
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'medium', effortInUse: 'medium' });
  const dropped = h.relay.call(T, 'threads.update', { threadId: T, effort: 'ultra' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![2]!.onUpdate({ state: 'done', result: { accountId: 'claude-1', model: 'gpt-6.2-sol' } });
  const { thread: afterDrop } = (await dropped) as { thread: { effort?: string } };
  assert.equal(afterDrop.effort, undefined);
  assert.equal(updates().at(-1)!.effort, undefined);

  // Once w.row catches up (effort cleared), a live update from another client (e.g. phone) wins.
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effortInUse: 'medium' });
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'xhigh', effortInUse: 'medium' });
  assert.equal(updates().at(-1)!.effort, 'xhigh');

  // Even when the intermediate matching row is skipped (Mac sets max, then phone sets medium
  // before w.row ever delivers max), the newer remote value wins immediately instead of hiding for 60s.
  const setMax = h.relay.call(T, 'threads.update', { threadId: T, effort: 'max' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![3]!.onUpdate({ state: 'done', result: { accountId: 'claude-1', model: 'gpt-6.2-sol', effort: 'max' } });
  await setMax;
  assert.equal(updates().at(-1)!.effort, 'max');
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'medium', effortInUse: 'medium' });
  assert.equal(updates().at(-1)!.effort, 'medium', 'skipped intermediate row does not hide newer phone change');

  // If a remembered override expires in sweep() without w.row ever changing, the authoritative w.row is published.
  const setLow = h.relay.call(T, 'threads.update', { threadId: T, effort: 'low' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![4]!.onUpdate({ state: 'done', result: { accountId: 'claude-1', model: 'gpt-6.2-sol', effort: 'low' } });
  await setLow;
  assert.equal(updates().at(-1)!.effort, 'low');
  // Stale row still has medium: stays overridden until CHANGED_MS, then sweep publishes authoritative medium.
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'medium', effortInUse: 'medium' });
  assert.equal(updates().at(-1)!.effort, 'low');
  h.clock.advance(61_000);
  assert.equal(updates().at(-1)!.effort, 'medium');

  // An in-progress move on the remote thread is preserved on relayed thread.updated summaries.
  h.moving.set(T, { moveId: 'm1', to: 'this-mac', toName: 'This Mac', state: 'packing' });
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'gpt-6.2-sol', effort: 'high', effortInUse: 'medium' });
  assert.deepEqual(updates().at(-1)!.moving, h.moving.get(T));

  // Oversized modelInUse from a compromised runner key is dropped.
  rowSub.onUpdate({ runnerId: 'mac-mini', status: 'idle', modelInUse: 'x'.repeat(201), effort: 'high' });
  assert.equal(updates().at(-1)!.modelInUse, undefined);

  // Re-subscribing (e.g. app relaunch) re-emits the current row settings.
  const beforeResub = updates().length;
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  assert.ok(updates().length > beforeResub);
  assert.equal(updates().at(-1)!.effort, 'high');
});

test('creating a remote thread with an effort does not pin a guess over the first authoritative row', async () => {
  const h = harness({ apiVersion: 112 });
  const made = h.relay.create('mac-mini', { text: 'go', cwd: '/Users/b/x', runnerId: 'mac-mini', effort: 'ultra' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'new-effort' });
  const created = (await made) as { thread: { id: string; effort?: string } };
  assert.equal(created.thread.effort, 'ultra');
  // When the real row arrives with effort dropped (e.g. Claude login dropped ultra), overlay shows real undefined.
  h.remote.threads.push({ ...h.remote.threads[0]!, threadId: 'new-effort' });
  await h.relay.call('new-effort', 'threads.subscribe', { threadId: 'new-effort', afterSeq: 0 });
  h.subs.get('relay:remoteThread')!.at(-1)!.onUpdate({ runnerId: 'mac-mini', status: 'running', modelInUse: 'claude-opus-5-5' });
  const overlaid = h.relay.overlay(h.remote).threads.find((t) => t.threadId === 'new-effort') as Record<string, unknown>;
  assert.equal(overlaid.effort, undefined);
  assert.equal(overlaid.modelInUse, 'claude-opus-5-5');
});

// 8 Nov: a picture pasted for a thread on Hetzner Cloud was refused with
// "Pictures can't go to Hetzner Cloud from this Mac yet." Each is uploaded
// from this runner's inbox and named in the command, in order.
test('pictures in a send to another runner are uploaded and go with the command, in order', async () => {
  const h = harness();
  const send = h.relay.call(T, 'threads.send', { threadId: T, text: 'this [Picture 1] like [Picture 2]', images: [{ path: '/inbox/a.png', mediaType: 'image/png' }, { path: '/inbox/b.png', mediaType: 'image/png' }] });
  await new Promise((r) => setTimeout(r, 5));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'taken' });
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  assert.deepEqual(await send, { turnId: '' });
  assert.deepEqual(h.uploads, [
    ['https://upload.example/1', 'bytes of /inbox/a.png', 'image/png'],
    ['https://upload.example/2', 'bytes of /inbox/b.png', 'image/png'],
  ]);
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:queueCommand')!.args.args, { text: 'this [Picture 1] like [Picture 2]', images: ['st1', 'st2'] });
});

test('a new thread there takes pictures, words or not', async () => {
  const h = harness();
  const made = h.relay.create('mac-mini', { text: '', cwd: '/Users/b/x', runnerId: 'mac-mini', images: [{ path: '/inbox/a.png', mediaType: 'image/png' }] });
  await new Promise((r) => setTimeout(r, 5));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'new1' });
  assert.equal(((await made) as { thread: { id: string } }).thread.id, 'new1');
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:queueCommand')!.args.args, { text: '', cwd: '/Users/b/x', images: ['st1'] });
});

// 10 Dec 2026 (Codex's review of the gate's handover fix): a thread a
// held-back one started on another runner started free there, where one it
// started here starts held back.
test('a new thread there for a thread outside content holds back says so, and is not sent through a backend that would drop it', async () => {
  const h = harness({ apiVersion: 135 });
  const made = h.relay.create('mac-mini', { text: 'brief', cwd: '/Users/b/x', permissionMode: 'auto', outside: 'e'.repeat(60) });
  while (!h.subs.get('relay:commandState')?.length) await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'new1' });
  assert.equal(((await made) as { thread: { id: string } }).thread.id, 'new1');
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:queueCommand')!.args.args, { text: 'brief', cwd: '/Users/b/x', permissionMode: 'auto', outside: 'e'.repeat(40) });
  const old = harness({ apiVersion: 134 });
  // Marked as not sent, so a request the main Mac claimed for it is handed back to try again.
  await assert.rejects(old.relay.create('mac-mini', { text: 'brief', outside: 'email' }), (e: Error & { notSent?: boolean }) => /backend is updated/.test(e.message) && e.notSent === true);
  assert.equal(old.calls.length, 0);
  // One that isn't held back goes through either as before.
  const plain = old.relay.create('mac-mini', { text: 'brief' });
  while (!old.subs.get('relay:commandState')?.length) await new Promise((r) => setImmediate(r));
  old.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'new2' });
  await plain;
  assert.deepEqual(old.calls.find((c) => c.fn === 'relay:queueCommand')!.args.args, { text: 'brief' });
});

// 9 Dec 2026 (Codex's review of the asks settled elsewhere change): the
// gate's marks (rpc-gate.ts: notOwner, ceiling, outside) were dropped here,
// so an agent's send_message to a thread on another runner arrived there
// as the user's own words, at that thread's full reach.
test("an agent's message to another runner's thread goes as an agent's, with its ceiling, and never as the user's or with answers", async () => {
  const h = harness({ apiVersion: 134 });
  const send = h.relay.call(T, 'threads.send', { threadId: T, text: 'status', notOwner: true, ceiling: 'ask', outside: 'gmail', answers: [{ action: 'a', answer: 'b' }], sender: { threadId: 'S', mode: 'ask' } });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'taken' });
  assert.deepEqual(await send, { turnId: '' });
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'status', by: 'agent', ceiling: 'ask', outside: 'gmail' });
  // A backend from before API 134 would drop the mark and that runner take
  // the words as his: said, rather than sent.
  const old = harness({ apiVersion: 133 });
  await assert.rejects(old.relay.call(T, 'threads.send', { threadId: T, text: 'x', notOwner: true, ceiling: 'ask' }), /backend is updated/);
  assert.equal(old.calls.length, 0);
});

// 10 Dec 2026: a thread an agent started on another runner arrived there as
// one the user started. The command says a thread asked, and which: that
// runner can't tell from the words (the gate's startedBy for a key,
// cross-runner.ts for the tool).
test("a thread started for another says which thread asked, and never through a backend that would drop it", async () => {
  const h = harness({ apiVersion: 136 });
  const made = h.relay.create('mac-mini', { text: 'Start', permissionMode: 'ask', outside: 'email', startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc"]123' } });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'fresh' });
  await made;
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'Start', permissionMode: 'ask', by: 'agent', starter: 'abc123', outside: 'email' });
  // A backend from before API 136 would drop who asked and that runner
  // take it as the user's own: said, not started.
  const old = harness({ apiVersion: 135 });
  await assert.rejects(old.relay.create('mac-mini', { text: 'Start', startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc123' } }), /An agent's new thread on .* backend is updated/);
  assert.equal(old.calls.length, 0);
  // The user's own still starts through an older backend, naming nobody.
  const plain = old.relay.create('mac-mini', { text: 'Start' });
  await new Promise((r) => setImmediate(r));
  old.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'fresh2' });
  await plain;
  assert.deepEqual(old.calls.at(-1)!.args.args, { text: 'Start' });
});

// 13 Dec 2026: a thread started on another runner for one here never put
// itself away there, though its replies come back here (far-reports.ts).
// The command says so; through a backend that would drop it, it goes
// without, and stays out as before.
test("a thread started there whose replies come back here says so", async () => {
  const h = harness({ apiVersion: 138 });
  const made = h.relay.create('mac-mini', { text: 'Start', startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc123' } }, undefined, { passedBack: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'fresh' });
  await made;
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'Start', by: 'agent', starter: 'abc123', passedBack: true });
  // Only this runner's own word (main.ts createThere), never a caller's
  // startedBy: a thread's key naming it would have its thread put away
  // there with nothing passing its replies back (reviews, 13 Dec 2026).
  const forged = h.relay.create('mac-mini', { text: 'Start', startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc123', passedBack: true }, passedBack: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')!.at(-1)!.onUpdate({ state: 'done', threadId: 'fresh3' });
  await forged;
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'Start', by: 'agent', starter: 'abc123' });
  const old = harness({ apiVersion: 137 });
  const was = old.relay.create('mac-mini', { text: 'Start', startedBy: { kind: 'thread', label: 'Agent', threadId: 'abc123' } }, undefined, { passedBack: true });
  await new Promise((r) => setImmediate(r));
  old.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'fresh2' });
  await was;
  assert.deepEqual(old.calls.at(-1)!.args.args, { text: 'Start', by: 'agent', starter: 'abc123' });
});

// 13 Dec 2026: a note from Threadbear's own tools (origin "runner": a red
// CI watch, a check-in) to another runner's thread lost its origin here and
// arrived there as the user's own words.
test("a note from this runner's tools to another runner's thread goes as the runner's, never as the user's", async () => {
  const h = harness({ apiVersion: 138 });
  const send = h.relay.call(T, 'threads.send', { threadId: T, text: 'CI is red', origin: 'runner', wakeReason: 'CI failed', ceiling: 'ask', outside: 'email', answers: [{ action: 'a', answer: 'b' }] });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'taken' });
  assert.deepEqual(await send, { turnId: '' });
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'CI is red', by: 'runner', wakeReason: 'CI failed', ceiling: 'ask', outside: 'email' });
  // An agent's mark wins over an origin it couldn't have set.
  const agent = h.relay.call(T, 'threads.send', { threadId: T, text: 'x', origin: 'runner', notOwner: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')!.at(-1)!.onUpdate({ state: 'taken' });
  await agent;
  assert.deepEqual(h.calls.at(-1)!.args.args, { text: 'x', by: 'agent' });
  // A backend from before would drop the mark: said, rather than sent.
  const old = harness({ apiVersion: 137 });
  await assert.rejects(old.relay.call(T, 'threads.send', { threadId: T, text: 'x', origin: 'runner' }), /backend is updated/);
  assert.equal(old.calls.length, 0);
});

test("pictures that can't go say why, and nothing is queued or uploaded", async () => {
  // An older backend would drop them and send the words alone.
  const old = harness({ apiVersion: 62 });
  await assert.rejects(old.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: [{ path: '/inbox/a.png' }] }), /backend is updated/);
  assert.equal(old.calls.length, 0);
  // Only this runner's own imports: a client naming any other file on this Mac doesn't get it posted to Convex.
  const h = harness();
  await assert.rejects(h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: [{ path: '/Users/m/.ssh/id_ed25519' }] }), /isn't in this runner's inbox/);
  await assert.rejects(h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: [{ nope: 1 }] }), /picture/);
  await assert.rejects(h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: Array.from({ length: 7 }, (_, i) => ({ path: `/inbox/${i}.png` })) }), /At most 6/);
  assert.equal(h.uploads.length, 0);
  assert.equal(h.calls.filter((c) => c.fn === 'relay:queueCommand').length, 0);
  // Offline: said at once, before uploading anything.
  const off = harness({ online: false });
  await assert.rejects(off.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: [{ path: '/inbox/a.png' }] }), /mac-mini is offline/);
  assert.equal(off.uploads.length, 0);
});

// Codex's review: that runner marks a send taken before it fetches the
// pictures, so a fetch failing afterwards was a send the app thought went.
test("a send with pictures waits past taken for done, so a fetch that fails there says so", async () => {
  const h = harness();
  const pic = [{ path: '/inbox/a.png' }];
  const failing = h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: pic });
  await new Promise((r) => setTimeout(r, 5));
  const sub = h.subs.get('relay:commandState')![0]!;
  sub.onUpdate({ state: 'taken' });
  sub.onUpdate({ state: 'failed', note: 'HTTP 404' });
  await assert.rejects(failing, /HTTP 404/);
  // Taken and never finished: a yes at 100 s, before the app gives up at
  // 120 s and puts back a draft that may still go.
  const slow = h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: pic });
  await new Promise((r) => setTimeout(r, 5));
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'taken' });
  let settled = false;
  void slow.then(() => (settled = true));
  for (const ms of [20_000, 40_000, 39_000]) {
    h.clock.advance(ms);
    await new Promise((r) => setImmediate(r));
    assert.equal(settled, false, 'still waiting for the pictures');
  }
  h.clock.advance(1_000);
  assert.deepEqual(await slow, { turnId: '' });
  // Not taken in 20 seconds: queued, as any send.
  const away = h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: pic });
  await new Promise((r) => setTimeout(r, 5));
  h.clock.advance(20_000);
  assert.deepEqual(await away, { turnId: '', queued: true });
});

test('uploads that take past a minute send nothing, so the answer still beats the app giving up', async () => {
  const h = harness({ uploadMs: 25_000 });
  const pics = [1, 2, 3, 4].map((i) => ({ path: `/inbox/${i}.png` }));
  await assert.rejects(h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: pics }), /took too long/);
  assert.equal(h.uploads.length, 3);
  assert.equal(h.calls.filter((c) => c.fn === 'relay:queueCommand').length, 0, 'nothing queued');
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:discardPictures')!.args.storageIds, ['st1', 'st2', 'st3']);
});

test('a last upload that ends past 75 s sends nothing, and a slow queue still answers by 100 s', async () => {
  // Three uploads of 26 s: the third starts at 52 s, inside the minute, and ends at 78 s.
  const late = harness({ uploadMs: 26_000 });
  await assert.rejects(late.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: [1, 2, 3].map((i) => ({ path: `/inbox/${i}.png` })) }), /took too long/);
  assert.equal(late.calls.filter((c) => c.fn === 'relay:queueCommand').length, 0);
  // Uploaded by 72 s and queued: a new thread there waits only what's left of the 100 s.
  const h = harness({ uploadMs: 24_000 });
  const made = h.relay.create('mac-mini', { text: '', runnerId: 'mac-mini', images: [1, 2, 3].map((i) => ({ path: `/inbox/${i}.png` })) });
  await new Promise((r) => setTimeout(r, 5));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'taken' });
  let over = false;
  void made.catch(() => (over = true));
  h.clock.advance(27_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(over, false);
  h.clock.advance(1_000);
  await assert.rejects(made, /hasn't answered yet/);
});

test("pictures uploaded for a command that couldn't be queued are discarded", async () => {
  const h = harness({ queueFails: true });
  await assert.rejects(h.relay.call(T, 'threads.send', { threadId: T, text: 'x', images: [{ path: '/inbox/a.png' }, { path: '/inbox/b.png' }] }), /Convex is away/);
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:discardPictures')!.args, { key: 'owner', storageIds: ['st1', 'st2'] });
});

// 22 Dec 2026: the other Mac had the message, and the app said it couldn't be reached.
test('a send whose confirmation was lost says it may have arrived, and one that was refused or never left does not', async () => {
  const coded = (code: string, syscall?: string) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });
  const drops = (cause: unknown) => async (): Promise<Response> => { throw new TypeError('fetch failed', { cause }); };
  const stalled = (status: number) => new Response(new ReadableStream({ start: (c) => c.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError')) }), { status });
  const cases: { name: string; fetch: () => Promise<Response>; unsure: boolean }[] = [
    { name: 'timed out', fetch: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, unsure: true },
    { name: 'reset while waiting', fetch: drops(coded('ECONNRESET', 'read')), unsure: true },
    { name: 'socket closed', fetch: drops(coded('UND_ERR_SOCKET')), unsure: true },
    { name: 'reply cut short', fetch: async () => new Response('{"status":"succ', { status: 200 }), unsure: true },
    { name: 'reply without a status', fetch: async () => Response.json(null), unsure: true },
    { name: "a proxy's gateway page", fetch: async () => new Response('<html>', { status: 504 }), unsure: true },
    { name: 'a reply with garbled headers', fetch: drops(coded('HPE_INVALID_HEADER_TOKEN')), unsure: true },
    { name: 'a reply with too many headers', fetch: drops(coded('UND_ERR_HEADERS_OVERFLOW')), unsure: true },
    { name: "a proxy's own JSON error", fetch: async () => Response.json({ status: 'error', message: 'upstream timeout' }, { status: 504 }), unsure: true },
    { name: 'the secure connection cut off', fetch: drops(coded('ERR_SSL_UNEXPECTED_EOF_WHILE_READING')), unsure: true },
    // The status said no: a body that then never comes doesn't change that.
    { name: 'not found, its body stalled', fetch: async () => stalled(404), unsure: false },
    { name: "the backend's own failure, its body stalled", fetch: async () => stalled(560), unsure: false },
    { name: 'a good answer, its body stalled', fetch: async () => stalled(200), unsure: true },
    { name: 'no such host', fetch: drops(coded('ENOTFOUND', 'getaddrinfo')), unsure: false },
    { name: 'refused at the door', fetch: drops(coded('ECONNREFUSED', 'connect')), unsure: false },
    // Node gives the AggregateError its first error's code, with no syscall.
    { name: 'no address connected', fetch: drops(Object.assign(new AggregateError([coded('ETIMEDOUT', 'connect'), coded('EHOSTUNREACH', 'connect')]), { code: 'ETIMEDOUT' })), unsure: false },
    { name: 'connect timed out', fetch: drops(coded('UND_ERR_CONNECT_TIMEOUT')), unsure: false },
    { name: 'the backend threw', fetch: async () => Response.json({ status: 'error', errorMessage: 'Server Error' }), unsure: false },
    { name: 'the backend threw, as a 560', fetch: async () => Response.json({ status: 'error', errorMessage: 'Server Error' }, { status: 560 }), unsure: false },
    { name: 'not found', fetch: async () => new Response('<html>', { status: 404 }), unsure: false },
  ];
  for (const c of cases) {
    // Through the real poster, so what it does to the failure is tested too.
    const queueFails = await convexPoster('https://x.convex.cloud', c.fetch as typeof fetch)('mutation', 'relay:queueCommand', {}).then(
      () => assert.fail(`${c.name}: should have failed`),
      (e: unknown) => e as Error,
    );
    const h = harness({ queueFails });
    await assert.rejects(h.relay.call(T, 'threads.send', { threadId: T, text: 'Go' }), (e: RpcError) => {
      assert.deepEqual(e.data, c.unsure ? { mayHaveArrived: true } : undefined, c.name);
      assert.match(e.message, c.unsure ? /mac-mini may still get it/ : /^Couldn't reach mac-mini through Convex: /, c.name);
      return true;
    });
    assert.equal(h.calls.filter((x) => x.fn === 'relay:queueCommand').length, 1, `${c.name}: never queued again`);
    // Only what would be made twice: a stop, or a read, is fine to ask again.
    await assert.rejects(h.relay.call(T, 'threads.interrupt', { threadId: T }), (e: RpcError) => e.data === undefined && /^Couldn't reach mac-mini/.test(e.message), c.name);
  }
});

test("a change answers with the thread, as the app decodes any runner's threads.update", async () => {
  // It answered {} and the app's archive failed with "Key 'thread' not found".
  const h = harness();
  const settle = (i: number) => h.subs.get('relay:commandState')![i]!.onUpdate({ state: 'done' });
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true, verdict: 'worked' });
  await new Promise((r) => setImmediate(r));
  settle(0);
  const { thread } = (await archive) as { thread: Record<string, unknown> };
  assert.equal(thread.id, T);
  assert.equal(thread.runnerId, 'mac-mini');
  assert.equal(thread.title, 'A thread');
  assert.equal(typeof thread.archivedAt, 'string');
  assert.equal(thread.lastSeq, 1, 'still unread');
  const snooze = h.relay.call(T, 'threads.update', { threadId: T, snoozedUntil: 'restart', starred: true, title: 'Renamed' });
  await new Promise((r) => setImmediate(r));
  settle(1);
  await new Promise((r) => setImmediate(r));
  settle(2);
  await new Promise((r) => setImmediate(r));
  settle(3);
  const after = ((await snooze) as { thread: Record<string, unknown> }).thread;
  assert.equal(after.title, 'Renamed');
  assert.equal(after.snoozedUntilRestart, true);
  assert.equal(typeof after.starredAt, 'string');
  assert.equal(after.archivedAt, thread.archivedAt, "the backend's row isn't archived yet, but the archive was done: a later reply mustn't undo it in the app");
  const markSeen = h.relay.call(T, 'threads.markSeen', { threadId: T, seq: 9 });
  await new Promise((r) => setImmediate(r));
  settle(4);
  const seen = ((await markSeen) as { thread: Record<string, unknown> }).thread;
  assert.equal(seen.lastSeq, 0);
  assert.equal(typeof seen.archivedAt, 'string', 'still archived');
  // A minute on, the row has caught up and is the truth again.
  h.clock.advance(61_000);
  const again = h.relay.call(T, 'threads.markSeen', { threadId: T, seq: 9 });
  await new Promise((r) => setImmediate(r));
  settle(5);
  const later = ((await again) as { thread: Record<string, unknown> }).thread;
  assert.equal(later.archivedAt, undefined);
  assert.equal(later.title, 'A thread');
});

test("a change from elsewhere wins once the row shows ours, and one that went through is kept when the next fails", async () => {
  const h = harness();
  let n = 0;
  const answer = async (state: 'done' | 'failed') => {
    await new Promise((r) => setImmediate(r));
    h.subs.get('relay:commandState')![n++]!.onUpdate(state === 'done' ? { state } : { state, note: 'bad time' });
  };
  // Renamed to A from here; the row catches up, then the phone renames it B.
  const rename = h.relay.call(T, 'threads.update', { threadId: T, title: 'A' });
  await answer('done');
  assert.equal(((await rename) as { thread: { title: string } }).thread.title, 'A');
  h.remote.threads[0]!.title = 'A';
  h.remote.threads[0]!.unread = false;
  assert.equal(((await h.relay.call(T, 'threads.markSeen', { threadId: T, seq: 1 })) as { thread: { title: string } }).thread.title, 'A');
  h.remote.threads[0]!.title = 'B';
  assert.equal(((await h.relay.call(T, 'threads.markSeen', { threadId: T, seq: 1 })) as { thread: { title: string } }).thread.title, 'B', "the phone's rename isn't hidden");
  // A rename that goes through, then a snooze that fails: the rename stays.
  const both = h.relay.call(T, 'threads.update', { threadId: T, title: 'C', snoozedUntil: 'not a time' });
  await answer('done');
  await answer('failed');
  await assert.rejects(both, /bad time/);
  assert.equal(((await h.relay.call(T, 'threads.markSeen', { threadId: T, seq: 1 })) as { thread: { title: string } }).thread.title, 'C');
});

test("the sidebar's list keeps an archive made here until the backend's row shows it", async () => {
  // A list sent for some other thread's change, before this row caught up,
  // put the thread just archived back in the inbox.
  const h = harness();
  assert.equal(h.relay.overlay(h.remote), h.remote, 'nothing changed here: the list as it is');
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await archive;
  assert.equal(typeof h.relay.overlay(h.remote).threads[0]!.archivedAt, 'string');
  assert.equal(h.remote.threads[0]!.archivedAt, undefined, "the backend's own list isn't changed");
  // The row catches up; then the phone unarchives it, and that shows.
  h.remote.threads[0]!.archivedAt = at(5);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, at(5));
  delete h.remote.threads[0]!.archivedAt;
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined);
});

test('in-flight archive stays overlaid during the remote command, publishes thread.updated, and clears on failure', async () => {
  const h = harness();
  (h.remote.threads[0] as { waitState?: string }).waitState = 'done';
  const updates = () =>
    (h.published as { method: string; params: { thread?: Record<string, unknown> } }[])
      .filter((n) => n.method === 'thread.updated')
      .map((n) => n.params.thread!);

  // Archive starts; BEFORE the remote runner finishes the command, a stale
  // sidebar snapshot arrives (e.g. another remote thread changed).
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  const mid = h.relay.overlay(h.remote).threads[0] as { archivedAt?: string; waitState?: string };
  assert.equal(typeof mid.archivedAt, 'string', 'in-flight archive is overlaid before finishCommand');
  assert.equal(mid.waitState, undefined, 'stale waitState is dropped while archive is in flight');

  // Command succeeds -> transitions to settling and publishes thread.updated.
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const { thread } = (await archive) as { thread: { archivedAt?: string } };
  assert.equal(typeof thread.archivedAt, 'string');
  assert.equal(typeof updates().at(-1)?.archivedAt, 'string');

  // Unarchive fails -> pending overlay is cleared and authoritative archived row is published.
  h.remote.threads[0]!.archivedAt = at(10);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, at(10));
  const unarchive = h.relay.call(T, 'threads.update', { threadId: T, archived: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined, 'in-flight unarchive overlaid');
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'failed', note: 'runner busy' });
  await assert.rejects(unarchive, /runner busy/);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, at(10), 'failed unarchive cleared');
  assert.equal(updates().at(-1)?.archivedAt, at(10), 'failure publishes authoritative row');
});

test('rapid archive then undo: late archive completion and delayed archive row never flicker back to archived', async () => {
  const h = harness();
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  const undo = h.relay.call(T, 'threads.update', { threadId: T, archived: false });
  await new Promise((r) => setImmediate(r));

  // Archive finishes first while Undo is still in flight: Undo stays in control.
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await archive;
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined);

  // Undo finishes while Convex still shows the pre-Archive unarchived row.
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done' });
  await undo;
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined);

  // Delayed ThreadIndex flush from Archive arrives: Undo settling hides it!
  h.remote.threads[0]!.archivedAt = at(20);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined, 'delayed archive flush does not flicker');

  // Final ThreadIndex flush from Undo arrives: settles to idle, so a later phone archive wins.
  delete h.remote.threads[0]!.archivedAt;
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined);
  h.remote.threads[0]!.archivedAt = at(30);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, at(30), 'subsequent phone archive wins once settled');
});

test('in-flight hibernateWhen stays overlaid until the remote runner answers or fails', async () => {
  const h = harness();
  const p = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'tomorrow morning' });
  await new Promise((r) => setImmediate(r));
  assert.ok(h.relay.overlay(h.remote).threads[0]!.snoozedUntil, 'hibernated in overlay while model runs');
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'failed', note: 'No time in that' });
  await assert.rejects(p, /No time in that/);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.snoozedUntil, undefined, 'cleared on failure');
});

test('hibernateWhen keeps PUT_AWAY if a prior snooze expires before the new wake time flushes', async () => {
  const h = harness();
  h.remote.threads[0]!.snoozedUntil = at(60);
  const p = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'next week' });
  await new Promise((r) => setImmediate(r));
  // Prior snooze expires while the remote LLM is running.
  delete h.remote.threads[0]!.snoozedUntil;
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(500);
  }
  const { thread } = (await p) as { thread: { snoozedUntil?: string; snoozedUntilRestart?: boolean } };
  assert.equal(thread.snoozedUntilRestart, true, 'must stay put away instead of waking');
  assert.ok(h.relay.overlay(h.remote).threads[0]!.snoozedUntil, 'overlay stays hibernated');
});

test('multi-field threads.update shields all requested fields upfront and cancels remaining on partial failure', async () => {
  const h = harness();
  const p = h.relay.call(T, 'threads.update', { threadId: T, title: 'Renamed', archived: true });
  await new Promise((r) => setImmediate(r));
  // While the first command (title) is still in flight, archivedAt is already shielded too.
  const mid = h.relay.overlay(h.remote).threads[0]!;
  assert.equal(mid.title, 'Renamed');
  assert.equal(typeof mid.archivedAt, 'string');
  // First command fails -> BOTH title and archivedAt are cancelled cleanly.
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'failed', note: 'boom' });
  await assert.rejects(p, /boom/);
  assert.equal(h.relay.overlay(h.remote).threads[0]!.title, 'A thread');
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined);
});

test('same-login model pick on an older remote runner omitting result.model keeps the picked model', async () => {
  const h = harness({ apiVersion: 77 });
  const p = h.relay.call(T, 'threads.update', { threadId: T, model: 'opus' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const { thread } = (await p) as { thread: { model?: string } };
  assert.equal(thread.model, 'opus');
  assert.equal(h.relay.overlay(h.remote).threads[0]!.model, 'opus');
});

test('hibernateWhen waits past an intermediate UNTIL_RESTART flush for the real LLM wake time', async () => {
  const h = harness();
  const p = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'tomorrow morning' });
  await new Promise((r) => setImmediate(r));
  // Remote runner writes intermediate UNTIL_RESTART while LLM thinks.
  h.remote.threads[0]!.snoozedUntil = '9999-12-31T00:00:00.000Z';
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await new Promise((r) => setImmediate(r));
  // One tick later, real LLM wake timestamp flushes to Convex.
  h.remote.threads[0]!.snoozedUntil = at(7200);
  h.clock.advance(250);
  const { thread } = (await p) as { thread: { snoozedUntil?: string; snoozedUntilRestart?: boolean } };
  assert.equal(thread.snoozedUntil, at(7200), 'waited past intermediate UNTIL_RESTART for real wake time');
  assert.equal(thread.snoozedUntilRestart, undefined);
});

test('rapid Archive -> Undo where Undo fails after Archive succeeded keeps Archive shielded on Relay', async () => {
  const h = harness();
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  const undo = h.relay.call(T, 'threads.update', { threadId: T, archived: false });
  await new Promise((r) => setImmediate(r));

  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await archive;
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'failed', note: 'runner offline' });
  await assert.rejects(undo, /runner offline/);
  assert.equal(typeof h.relay.overlay(h.remote).threads[0]!.archivedAt, 'string', 'Archive settling shield restored');
});

test('rapid login switch followed by model pick does not let late login reply clobber settled model', async () => {
  const h = harness({ apiVersion: 112 });
  const login = h.relay.call(T, 'threads.update', { threadId: T, accountId: 'claude-2' });
  await new Promise((r) => setImmediate(r));
  // accountId is armed while in flight.
  assert.equal(h.relay.overlay(h.remote).threads[0]!.accountId, 'claude-2');

  const pick = h.relay.call(T, 'threads.update', { threadId: T, model: 'opus' });
  await new Promise((r) => setImmediate(r));
  // Newer model pick confirms first.
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done', result: { accountId: 'claude-2', model: 'opus' } });
  await pick;
  // Older login switch finishes late returning default sonnet: must NOT overwrite opus!
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', result: { accountId: 'claude-2', model: 'sonnet' } });
  await login;
  assert.equal(h.relay.overlay(h.remote).threads[0]!.model, 'opus');
});

test('hibernateWhen on a remote thread already at UNTIL_RESTART does not pin PUT_AWAY and block wakes', async () => {
  const h = harness();
  h.remote.threads[0]!.snoozedUntil = '9999-12-31T00:00:00.000Z';
  const p = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'when deploy finishes' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(500);
  }
  await p;
  // Thread wakes 5s later -> wake takes effect immediately (not swallowed by a 60s PUT_AWAY).
  delete h.remote.threads[0]!.snoozedUntil;
  assert.equal(h.relay.overlay(h.remote).threads[0]!.snoozedUntil, undefined);
});

test("a change made here drops the row's wait state until the row shows the change", async () => {
  // Hibernated here while that runner's row still said done: the state
  // would have put it back in the inbox (Codex's review, 23 Nov).
  const h = harness();
  (h.remote.threads[0] as { waitState?: string }).waitState = 'done';
  const snooze = h.relay.call(T, 'threads.update', { threadId: T, snoozedUntil: at(9_000_000) });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await snooze;
  const listed = h.relay.overlay(h.remote).threads[0] as { snoozedUntil?: string; waitState?: string };
  assert.equal(typeof listed.snoozedUntil, 'string');
  assert.equal(listed.waitState, undefined);
  // The row catches up with its own state.
  h.remote.threads[0]!.snoozedUntil = listed.snoozedUntil;
  (h.remote.threads[0] as { waitState?: string }).waitState = 'hibernating';
  assert.equal((h.relay.overlay(h.remote).threads[0] as { waitState?: string }).waitState, 'hibernating');
});

test("sharing answers with the link, read from that runner's row once it shows it", async () => {
  let share: { access: string; slug: string } | undefined;
  const h = harness({ row: () => ({ ...idle, ...(share ? { share } : {}) }) });
  const done = async (i: number) => {
    await new Promise((r) => setImmediate(r));
    h.subs.get('relay:commandState')![i]!.onUpdate({ state: 'done' });
  };
  const on = h.relay.call(T, 'threads.share', { threadId: T, access: 'link' });
  await done(0);
  // Its row hasn't caught up the first time it's read: read again a moment later.
  await new Promise((r) => setImmediate(r));
  share = { access: 'link', slug: 'abc' };
  h.clock.advance(1000);
  assert.deepEqual(((await on) as { thread: { share: unknown } }).thread.share, { access: 'link', slug: 'abc' });
  assert.deepEqual(h.calls.filter((c) => c.fn === 'relay:queueCommand').at(-1)!.args, { key: 'owner', runnerId: 'mac-mini', threadId: T, kind: 'share', args: { access: 'link' } });
  // A new link: not done until the slug isn't the old one.
  const fresh = h.relay.call(T, 'threads.share', { threadId: T, access: 'link', newLink: true });
  await done(1);
  await new Promise((r) => setImmediate(r));
  share = { access: 'link', slug: 'def' };
  h.clock.advance(1000);
  assert.equal(((await fresh) as { thread: { share: { slug: string } } }).thread.share.slug, 'def');
  // Off keeps the slug, so sharing again brings the same link back.
  share = { access: 'off', slug: 'def' };
  const off = h.relay.call(T, 'threads.share', { threadId: T, access: 'off' });
  await done(2);
  assert.deepEqual(((await off) as { thread: { share: unknown } }).thread.share, { access: 'off', slug: 'def' });
  await assert.rejects(h.relay.call(T, 'threads.share', { threadId: T, access: 'people' }), /access must be/);
});

test("a link that never reaches the row says so, rather than showing none", async () => {
  const h = harness();
  const on = h.relay.call(T, 'threads.share', { threadId: T, access: 'link' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const said = assert.rejects(on, /has shared it, but its link hasn't reached Convex yet/);
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(1000);
  }
  await said;
});

test("an open thread's share changing there (the website's New link, Stop sharing) is said to the app", async () => {
  const h = harness({ row: () => ({ ...idle, share: { access: 'link', slug: 'abc' } }) });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const said = () => h.published.filter((n) => (n as { method: string }).method === 'thread.updated').map((n) => (n as { params: { thread: { id: string; runnerId: string; share?: unknown } } }).params.thread);
  // Opened, and it's shared: the app hears so, as the sidebar's rows never say.
  assert.deepEqual(said().map((t) => [t.id, t.runnerId, t.share]), [[T, 'mac-mini', { access: 'link', slug: 'abc' }]]);
  const row = h.subs.get('relay:remoteThread')![0]!;
  row.onUpdate({ ...idle, status: 'running', share: { access: 'link', slug: 'abc' } });
  assert.equal(said().length, 1, 'nothing new about the share, nothing said');
  row.onUpdate({ ...idle, share: { access: 'link', slug: 'def' } });
  row.onUpdate({ ...idle, share: { access: 'people', slug: 'def' } });
  assert.deepEqual(said().slice(1).map((t) => t.share), [{ access: 'link', slug: 'def' }, { access: 'off', slug: 'def' }]);
  // An app that subscribes again (relaunched) hears it again, as it may not know.
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  assert.equal(said().length, 4);
  // A thread never shared says nothing on opening.
  const plain = harness();
  await plain.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  assert.equal(plain.published.filter((n) => (n as { method: string }).method === 'thread.updated').length, 0);
});

test("stopping a share that Convex doesn't show yet says so, rather than seeming done", async () => {
  const h = harness({ row: () => ({ ...idle, share: { access: 'link', slug: 'abc' } }) });
  const off = h.relay.call(T, 'threads.share', { threadId: T, access: 'off' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const said = assert.rejects(off, /has stopped sharing it, but Convex doesn't show that yet/);
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(1000);
  }
  await said;
});

test('a failed command says why, and an offline runner is said at once', async () => {
  const h = harness();
  const p = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'failed', note: 'No thread' });
  await assert.rejects(p, /No thread/);
  const off = harness({ online: false });
  await assert.rejects(off.relay.call(T, 'threads.send', { threadId: T, text: 'x' }), /mac-mini is offline/);
  assert.equal(off.calls.length, 0);
});

test("a new thread there, a folder there and that runner's logins", async () => {
  const h = harness();
  const made = h.relay.create('mac-mini', { text: 'Start', cwd: '/Users/b/x', runnerId: 'mac-mini' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'new1' });
  assert.equal(((await made) as { thread: { id: string } }).thread.id, 'new1');
  assert.deepEqual(h.calls.at(-1)!.args, { key: 'owner', runnerId: 'mac-mini', kind: 'create', args: { text: 'Start', cwd: '/Users/b/x' } });
  const list = h.relay.listFolder('mac-mini', '/Users/b');
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done', result: { path: '/Users/b', entries: [], truncated: false } });
  assert.deepEqual(await list, { path: '/Users/b', entries: [], truncated: false });
  assert.deepEqual(h.calls.at(-1)!.args.args, { method: 'files.list', params: { path: '/Users/b' } });
  const logins = await h.relay.logins('mac-mini');
  assert.equal(logins.defaults.cwd, '/Users/b/x');
  assert.deepEqual(logins.accounts, [{ id: 'claude-main', provider: 'claude', title: 'Claude', configDir: '' }]);
});

test('an opened tool fills in from its body: its real call, result and diffs, in seqs of their own', () => {
  const bodies = new Map([[14, { state: 'text' as const, text: 'all passed', ok: true, input: JSON.stringify({ command: 'npm test' }), diffs: JSON.stringify([{ path: 'a.ts', hunks: [] }, { path: 'b.ts', hunks: [] }, { path: 'c.ts', hunks: [] }]), images: 2 }]]);
  const ev = relayEvents(T, rows, idle, [], false, 'mac-mini', true, bodies);
  const of = (n: number) => ev.find((e) => e.seq === 14 * SCALE + n) as Record<string, unknown> | undefined;
  assert.equal(of(2)!.type, 'tool.result', 'the stub stays, and is replaced by itemId');
  assert.deepEqual(of(5)!.input, { command: 'npm test' });
  assert.equal(of(5)!.itemId, of(2)!.itemId);
  assert.equal(of(3)!.path, 'a.ts');
  assert.equal(of(4)!.path, 'b.ts');
  assert.match(String(of(6)!.text), /all passed[\s\S]*Also changed: c\.ts[\s\S]*2 pictures are kept on mac-mini/);
  assert.equal(of(6)!.heldBack, undefined, 'nothing more to ask for');
  assert.equal(new Set(ev.map((e) => e.seq)).size, ev.length, 'every seq once');
  assert.deepEqual(ev.map((e) => e.seq), [...ev.map((e) => e.seq)].sort((a, b) => a - b));
});

test("a body that's withheld says so, and one that's missing changes nothing", () => {
  const withheld = relayEvents(T, rows, idle, [], false, 'mac-mini', true, new Map([[14, { state: 'withheld' as const, reason: 'environment' }]]));
  assert.match(String((withheld.find((e) => e.seq === 14 * SCALE + 6) as { text?: string }).text), /can hold secrets/);
  const plain = relayEvents(T, rows, idle, [], false, 'mac-mini');
  for (const body of [null, { state: 'expired' as const }]) assert.deepEqual(relayEvents(T, rows, idle, [], false, 'mac-mini', true, new Map([[14, body]])), plain);
});

test("a card from an older runner keeps its seqs: the body's diffs make way", () => {
  const card = { pending: { approvalId: 'a', kind: 'approval' as const, name: 'Bash', title: 'x', options: [] }, slot: 14 * SCALE + 3 };
  const ev = relayEvents(T, rows, idle, [card], false, 'mac-mini', true, new Map([[14, { state: 'text' as const, text: 'x', diffs: JSON.stringify([{ path: 'a.ts', hunks: [] }]) }]]));
  assert.equal(new Set(ev.map((e) => e.seq)).size, ev.length);
  assert.match(String((ev.find((e) => e.seq === 14 * SCALE + 6) as { text?: string }).text), /Also changed: a\.ts/);
});

test("an agent's archive goes to that runner with by: agent", async () => {
  const h = harness();
  h.subscribed.add(T);
  const done = h.relay.call(T, 'threads.update', { threadId: T, archived: true, archivedBy: 'agent' });
  await new Promise((r) => setImmediate(r));
  for (const s of h.subs.get('relay:commandState') ?? []) s.onUpdate({ state: 'done' });
  await done;
  const q = h.calls.find((c) => c.fn === 'relay:queueCommand')!;
  assert.deepEqual(q.args.args, { archive: true, by: 'agent' });
});

test("Should've shown me on another runner's thread goes with its verdict to a backend of 156, and without to an older one", async () => {
  for (const [apiVersion, args] of [
    [156, { unarchive: true, verdict: 'shouldHaveShown' }],
    [155, { unarchive: true }],
  ] as const) {
    const h = harness({ apiVersion });
    h.subscribed.add(T);
    const done = h.relay.call(T, 'threads.update', { threadId: T, archived: false, verdict: 'shouldHaveShown' });
    await new Promise((r) => setImmediate(r));
    for (const s of h.subs.get('relay:commandState') ?? []) s.onUpdate({ state: 'done' });
    await done;
    const q = h.calls.find((c) => c.fn === 'relay:queueCommand')!;
    assert.deepEqual(q.args.args, args);
  }
});

// Daybreak, 7 Nov 2026 ("Remote Plan first threads silently start with full
// access"): Relay.create forwarded only ask, full and auto, so a Plan first
// thread started on another Mac went with no mode and got full access.
test('a new thread there keeps every mode; Plan first goes as Ask plus a flag, and an unknown mode is refused', async () => {
  const sent = async (permissionMode: unknown) => {
    const h = harness();
    const made = h.relay.create('mac-mini', { text: 'Start', permissionMode });
    await new Promise((r) => setImmediate(r));
    h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', threadId: 'new1' });
    await made;
    return h.calls.filter((c) => c.fn === 'relay:queueCommand').at(-1)!.args.args as Record<string, unknown>;
  };
  for (const mode of ['full', 'ask', 'auto'] as const) assert.deepEqual(await sent(mode), { text: 'Start', permissionMode: mode });
  const plan = await sent('plan');
  assert.deepEqual(plan, { text: 'Start', permissionMode: 'ask', plan: true });
  // What a runner from before Plan first reads of it: Ask, never the full-access default.
  const oldReceiver = (a: Record<string, unknown>) => (a.permissionMode === 'ask' || a.permissionMode === 'full' || a.permissionMode === 'auto' ? a.permissionMode : 'full');
  assert.equal(oldReceiver(plan), 'ask');
  assert.deepEqual(await sent(undefined), { text: 'Start' });
  const h = harness();
  await assert.rejects(h.relay.create('mac-mini', { text: 'Start', permissionMode: 'yolo' }), /permissionMode must be one of/);
  assert.equal(h.calls.filter((c) => c.fn === 'relay:queueCommand').length, 0, 'nothing queued');
});

test("hibernating in words goes as an update with the words, and answers the row once that runner has worked out when", async () => {
  // 7 Nov: "Hibernate until…" on another Mac's thread showed "Hibernating
  // until something happens isn't possible through Convex yet".
  const h = harness();
  const p = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'at the weekend' });
  await new Promise((r) => setImmediate(r));
  const queued = h.calls.find((c) => c.fn === 'relay:queueCommand')!;
  assert.equal(queued.args.kind, 'update');
  // untilRestart: what an older runner, which doesn't read the words, does instead of waking it.
  assert.deepEqual(queued.args.args, { snooze: { said: 'at the weekend', untilRestart: true } });
  // That runner put it away at once, and its row says so before the model answers.
  h.remote.threads[0]!.snoozedUntil = at(3600);
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const { thread } = (await p) as { thread: Record<string, unknown> };
  assert.equal(thread.id, T);
  assert.equal(thread.snoozedUntil, at(3600));
  // The model couldn't say: the note comes back as the error.
  const bad = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'whenever' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'failed', note: "Couldn't work out when to wake it: no time in that" });
  await assert.rejects(bad, /Couldn't work out when/);
  await assert.rejects(h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: '  ' }), /Say when/);
});

test('Not it, keep waiting on another runner\'s thread is its own update, and the row says whose reply it was until then', async () => {
  const h = harness();
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const watch = h.subs.get('relay:remoteThread')![0]!;
  type Told = { params: { thread: { keepWaiting?: unknown; wakeWhen?: unknown } } };
  const updates = () => h.published.filter((event) => (event as { method: string }).method === 'thread.updated') as unknown as Told[];
  const from = { id: 'm1', from: 'Priya', app: 'Slack' };
  watch.onUpdate({ ...idle, keepWaiting: from });
  assert.deepEqual(updates().at(-1)?.params.thread.keepWaiting, from);
  const listed = () => (h.relay.overlay(h.remote).threads[0] as unknown as { keepWaiting?: unknown }).keepWaiting;
  assert.deepEqual(listed(), from, 'the sidebar list keeps it');
  await assert.rejects(h.relay.call(T, 'threads.keepWaiting', { threadId: T }), /id must be/);
  const p = h.relay.call(T, 'threads.keepWaiting', { threadId: T, id: 'm1' });
  await new Promise((r) => setImmediate(r));
  // Put away as it's pressed, so there's nothing to press again.
  assert.equal(listed(), undefined);
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:queueCommand')!.args, { key: 'owner', runnerId: 'mac-mini', threadId: T, kind: 'update', args: { keepWaiting: 'm1' } });
  h.remote.threads[0]!.snoozedUntil = at(3600);
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const { thread } = (await p) as { thread: Record<string, unknown> };
  assert.deepEqual([thread.id, thread.snoozedUntil, thread.keepWaiting], [T, at(3600), undefined]);
  // Its row says whom it waits for, for the waiting card, while it's asleep.
  const wait = { said: 'until Priya sends the test files', person: 'Priya to send the test files', agent: true as const, watched: true as const };
  watch.onUpdate({ ...idle, wakeWhen: wait });
  assert.deepEqual(updates().at(-1)?.params.thread.wakeWhen, wait);
  const waits = () => (h.relay.overlay(h.remote).threads[0] as unknown as { wakeWhen?: unknown }).wakeWhen;
  assert.deepEqual(waits(), wait, 'the sidebar list keeps it');
  delete h.remote.threads[0]!.snoozedUntil;
  assert.equal(waits(), undefined, 'awake there since');
});

test('Not it, keep waiting for a wait with no latest time is answered as soon as the row shows it asleep, and a wake after that shows', async () => {
  // A wait with no latest time has the same far-off time as an interim one,
  // which hibernateWhen waits past for its model's answer.
  const h = harness();
  const NO_LATEST = '9999-12-31T00:00:00.000Z';
  const p = h.relay.call(T, 'threads.keepWaiting', { threadId: T, id: 'm1' });
  await new Promise((r) => setImmediate(r));
  h.remote.threads[0]!.snoozedUntil = NO_LATEST;
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  // Without the clock moving on: it isn't looked at over and over.
  const { thread } = (await Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('still waiting')), 1000))])) as { thread: Record<string, unknown> };
  assert.equal(thread.snoozedUntil, NO_LATEST);
  const listed = () => (h.relay.overlay(h.remote).threads[0] as { snoozedUntil?: unknown }).snoozedUntil;
  assert.equal(listed(), NO_LATEST);
  delete h.remote.threads[0]!.snoozedUntil;
  assert.equal(listed(), undefined, 'the next match wakes it at once');
  // Done before the row has it: looked for briefly, as before.
  const late = harness();
  const q = late.relay.call(T, 'threads.keepWaiting', { threadId: T, id: 'm1' });
  await new Promise((r) => setImmediate(r));
  late.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await new Promise((r) => setImmediate(r));
  late.remote.threads[0]!.snoozedUntil = NO_LATEST;
  late.clock.advance(1000);
  assert.equal(((await q) as { thread: Record<string, unknown> }).thread.snoozedUntil, NO_LATEST);
});

test('Not it, keep waiting for a thread its next message has woken before any row showed it asleep: that row shows as it is', async () => {
  const h = harness();
  const p = h.relay.call(T, 'threads.keepWaiting', { threadId: T, id: 'm1' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(1000);
  }
  const { thread } = (await p) as { thread: Record<string, unknown> };
  const row = h.relay.overlay(h.remote).threads[0] as { snoozedUntil?: unknown };
  assert.deepEqual([thread.snoozedUntil, row.snoozedUntil], [undefined, undefined], 'not put away over it for a minute more');
});

test("Not it, keep waiting refused on another runner says why, and the thread is awake again", async () => {
  const h = harness();
  const p = h.relay.call(T, 'threads.keepWaiting', { threadId: T, id: 'm1' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'failed', note: "That message isn't the one that woke this thread any more." });
  await assert.rejects(p, /isn't the one that woke this thread any more/);
  assert.equal((h.relay.overlay(h.remote).threads[0] as { snoozedUntil?: unknown }).snoozedUntil, undefined);
});

test('hibernating in words: done before the row has its time still answers it as put away', async () => {
  // Codex's review: done can beat the row, and the app then put an awake row over its guess.
  const h = harness();
  const p = h.relay.call(T, 'threads.hibernateWhen', { threadId: T, said: 'tomorrow morning' });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(1000);
  }
  const { thread } = (await p) as { thread: Record<string, unknown> };
  assert.equal(thread.snoozedUntilRestart, true);
  assert.ok(thread.snoozedUntil);
  // Later replies keep it put away until a snoozed row comes, then show the row's time.
  assert.equal((h.relay as any).summary(T).snoozedUntilRestart, true);
  h.remote.threads[0]!.snoozedUntil = at(7200);
  assert.equal((h.relay as any).summary(T).snoozedUntil, at(7200));
});

// docs/parity.md showed reply buttons and slash commands working from the
// phone and not from the Mac on a Cloud box or mac-mini thread. The relay answers
// buttons.list from the rows' buttons (backend API 68), and presses and lists
// with the commands the phone sends.
test("a thread there's reply buttons come from its rows, and pressing one presses it there", async () => {
  const withButtons: RelayRow[] = [
    ...rows,
    { seq: 16, role: 'assistant', text: '[Fix it](button:abcd1234) [Tell them](button:efgh5678)', turn: 'bbbb2222', at: at(22), buttons: [
      { id: 'abcd1234', title: 'Fix it', kind: 'start', target: 'threadbear' },
      { id: 'efgh5678', title: 'Tell them', kind: 'send', target: 'Deploy', failed: 'that thread has gone' },
    ] },
  ];
  const h = harness({ rows: withButtons });
  const listed = (await h.relay.call(T, 'buttons.list', { threadId: T })) as { buttons: Record<string, unknown>[] };
  assert.deepEqual(listed.buttons.map((b) => [b.id, b.title, Boolean(b.start), Boolean(b.send), (b.failed as { error?: string } | undefined)?.error]), [
    ['abcd1234', 'Fix it', true, false, undefined],
    ['efgh5678', 'Tell them', false, true, 'that thread has gone'],
  ]);
  // Never the brief: the rows don't have it.
  assert.equal((listed.buttons[0]!.start as { text: string }).text, '');
  const press = h.relay.call(T, 'buttons.press', { threadId: T, buttonId: 'abcd1234' });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:queueCommand')!.args, { key: 'owner', runnerId: 'mac-mini', threadId: T, kind: 'press', args: { buttonId: 'abcd1234' } });
  h.subs.get('relay:commandState')!.at(-1)!.onUpdate({ state: 'taken' });
  h.subs.get('relay:commandState')!.at(-1)!.onUpdate({ state: 'done', threadId: 'started1' });
  const pressed = (await press) as { button: { id: string; pressed?: { threadId: string } } };
  assert.equal(pressed.button.id, 'abcd1234');
  assert.equal(pressed.button.pressed?.threadId, 'started1');
  // A press that failed there says why.
  const failing = h.relay.call(T, 'buttons.press', { threadId: T, buttonId: 'efgh5678' });
  await new Promise((r) => setTimeout(r, 5));
  h.subs.get('relay:commandState')!.at(-1)!.onUpdate({ state: 'failed', note: 'Thread not found' });
  await assert.rejects(failing, /Thread not found/);
});

test("a thread there's slash commands are that runner's list", async () => {
  const h = harness();
  const list = h.relay.call(T, 'threads.commands', { threadId: T });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.calls.find((c) => c.fn === 'relay:queueCommand')!.args.kind, 'slashCommands');
  h.subs.get('relay:commandState')!.at(-1)!.onUpdate({ state: 'done', result: [{ name: 'review', description: 'Review the diff' }] });
  assert.deepEqual(await list, { commands: [{ name: 'review', description: 'Review the diff' }] });
});

test('an older backend says buttons and slash commands need it updated, and queues nothing', async () => {
  const h = harness({ apiVersion: 67 });
  await assert.rejects(h.relay.call(T, 'buttons.press', { threadId: T, buttonId: 'abcd1234' }), /backend is updated/);
  await assert.rejects(h.relay.call(T, 'threads.commands', { threadId: T }), /backend is updated/);
  assert.deepEqual(await h.relay.call(T, 'buttons.list', { threadId: T }), { buttons: [] });
  assert.equal(h.calls.filter((c) => c.fn === 'relay:queueCommand').length, 0);
});

// The done card's loose ends ride on the thread's row in the remote list
// (overlay), for the relay's own turn.completed seq, and only when the row
// says they're from that turn: a newer turn's row can come before its
// messages, and its loose ends aren't the older card's (Codex's review, 12 Nov).
test("a thread's loose ends go on its row in the list, for its own turn's card only", async () => {
  const ends = [{ kind: 'scheduled', text: 'Look at how the experiment went', at: '2026-11-15T01:30:00.000Z' }];
  const doneRows: RelayRow[] = [
    { seq: 3, role: 'user', text: 'Check it in', turn: 'aaaa1111', at: at(0) },
    { seq: 6, role: 'assistant', text: 'Checked it in.', turn: 'aaaa1111', at: at(2) },
  ];
  for (const [cardTurn, shown] of [['aaaa1111', true], ['bbbb2222', false], [undefined, false]] as const) {
    const h = harness({ rows: doneRows, row: () => ({ ...idle, looseEnds: ends, ...(cardTurn ? { cardTurn } : {}) }) });
    const { events } = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: { seq: number; type: string }[] };
    const end = events.filter((e) => e.type === 'turn.completed').at(-1)!;
    const listed = h.relay.overlay(h.remote).threads.find((t) => t.threadId === T) as { looseEnds?: { seq: number; ends: unknown[] } };
    if (shown) assert.deepEqual(listed.looseEnds, { seq: end.seq, ends }, String(cardTurn));
    else assert.equal(listed.looseEnds, undefined, String(cardTurn));
  }
});

// The app opens the thread with threads.subscribe and reads the done
// card's loose ends off the thread.updated that follows: nothing else
// comes once the thread has settled. The nightly parity run (14 Nov) found
// the GPUI app's done card without them.
test("opening a thread tells the app its done card's loose ends", async () => {
  const ends = [{ kind: 'scheduled', text: 'Look at how the experiment went', at: '2026-11-15T01:30:00.000Z' }];
  const doneRows: RelayRow[] = [
    { seq: 3, role: 'user', text: 'Check it in', turn: 'aaaa1111', at: at(0) },
    { seq: 6, role: 'assistant', text: 'Checked it in.', turn: 'aaaa1111', at: at(2) },
  ];
  const h = harness({ rows: doneRows, row: () => ({ ...idle, looseEnds: ends, cardTurn: 'aaaa1111' }) });
  h.subscribed.add(T);
  const reply = (await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 })) as { events: { seq: number; type: string }[] };
  await new Promise((r) => setTimeout(r, 10));
  const end = reply.events.filter((e) => e.type === 'turn.completed').at(-1);
  assert.ok(end, JSON.stringify(reply.events.map((e) => e.type)));
  const told = (h.published as { method: string; params: { thread?: { looseEnds?: unknown } } }[]).filter((n) => n.method === 'thread.updated').map((n) => n.params.thread?.looseEnds).filter(Boolean);
  assert.deepEqual(told.at(-1), { seq: end.seq, ends });
});

// A plan answered while this Mac wasn't looking, with more than a tail's
// rows since: its decision is on a row the tail doesn't cover, so it's read
// again (Codex's review, 12 Nov).
test("a waiting plan older than the tail is read again, and its decision reaches the app", async () => {
  const plan: RelayRow = { seq: 4, role: 'assistant', text: '# Bots', plan: true, turn: 'aaaa1111', at: at(1) };
  const held = [{ seq: 2, role: 'user' as const, text: 'Plan it', turn: 'aaaa1111', at: at(0) }, plan];
  const backend = { rows: held as RelayRow[] };
  const h = harness({ rows: backend.rows });
  h.subscribed.add(T);
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  // Answered there: its row now says so, and twenty rows have come since.
  backend.rows.splice(0, backend.rows.length, { ...plan, planDecision: 'go' });
  const tail: RelayRow[] = Array.from({ length: 15 }, (_, i) => ({ seq: 30 + i, role: 'tool' as const, text: `step ${i}`, toolKind: 'read', turn: 'aaaa1111', at: at(10 + i) }));
  const sub = h.subs.get('relay:remoteTail')![0]!;
  sub.onUpdate({ messages: tail, hasMore: false });
  await new Promise((r) => setTimeout(r, 10));
  const sent = (h.published as { method: string; params: { event?: { type: string; decision?: string } } }[]).map((n) => n.params.event).filter(Boolean);
  assert.ok(sent.some((e) => e!.type === 'plan.resolved' && e!.decision === 'go'), JSON.stringify(sent.map((e) => e!.type)));
});

// Daybreak 12 Nov (finding 105): another runner can write tens of thousands
// of tiny plan rows to its own thread. Once this Mac had the thread open, a
// refresh read them all, held them all, and rebuilt every event (each plan
// copying every row after it) on each read, taking this runner's event loop
// for seconds per call. Now a watch holds MAX_HELD rows at most, the newest,
// and a read of a page is quick however many came.
test("a flood of another runner's rows is held to the newest few thousand, and reading stays quick", async () => {
  const backend: RelayRow[] = [{ seq: 1, role: 'user', text: 'Plan it', turn: 'aaaa1111', at: at(0) }];
  const h = harness({ paged: true, rows: backend });
  await h.relay.call(T, 'threads.events', { threadId: T, limit: 1 });
  for (let i = 0; i < 40_000; i++) backend.push({ seq: 2 + i, role: 'assistant', text: 'p', plan: true, turn: 'aaaa1111', at: at(1) });
  // Not subscribed and read over two seconds ago: the next read refreshes.
  h.clock.advance(3000);
  const first = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 1 })) as { events: { seq: number; type: string }[] };
  assert.ok(h.relay.status().held <= MAX_HELD + 1000, `held ${h.relay.status().held}`);
  // The newest row's is what's shown (its turn's end, as the thread is idle).
  assert.ok(first.events[0]!.seq >= 40_001 * SCALE, `seq ${first.events[0]!.seq}`);
  // A read of what's held, as each one after it is. CPU time, the best of
  // up to five, under 500 ms: one takes 25 to 40 ms on an idle machine, but
  // a busy Linux follower's update build saw 200 (17 Nov), and the reads
  // this replaced took seconds each, so it still tells the two apart.
  let ms = Infinity;
  for (let i = 0; i < 5 && ms >= 500; i++) {
    const before = process.cpuUsage();
    await h.relay.call(T, 'threads.events', { threadId: T, limit: 1 });
    const d = process.cpuUsage(before);
    ms = Math.min(ms, (d.user + d.system) / 1000);
  }
  assert.ok(ms < 500, `a read took ${ms.toFixed(1)} ms of CPU`);
  // Scrolling back reads what was dropped again.
  const older = (await h.relay.call(T, 'threads.events', { threadId: T, beforeSeq: first.events[0]!.seq, limit: 200 })) as { events: unknown[] };
  assert.ok(older.events.length > 0);
});

// Codex's review of that fix: trimming dropped every seq the app had been
// given, and emit, seeing none, sent nothing more; scrolling back held rows
// past the cap; and each new card another runner put on its row stayed,
// each costing a copy of the rows on every read.
test('after a gap bigger than the cap is filled, new rows still reach the app', async () => {
  const backend: RelayRow[] = [{ seq: 1, role: 'user', text: 'Go', turn: 'aaaa1111', at: at(0) }];
  const h = harness({ paged: true, rows: backend, row: () => ({ runnerId: 'mac-mini', status: 'running' }) });
  h.subscribed.add(T);
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  for (let i = 0; i < 8_000; i++) backend.push({ seq: 2 + i, role: 'assistant', text: 'p', turn: 'aaaa1111', at: at(1) });
  const tail = h.subs.get('relay:remoteTail')![0]!;
  tail.onUpdate({ messages: backend.slice(-15), hasMore: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(h.relay.status().held <= MAX_HELD + 1000, `held ${h.relay.status().held}`);
  const count = h.published.length;
  assert.ok(count > 0, 'the filled rows went out');
  backend.push({ seq: 9_000, role: 'user', text: 'Still here', turn: 'bbbb2222', at: at(5) });
  tail.onUpdate({ messages: backend.slice(-15), hasMore: true });
  await new Promise((r) => setTimeout(r, 20));
  const sent = h.published.slice(count).map((n) => (n as { params: { event: { type: string; text?: string } } }).params.event);
  assert.ok(sent.some((e) => e.type === 'user.message' && e.text === 'Still here'), 'the next row still reaches the app');
});

test('scrolling back stops holding more once twice the cap is held', async () => {
  const backend: RelayRow[] = Array.from({ length: 30_000 }, (_, i) => ({ seq: 1 + i, role: 'assistant' as const, text: 'p', turn: 'aaaa1111', at: at(1) }));
  const h = harness({ paged: true, rows: backend });
  let page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 200 })) as { events: { seq: number }[] };
  for (let n = 0; n < 200 && page.events.length; n++) {
    page = (await h.relay.call(T, 'threads.events', { threadId: T, beforeSeq: page.events[0]!.seq, limit: 2000 })) as { events: { seq: number }[] };
  }
  assert.ok(h.relay.status().held <= 2 * MAX_HELD + 1000, `held ${h.relay.status().held}`);
});

test("cards another runner keeps putting on its row are held to the newest few hundred", async () => {
  let n = 0;
  const h = harness({ row: () => ({ runnerId: 'mac-mini', status: 'waiting', pendingApproval: { approvalId: `ap${n}`, kind: 'approval', name: 'Bash', title: 'Run', options: ['allow', 'deny'] } }) });
  h.subscribed.add(T);
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const row = h.subs.get('relay:remoteThread')![0]!;
  for (n = 0; n < 1_000; n++) row.onUpdate({ runnerId: 'mac-mini', status: 'waiting', pendingApproval: { approvalId: `ap${n}`, kind: 'approval', seq: 14, name: 'Bash', title: 'Run', options: ['allow', 'deny'] } });
  // With rising seqs too, so each goes out to the app (Codex's second
  // review): what's been given stays as small as the cards held.
  for (; n < 2_000; n++) {
    row.onUpdate({ runnerId: 'mac-mini', status: 'waiting', pendingApproval: { approvalId: `ap${n}`, kind: 'approval', seq: 100 + n, name: 'Bash', title: 'Run', options: ['allow', 'deny'] } });
    await new Promise((r) => setImmediate(r));
  }
  n = 1_999;
  const given = (h.relay as unknown as { watches: Map<string, { given: Set<number> }> }).watches.get(T)!.given;
  assert.ok(given.size <= 2 * MAX_CARDS + 50, `${given.size} seqs given held`);
  const page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 2000 })) as { events: { type: string; approvalId?: string }[] };
  const cards = page.events.filter((e) => e.type === 'approval.requested');
  assert.ok(cards.length <= MAX_CARDS, `${cards.length} cards`);
  assert.ok(cards.some((e) => e.approvalId === 'ap1999'), 'the open one stays');
});

// A watch started in the moment before this runner's first heartbeat (its
// cached backend version still the old one) asked for no login notes, and a
// live query keeps the arguments it was started with: the thread would go on
// showing none until it was closed and opened again (Codex's review, 13 Nov).
test('a watch from before the backend had login notes asks for them once it does', async () => {
  const opts: HarnessOpts = { apiVersion: 77 };
  const h = harness(opts);
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const tails = () => h.subs.get('relay:remoteTail')!;
  assert.equal(tails().length, 1);
  assert.equal('notes' in tails()[0]!.args, false, 'an older backend refuses an argument it does not know');
  const page = await h.relay.call(T, 'threads.events', { threadId: T });
  assert.ok(page);
  assert.ok(h.calls.filter((c) => c.fn === 'relay:remoteMessages').every((c) => !('notes' in c.args)));
  opts.apiVersion = 78;
  tails()[0]!.onUpdate({ messages: rows.slice(-2), hasMore: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(tails().length, 2, 'watched again');
  assert.equal(tails()[0]!.closed, true);
  assert.equal(tails()[1]!.args.notes, true);
  assert.equal(h.subs.get('relay:remoteThread')!.at(-1)!.closed, false);
  // The note in the new watch's tail shows, and nothing watches a third time.
  const moved: RelayRow = { seq: 15, role: 'note', text: 'Moved to alex@example.org: alex@example.net hit its 5-hour limit.', startedThreadId: 'th_new', at: at(30) };
  tails()[1]!.onUpdate({ messages: [...rows.slice(-2), moved], hasMore: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(tails().length, 2);
  const { events } = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: { type: string; text?: string; login?: boolean; startedThreadId?: string }[] };
  const note = events.find((e) => e.type === 'system.note');
  assert.equal(note?.text, moved.text);
  assert.equal(note?.startedThreadId, 'th_new', "a follow-up's note still opens its thread");
  assert.equal(note?.login, true);
});

// Daybreak 113: the RPC server checks a send's runnerId against this, so it
// must be the runner `call` really sends to.
test('ownerOf names the runner a request goes to, following a move', async () => {
  const h = harness();
  assert.equal(h.relay.ownerOf(T), 'mac-mini');
  assert.equal(h.relay.ownerOf('not-listed'), undefined);
  await h.relay.call(T, 'threads.events', { threadId: T });
  h.remote.runners.push({ id: 'cloud', name: 'cloud', online: true, lastSeenAt: at(0) });
  h.remote.threads[0] = { ...h.remote.threads[0]!, runnerId: 'cloud' };
  assert.equal(h.relay.ownerOf(T), 'cloud');
  // And the open watch sends there too, not to the runner it was opened for.
  void h.relay.call(T, 'threads.interrupt', { threadId: T }).catch(() => {});
  await patiently(() => h.calls.some((c) => c.fn === 'relay:queueCommand'));
  assert.equal(h.calls.find((c) => c.fn === 'relay:queueCommand')?.args.runnerId, 'cloud');
  h.remote.threads.length = 0;
  assert.equal(h.relay.ownerOf(T), undefined);
});

// Daybreak finding 134 (15 Nov 2026): a runner key could store a message
// under a seq that's NaN, an infinity, a fraction, negative or past 2^53,
// which the relay sorted, keyed and multiplied into event ids.
const BAD_SEQS = [NaN, Infinity, -Infinity, 1.5, -1, 2 ** 53, MAX_RELAY_SEQ + 1];

test('a seq is a whole number from 0 to MAX_RELAY_SEQ, and the greatest still makes distinct exact event ids', () => {
  for (const bad of BAD_SEQS) assert.equal(isRelaySeq(bad), false, String(bad));
  for (const good of [0, 1, 119, MAX_RELAY_SEQ]) assert.equal(isRelaySeq(good), true);
  const top = MAX_RELAY_SEQ * SCALE;
  const ids = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => top + k);
  assert.ok(ids.every((n) => Number.isSafeInteger(n)));
  assert.deepEqual(JSON.parse(JSON.stringify(ids)), ids);
  assert.equal(new Set(ids).size, 8);
  const below = (MAX_RELAY_SEQ - 1) * SCALE + 7;
  assert.ok(below < top, "the row before's ids stay below");
});

test('rows with a bad seq are left out of a page, a tail and the events, and the rest of the thread shows', async () => {
  const bad = BAD_SEQS.map((seq, i) => ({ seq, role: 'assistant', text: `bad ${i}`, at: at(1) }) as RelayRow);
  // relayEvents on its own.
  const events = relayEvents(T, [...bad, ...rows], idle, [], false, 'mac-mini');
  assert.deepEqual(events, relayEvents(T, rows, idle, [], false, 'mac-mini'));
  // Through a page read from the backend, and a tail.
  const h = harness({ rows: [bad[0]!, ...rows, ...bad.slice(1)] });
  const page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 200 })) as { events: { seq: number; text?: string }[] };
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => Number.isSafeInteger(e.seq) && e.seq >= 0), JSON.stringify(page.events.map((e) => e.seq)));
  assert.ok(!page.events.some((e) => String(e.text ?? '').startsWith('bad ')));
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ runnerId: 'mac-mini', status: 'running' });
  h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [...bad, { seq: 20, role: 'user', text: 'More', turn: 'cccc3333', at: at(30) }], hasMore: true });
  await new Promise((r) => setImmediate(r));
  const published = h.published.map((n) => (n as { params: { event: { seq: number; type: string; text?: string } } }).params.event);
  assert.deepEqual(published.map((e) => `${e.seq}:${e.type}`), ['160:turn.started', '161:user.message']);
});

// R15 (2 Dec 2026): the card's own seq on a thread row (pendingApproval.seq)
// is a runner key's to write too. Neither a bad one nor a row's own seq
// (whose event it would take, hiding that message) may place the card: it
// goes where an older runner's card without a seq goes, after the newest row.
test("an open card's seq that isn't one, or is a row's, places it as an older runner's would", async () => {
  const card = (seq?: number) => ({ runnerId: 'mac-mini', status: 'waiting', pendingApproval: { approvalId: 'ap1', kind: 'approval' as const, ...(seq === undefined ? {} : { seq }), name: 'Bash', title: 'Run', options: ['allow', 'deny'] } });
  const shown = async (seq?: number) => {
    const h = harness({ row: () => card(seq) });
    const page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 200 })) as { events: { seq: number; type: string }[] };
    return page.events.map((e) => `${e.seq}:${e.type}`);
  };
  const older = await shown(undefined);
  assert.ok(older.includes(`${14 * SCALE + 3}:approval.requested`), older.join(' '));
  for (const bad of [...BAD_SEQS, 0, 12, 14]) assert.deepEqual(await shown(bad), older, String(bad));
  // A good one still goes where it says.
  assert.ok((await shown(13)).includes(`${13 * SCALE + 1}:approval.requested`));
  // Nor another card's (Gemini's review): the second would be dropped as
  // a seq already given.
  const h = harness({ row: () => card(13) });
  await h.relay.call(T, 'threads.events', { threadId: T, limit: 200 });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ ...card(13), pendingApproval: { ...card(13).pendingApproval, approvalId: 'ap2' } });
  const page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 200 })) as { events: { seq: number; type: string }[] };
  const cards = page.events.filter((e) => e.type === 'approval.requested').map((e) => e.seq);
  assert.equal(new Set(cards).size, 2, cards.join(' '));
});

// Pictures in another runner's messages (backend API 87, 17 Nov 2026): one
// pasted on the MacBook into a Mac mini thread reached the Mac mini and
// showed on the MacBook as a message with no picture. That runner puts its
// pasted pictures up for the phone already, and its row says how many the
// message came with (`pictures`); the relay reads them (relay:picturesAtSeqs).
const PICTURES = 87;
const NOW = Date.parse('2026-10-26T12:00:00.000Z'); // FakeClock's start
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
const pic = (seq: number, n: number) => ({ seq, n, path: `/Users/b/inbox/p${seq}-${n}.png`, url: `https://files.example/p${seq}-${n}`, mediaType: 'image/png', width: 40, height: 30 });
const shown = (seq: number, n: number) => ({ path: `/Users/b/inbox/p${seq}-${n}.png`, mediaType: 'image/png', width: 40, height: 30 });
const place = (seq: number, n: number) => ({ path: `threadbear-relay:${T}/${seq}/Picture ${n}`, mediaType: 'image/png' });
const pictureRows: RelayRow[] = [
  { seq: 3, role: 'user', text: 'Compare [Picture 2] with this\n\n[1 picture]', pictures: 2, turn: 'aaaa1111', at: ago(3600) },
  { seq: 5, role: 'assistant', text: 'Done', summary: true, turn: 'aaaa1111', at: ago(3590) },
];
const pictureCalls = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.fn === 'relay:picturesAtSeqs');
type Shown = { seq: number; type: string; text?: string; images?: unknown[] };
const publishedEvents = (h: ReturnType<typeof harness>) => h.published.map((n) => (n as { params: { event: Shown } }).params.event).filter((e) => e);
const newMessage = (h: ReturnType<typeof harness>, more: RelayRow[]) => h.subs.get('relay:remoteTail')![0]!.onUpdate({ messages: [...rows.slice(-2), ...more], hasMore: true });
const firstMessage = async (h: ReturnType<typeof harness>, id = T) => ((await h.relay.call(id, 'threads.events', { threadId: id })) as { events: Shown[] }).events.find((e) => e.type === 'user.message')!;
const settle = () => new Promise((r) => setImmediate(r));

test("a message's pictures come with it in order, and the line counting them goes", async () => {
  const h = harness({ apiVersion: PICTURES, rows: pictureRows, pictures: () => [pic(3, 2), pic(3, 1)] });
  const said = await firstMessage(h);
  assert.equal(said.text, 'Compare [Picture 2] with this');
  assert.deepEqual(said.images, [shown(3, 1), shown(3, 2)]);
  assert.deepEqual(pictureCalls(h).map((c) => c.args), [{ key: 'owner', threadId: T, seqs: [3] }]);
  // Read once for as long as the rows are held.
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  assert.equal(pictureCalls(h).length, 1);
});

test('a backend from before API 87 is never asked, and messages stay as their words', async () => {
  const h = harness({ apiVersion: PICTURES - 1, rows: pictureRows, pictures: () => [pic(3, 1), pic(3, 2)] });
  const said = await firstMessage(h);
  assert.equal(said.text, pictureRows[0]!.text);
  assert.deepEqual(said.images, []);
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 47 });
  newMessage(h, [{ seq: 20, role: 'user', text: '[1 picture]', pictures: 1, turn: 'cccc3333', at: ago(0) }]);
  await settle();
  assert.equal(publishedEvents(h).find((e) => e.seq === 20 * SCALE + 1)?.text, '[1 picture]');
  assert.equal(pictureCalls(h).length, 0);
  assert.equal(h.subs.get('relay:picturesAtSeqs'), undefined);
  await assert.rejects(h.relay.readFile('mac-mini', '/Users/b/inbox/p3-1.png'), /kept there for now/);
  await assert.rejects(h.relay.readFile('mac-mini', place(3, 1).path), /kept there for now/);
});

test('messages without pictures cost no read', async () => {
  const h = harness({ apiVersion: PICTURES });
  const page = (await h.relay.call(T, 'threads.events', { threadId: T, limit: 200 })) as { events: Shown[] };
  assert.deepEqual(page.events.filter((e) => e.type === 'user.message').map((e) => e.images), [[], []]);
  assert.equal(pictureCalls(h).length, 0);
});

test("words alone never make a picture: a literal marker or a typed count line from a runner that says its count", async () => {
  const typed: RelayRow[] = [
    { seq: 3, role: 'user', text: '[Picture 1] and the literal token [Picture 2]', pictures: 1, turn: 'aaaa1111', at: ago(3600) },
    { seq: 4, role: 'user', text: '[Picture 1] see\n\n[300 pictures]', pictures: 1, turn: 'aaaa1111', at: ago(3600) },
  ];
  const h = harness({ apiVersion: PICTURES, rows: typed, pictures: () => [pic(3, 1), pic(4, 1)] });
  const page = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: Shown[] };
  const said = page.events.filter((e) => e.type === 'user.message');
  // The sender's own words and count of pictures, so its bubble gives way (PendingMessage.is_landed_by).
  assert.deepEqual(said.map((e) => e.text), typed.map((r) => r.text));
  assert.deepEqual(said.map((e) => e.images), [[shown(3, 1)], [shown(4, 1)]]);
});

test('a marker cut off with the end of a long message still has its picture', async () => {
  const long: RelayRow[] = [{ seq: 3, role: 'user', text: `${'x'.repeat(8000)}\n\n[cut: the rest is on the Mac]`, pictures: 1, turn: 'aaaa1111', at: ago(3600) }];
  const h = harness({ apiVersion: PICTURES, rows: long, pictures: () => [pic(3, 1)] });
  assert.deepEqual((await firstMessage(h)).images, [shown(3, 1)]);
});

test("a row from a runner that doesn't say its count is read by its words, and shows only what is up", async () => {
  const old: RelayRow[] = [
    { seq: 3, role: 'user', text: 'Look\n\n[2 pictures]', turn: 'aaaa1111', at: ago(3600) },
    { seq: 4, role: 'user', text: 'see [Picture 1] and [Picture 2]', turn: 'aaaa1111', at: ago(3600) },
    { seq: 6, role: 'user', text: 'nothing went up\n\n[1 picture]', turn: 'aaaa1111', at: ago(3600) },
  ];
  const h = harness({ apiVersion: PICTURES, rows: old, pictures: () => [pic(3, 1), pic(3, 2), pic(4, 1)] });
  const page = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: Shown[] };
  const said = page.events.filter((e) => e.type === 'user.message');
  assert.deepEqual(said.map((e) => e.text), ['Look', old[1]!.text, old[2]!.text]);
  // No place for a picture the words may only have named.
  assert.deepEqual(said.map((e) => e.images), [[shown(3, 1), shown(3, 2)], [shown(4, 1)], []]);
});

test("an agent's or a schedule's message quoting a picture marker is not read for pictures", async () => {
  const quoted: RelayRow[] = [
    { seq: 3, role: 'user', text: 'They wrote: this [Picture 1] is wrong\n\n[1 picture]', origin: 'runner', turn: 'aaaa1111', at: ago(60) },
    { seq: 4, role: 'user', text: 'Check [Picture 1]', origin: 'schedule', turn: 'aaaa1111', at: ago(60) },
  ];
  const h = harness({ apiVersion: PICTURES, rows: quoted, pictures: () => [pic(3, 1)] });
  const page = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: Shown[] };
  assert.deepEqual(page.events.filter((e) => e.type === 'user.message').map((e) => e.text), quoted.map((r) => r.text));
  assert.equal(pictureCalls(h).length, 0);
});

test("a picture that isn't up keeps its place, says why when asked, and is found once it is", async () => {
  const rows3: RelayRow[] = [{ seq: 3, role: 'user', text: '[3 pictures]', pictures: 3, turn: 'aaaa1111', at: ago(3600) }];
  let up = [pic(3, 1), pic(3, 3)];
  const h = harness({ apiVersion: PICTURES, rows: rows3, pictures: () => up });
  const said = await firstMessage(h);
  assert.equal(said.text, '');
  assert.deepEqual(said.images, [shown(3, 1), place(3, 2), shown(3, 3)]);
  await assert.rejects(h.relay.readFile('mac-mini', place(3, 2).path), /didn't reach Convex from mac-mini/);
  up = [pic(3, 1), pic(3, 2), pic(3, 3)];
  const late = await h.relay.readFile('mac-mini', place(3, 2).path);
  assert.equal(Buffer.from(late.data, 'base64').toString(), 'bytes at https://files.example/p3-2');
});

test("a message whose pictures never went up shows a place for each, as the count is that runner's own", async () => {
  const h = harness({ apiVersion: PICTURES, rows: pictureRows, pictures: () => [] });
  const said = await firstMessage(h);
  assert.equal(said.text, 'Compare [Picture 2] with this');
  assert.deepEqual(said.images, [place(3, 1), place(3, 2)]);
});

test("a new message goes out at once, in order, with a place for each picture; the app's read of one waits for its upload", async () => {
  let up: unknown[] = [];
  const h = harness({ apiVersion: PICTURES, pictures: () => up });
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ runnerId: 'mac-mini', status: 'running' });
  newMessage(h, [{ seq: 20, role: 'user', text: 'Look\n\n[2 pictures]', pictures: 2, turn: 'cccc3333', at: ago(0) }, { seq: 21, role: 'assistant', text: 'Looking', turn: 'cccc3333', at: ago(0) }]);
  await settle();
  // Not held back: a message given after the reply came late to the app,
  // which then left the sender's own bubble beside it (Codex's review, 18 Nov).
  assert.deepEqual(publishedEvents(h).map((e) => `${e.seq}:${e.type}`), ['160:turn.started', '161:user.message', '169:assistant.text']);
  const said = publishedEvents(h)[1]!;
  assert.equal(said.text, 'Look');
  assert.deepEqual(said.images, [place(20, 1), place(20, 2)]);
  // Its pictures are watched live while they go up.
  const watching = h.subs.get('relay:picturesAtSeqs')!;
  assert.deepEqual(watching[0]!.args, { key: 'owner', threadId: T, seqs: [20] });
  let got: string | undefined;
  const reading = h.relay.readFile('mac-mini', place(20, 1).path).then((f) => (got = Buffer.from(f.data, 'base64').toString()));
  await settle();
  assert.equal(got, undefined, 'waits while it goes up');
  up = [pic(20, 1)];
  watching[0]!.onUpdate(up);
  await reading;
  assert.equal(got, 'bytes at https://files.example/p20-1');
  // The second never goes up: its read gives up when the wait is over.
  const second = h.relay.readFile('mac-mini', place(20, 2).path);
  h.clock.advance(PICTURE_WAIT_MS);
  await assert.rejects(second, /didn't reach Convex from mac-mini/);
  assert.equal(watching[0]!.closed, true);
  // A page read now has the real path of the one that's up.
  const page = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: Shown[] };
  assert.deepEqual(page.events.find((e) => e.seq === 161)!.images, [shown(20, 1), place(20, 2)]);
  assert.equal(publishedEvents(h).filter((e) => e.type === 'user.message').length, 1);
});

test("a row that reaches Convex late is still watched for its pictures, and a sleeping Mac's backlog isn't", async () => {
  const h = harness({ apiVersion: PICTURES, pictures: () => [] });
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  // Sent a minute ago (that runner's flush was held up), and an hour ago (this Mac slept).
  newMessage(h, [{ seq: 18, role: 'user', text: 'Old\n\n[1 picture]', pictures: 1, turn: 'cccc3333', at: ago(3600) }, { seq: 20, role: 'user', text: '[1 picture]', pictures: 1, turn: 'dddd4444', at: ago(60) }]);
  await settle();
  assert.deepEqual(h.subs.get('relay:picturesAtSeqs')![0]!.args.seqs, [20]);
});

test('pictures that go up after the wait are found by a later read, at most once a minute and for ten minutes', async () => {
  let up: unknown[] = [];
  const h = harness({ apiVersion: PICTURES, rows: [{ ...pictureRows[0]!, at: ago(0) }], pictures: () => up });
  assert.deepEqual((await firstMessage(h)).images, [place(3, 1), place(3, 2)]);
  h.clock.advance(PICTURE_WAIT_MS);
  up = [pic(3, 1), pic(3, 2)];
  h.clock.advance(10_000);
  await firstMessage(h);
  assert.equal(pictureCalls(h).length, 1, 'not again within the minute');
  h.clock.advance(30_000);
  assert.deepEqual((await firstMessage(h)).images, [shown(3, 1), shown(3, 2)]);
  assert.equal(pictureCalls(h).length, 2);
  // One that never goes up is asked about for ten minutes, then left to the app's own asking.
  const g = harness({ apiVersion: PICTURES, rows: [{ ...pictureRows[0]!, at: ago(0) }], pictures: () => [] });
  for (let i = 0; i < 30; i++) {
    await firstMessage(g);
    g.clock.advance(60_000);
  }
  assert.ok(pictureCalls(g).length <= 11, `${pictureCalls(g).length} reads`);
  assert.ok(pictureCalls(g).length >= 9, `${pictureCalls(g).length} reads`);
});

test('Convex being away for the pictures read leaves the message as its words, and it is asked again later', async () => {
  let fail = true;
  const h = harness({ apiVersion: PICTURES, rows: pictureRows, pictures: () => {
    if (fail) throw new Error('fetch failed');
    return [pic(3, 1), pic(3, 2)];
  } });
  const said = await firstMessage(h);
  assert.deepEqual(said.images, [place(3, 1), place(3, 2)]);
  fail = false;
  // Not straight away: a backend that's struggling isn't asked on every read.
  await firstMessage(h);
  assert.equal(pictureCalls(h).length, 1);
  h.clock.advance(31_000);
  assert.deepEqual((await firstMessage(h)).images, [shown(3, 1), shown(3, 2)]);
});

test("files.read for another runner answers with a picture the relay holds, one in this runner's inbox, and nothing else", async () => {
  const h = harness({ apiVersion: PICTURES, rows: pictureRows, pictures: () => [pic(3, 1), pic(3, 2)] });
  // Nothing is held until the thread has been read.
  await assert.rejects(h.relay.readFile('mac-mini', '/Users/b/inbox/p3-1.png'), /kept there for now/);
  await h.relay.call(T, 'threads.events', { threadId: T });
  const read = await h.relay.readFile('mac-mini', '/Users/b/inbox/p3-1.png', 16 * 1024 * 1024);
  const bytes = 'bytes at https://files.example/p3-1';
  assert.deepEqual(read, { path: '/Users/b/inbox/p3-1.png', size: bytes.length, modifiedAt: pictureRows[0]!.at, mediaType: 'image/png', data: Buffer.from(bytes).toString('base64'), truncated: false });
  // One bigger than was asked for comes cut, and says so.
  const cut = await h.relay.readFile('mac-mini', '/Users/b/inbox/p3-1.png', 5);
  assert.deepEqual([cut.size, Buffer.from(cut.data, 'base64').toString(), cut.truncated], [bytes.length, 'bytes', true]);
  // A picture in this runner's own inbox: the app's bubble for a message it
  // has just sent draws it from there until that runner shows the message.
  const mine = await h.relay.readFile('mac-mini', '/inbox/a.png');
  assert.deepEqual([Buffer.from(mine.data, 'base64').toString(), mine.mediaType, mine.truncated], ['bytes of /inbox/a.png', 'image/png', false]);
  // Any other path on that Mac, the same path for another runner, and made-up places.
  await assert.rejects(h.relay.readFile('mac-mini', '/Users/b/.ssh/id_ed25519'), /kept there for now/);
  await assert.rejects(h.relay.readFile('cloud', '/Users/b/inbox/p3-1.png'), /kept there for now/);
  await assert.rejects(h.relay.readFile('mac-mini', 'threadbear-relay:not-a-thread/3/Picture 1'), /kept there for now/);
  await assert.rejects(h.relay.readFile('mac-mini', `threadbear-relay:${T}/99/Picture 1`), /kept there for now/);
  await assert.rejects(h.relay.readFile('mac-mini', place(3, 3).path), /kept there for now/);
});

test('a picture answers for the runner its thread has moved to', async () => {
  const h = harness({ apiVersion: PICTURES, rows: pictureRows, pictures: () => [pic(3, 1), pic(3, 2)] });
  await h.relay.call(T, 'threads.events', { threadId: T });
  h.remote.runners.push({ id: 'cloud', name: 'cloud', online: true, lastSeenAt: at(0) });
  h.remote.threads[0] = { ...h.remote.threads[0]!, runnerId: 'cloud' };
  assert.ok((await h.relay.readFile('cloud', '/Users/b/inbox/p3-1.png')).size > 0);
  await assert.rejects(h.relay.readFile('mac-mini', '/Users/b/inbox/p3-1.png'), /kept there for now/);
});

test('the same path in two threads of one runner answers from the thread read last', async () => {
  const same = (url: string) => [{ ...pic(3, 1), path: '/Users/b/inbox/same.png', url }];
  let url = 'https://files.example/first';
  const one: RelayRow[] = [{ seq: 3, role: 'user', text: '[1 picture]', pictures: 1, turn: 'aaaa1111', at: ago(3600) }];
  const h = harness({ apiVersion: PICTURES, rows: one, pictures: () => same(url) });
  h.remote.threads.push({ ...h.remote.threads[0]!, threadId: 'second' });
  await h.relay.call(T, 'threads.events', { threadId: T });
  h.clock.advance(1000);
  url = 'https://files.example/second';
  await h.relay.call('second', 'threads.events', { threadId: 'second' });
  const read = await h.relay.readFile('mac-mini', '/Users/b/inbox/same.png');
  assert.equal(Buffer.from(read.data, 'base64').toString(), 'bytes at https://files.example/second');
});

// Codex's second review (18 Nov): the message can go out (a thread row's
// update emits) while its first lookup is still out, and the app reads its
// place at once; that read waited for nothing and failed, and the app keeps
// a failure until clicked.
test("the app's read of a place made while the first lookup is still out waits for the upload too", async () => {
  let answer!: (v: unknown) => void;
  let first = true;
  let up: unknown[] = [];
  const h = harness({ apiVersion: PICTURES, pictures: () => {
    if (!first) return up;
    first = false;
    return new Promise((r) => (answer = r));
  } });
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  newMessage(h, [{ seq: 20, role: 'user', text: '[1 picture]', pictures: 1, turn: 'cccc3333', at: ago(0) }]);
  await settle();
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ runnerId: 'mac-mini', status: 'running' });
  assert.deepEqual(publishedEvents(h).find((e) => e.seq === 161)?.images, [place(20, 1)]);
  let got: string | undefined;
  const reading = h.relay.readFile('mac-mini', place(20, 1).path).then((f) => (got = Buffer.from(f.data, 'base64').toString()), (e: Error) => (got = `failed: ${e.message}`));
  await settle();
  answer([]);
  await settle();
  await settle();
  assert.equal(got, undefined, 'still waiting for the upload');
  up = [pic(20, 1)];
  h.subs.get('relay:picturesAtSeqs')![0]!.onUpdate(up);
  await reading;
  assert.equal(got, 'bytes at https://files.example/p20-1');
});

// An older runner's row says no count, so its words decide whether to look,
// and it shows only what's up; pictures that go up after its first lookup
// are still found, the same bounded way (Codex's second review, 18 Nov).
test("an older runner's new message is watched and asked about again like any other, without places from its words", async () => {
  let up: unknown[] = [];
  const h = harness({ apiVersion: PICTURES, pictures: () => up });
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  newMessage(h, [{ seq: 20, role: 'user', text: 'Look\n\n[1 picture]', turn: 'cccc3333', at: ago(0) }]);
  await settle();
  assert.deepEqual(publishedEvents(h).find((e) => e.seq === 161)?.images, []);
  assert.deepEqual(h.subs.get('relay:picturesAtSeqs')?.[0]?.args.seqs, [20]);
  h.clock.advance(PICTURE_WAIT_MS);
  up = [pic(20, 1)];
  h.clock.advance(41_000);
  const page = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: Shown[] };
  const said = page.events.find((e) => e.seq === 161)!;
  assert.deepEqual([said.text, said.images], ['Look', [shown(20, 1)]]);
});

// The app reads a summary with no mode as Full access, so one is always
// given: the row's own (API 88), or "unknown" from a runner that doesn't say
// (18 Nov 2026: an Auto thread on the Dell XPS showed as Full access).
test("an open thread's summary carries its row's mode, or unknown", async () => {
  const h = harness({ row: () => ({ ...idle, share: { access: 'link', slug: 'abc' } }) });
  const said = () => h.published.filter((n) => (n as { method: string }).method === 'thread.updated').map((n) => (n as { params: { thread: { permissionMode?: string } } }).params.thread.permissionMode);
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  assert.deepEqual(said(), ['unknown']);
  h.remote.threads[0]!.permissionMode = 'auto';
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  assert.deepEqual(said(), ['unknown', 'auto']);
});

test('a remote summary keeps its pool for the Usage icon', async () => {
  const h = harness({ row: () => ({ ...idle, share: { access: 'link', slug: 'abc' } }) });
  h.remote.threads[0]!.poolId = 'work';
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const update = h.published.find((n) => (n as { method: string }).method === 'thread.updated');
  assert.equal((update as { params: { thread: { poolId?: string } } }).params.thread.poolId, 'work');
});

test('remote usage uses its effective pools, including local defaults', async () => {
  const pools = [{ id: 'claude', title: 'Claude', accountIds: ['claude-main', 'claude-other'] }];
  const h = harness({ apiVersion: 101, usagePools: pools });
  const logins = await h.relay.logins('mac-mini');
  assert.deepEqual(logins.pools, [], 'remote creation still picks a login');
  assert.deepEqual(logins.usagePools, pools);
  assert.deepEqual(h.calls.find((c) => c.fn === 'relay:remotePools')!.args, { key: 'owner', runnerId: 'mac-mini' });
  const old = await harness({ apiVersion: 100 }).relay.logins('mac-mini');
  assert.equal(old.usagePools, undefined);
});

test('forget stops a live relay watch and ignores late Convex callbacks', async () => {
  const h = harness();
  h.subscribed.add(T);
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  assert.equal(h.relay.status().watching, 1);
  const tailSub = h.subs.get('relay:remoteTail')![0]!;
  const rowSub = h.subs.get('relay:remoteThread')![0]!;

  h.relay.forget(T);
  assert.equal(tailSub.closed, true);
  assert.equal(rowSub.closed, true);
  assert.equal(h.relay.status().watching, 0);

  // Even if Convex delivers a late callback after forget, nothing is published.
  const before = h.published.length;
  rowSub.onUpdate({
    runnerId: 'ws-convex-m5',
    status: 'waiting',
    pendingApproval: {
      approvalId: 'ap-stale',
      kind: 'approval',
      seq: 158,
      name: 'Bash',
      title: "long cmd. It can't be shown in full here, so only the Threadbear app on ws-convex-m5 can allow it.",
      options: ['deny'],
      inputSummary: 'cd /x && echo ...',
    },
  });
  tailSub.onUpdate({ messages: [{ seq: 20, role: 'assistant', text: 'late', turn: 'cccc3333', at: at(30) }], hasMore: false });
  assert.equal(h.published.length, before);
});

test('a live row owned by this runner stops the stale relay watch without echoing its card', async () => {
  const h = harness({ ownRunnerId: 'ws-convex-m5' });
  h.subscribed.add(T);
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const tailSub = h.subs.get('relay:remoteTail')![0]!;
  const rowSub = h.subs.get('relay:remoteThread')![0]!;
  const before = h.published.length;

  rowSub.onUpdate({
    runnerId: 'ws-convex-m5',
    status: 'waiting',
    pendingApproval: {
      approvalId: 'ap-own',
      kind: 'approval',
      seq: 158,
      name: 'Bash',
      title: "long cmd. It can't be shown in full here, so only the Threadbear app on ws-convex-m5 can allow it.",
      options: ['deny'],
      inputSummary: 'cd /x && echo ...',
    },
  });

  assert.equal(tailSub.closed, true);
  assert.equal(rowSub.closed, true);
  assert.equal(h.relay.status().watching, 0);
  assert.equal(h.published.length, before);
});

test('forget during an in-flight subscribe rejects cleanly without returning stale events or starting a live watch', async () => {
  let release!: (v: unknown) => void;
  const h = harness({
    readMessages: () => new Promise((r) => (release = r)),
  });
  h.subscribed.add(T);
  const sub = h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  await patiently(() => release !== undefined);
  h.relay.forget(T);
  release({ messages: rows, hasMore: false });
  await assert.rejects(sub, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  assert.equal(h.relay.status().watching, 0);
  assert.equal(h.subs.get('relay:remoteTail'), undefined);
  assert.equal(h.subs.get('relay:remoteThread'), undefined);
  assert.equal(h.published.length, 0);
});

test('forget during in-flight page(), subscribe, buttons.list, or heldBody rejects instead of returning stale watch state', async () => {
  // Loaded watch holding a Deny-only card: if forget() runs while a refresh in
  // threads.events is awaiting Convex, it must reject rather than return stale events.
  let releaseRefresh!: (v: unknown) => void;
  let reads = 0;
  const denyRow: RelayThreadRow = {
    runnerId: 'mac-mini',
    status: 'waiting',
    pendingApproval: { approvalId: 'ap-old', kind: 'approval', seq: 15, name: 'Bash', title: 'Run', options: ['deny'] },
  };
  const h = harness({
    row: () => denyRow,
    readMessages: () => (++reads === 1 ? { messages: rows, hasMore: false } : new Promise((r) => (releaseRefresh = r))),
  });
  const first = (await h.relay.call(T, 'threads.events', { threadId: T })) as { events: { type: string }[] };
  assert.ok(first.events.some((e) => e.type === 'approval.requested'));
  h.clock.advance(3_000);
  const stalePage = h.relay.call(T, 'threads.events', { threadId: T });
  await patiently(() => releaseRefresh !== undefined);
  h.relay.forget(T);
  releaseRefresh({ messages: [], hasMore: false });
  await assert.rejects(stalePage, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);

  // If load() discovers the row is now owned by this runner, both page() and subscribe reject.
  const own = harness({
    ownRunnerId: 'ws-convex-m5',
    row: () => ({ ...denyRow, runnerId: 'ws-convex-m5' }),
  });
  await assert.rejects(own.relay.call(T, 'threads.events', { threadId: T }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  await assert.rejects(own.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 }), (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  assert.equal(own.relay.status().watching, 0);

  // Forget during readPictures() inside threads.subscribe must also reject instead of returning held events.
  let releasePic!: (v: unknown) => void;
  const picSub = harness({
    apiVersion: PICTURES,
    rows: pictureRows,
    row: () => denyRow,
    pictures: () => new Promise((r) => (releasePic = r)),
  });
  const subCall = picSub.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  await patiently(() => releasePic !== undefined);
  picSub.relay.forget(T);
  releasePic([]);
  await assert.rejects(subCall, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  assert.equal(picSub.relay.status().watching, 0);

  // buttons.list and threads.heldBody reject if forgotten mid-await.
  let releaseBody!: (v: unknown) => void;
  const bodyH = harness({ remoteBody: () => new Promise((r) => (releaseBody = r)) });
  await bodyH.relay.call(T, 'threads.events', { threadId: T });
  const bodyCall = bodyH.relay.call(T, 'threads.heldBody', { threadId: T, seq: 5 });
  await patiently(() => releaseBody !== undefined);
  bodyH.relay.forget(T);
  releaseBody({ state: 'text', text: 'ok', ok: true });
  await assert.rejects(bodyCall, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);

  let releaseButtons!: (v: unknown) => void;
  const btnH = harness({ readMessages: () => new Promise((r) => (releaseButtons = r)) });
  const btnCall = btnH.relay.call(T, 'buttons.list', { threadId: T });
  await patiently(() => releaseButtons !== undefined);
  btnH.relay.forget(T);
  releaseButtons({ messages: rows, hasMore: false });
  await assert.rejects(btnCall, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
});

test('forget while readPictures or untilPicture is in flight does not repopulate pictureWait or hang readFile', async () => {
  // Case 1: forget() runs while readPictures() is awaiting Convex and readFile() is waiting on it.
  let answer!: (v: unknown) => void;
  const h = harness({
    apiVersion: PICTURES,
    pictures: () => new Promise((r) => (answer = r)),
  });
  await h.relay.call(T, 'threads.events', { threadId: T });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const watch = (h.relay as unknown as { watches: Map<string, { pictureWait: Map<number, number> }> }).watches.get(T)!;
  newMessage(h, [{ seq: 20, role: 'user', text: '[1 picture]', pictures: 1, turn: 'cccc3333', at: ago(0) }]);
  await patiently(() => answer !== undefined);
  const reading = h.relay.readFile('mac-mini', place(20, 1).path);
  await settle();
  h.relay.forget(T);
  answer([]);
  await assert.rejects(reading, /kept there for now/);
  assert.equal(watch.pictureWait.size, 0, 'forgotten watch must not repopulate pictureWait');
  assert.equal(h.subs.get('relay:picturesAtSeqs'), undefined);

  // Case 2: forget() runs while readFile() is already blocked inside untilPicture().
  const h2 = harness({ apiVersion: PICTURES, pictures: () => [] });
  await h2.relay.call(T, 'threads.events', { threadId: T });
  await h2.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  newMessage(h2, [{ seq: 20, role: 'user', text: '[1 picture]', pictures: 1, turn: 'cccc3333', at: ago(0) }]);
  await settle();
  const picSub = h2.subs.get('relay:picturesAtSeqs')![0]!;
  assert.equal(picSub.closed, false);
  const callsBefore = pictureCalls(h2).length;
  const waiting = h2.relay.readFile('mac-mini', place(20, 1).path);
  await settle();
  h2.relay.forget(T);
  await assert.rejects(waiting, /kept there for now/);
  assert.equal(picSub.closed, true);
  assert.equal(pictureCalls(h2).length, callsBefore, 'does not make a fallback read after forget');
});

test('late remote mutation completions after forget or local adoption do not recreate overrides or publish stale summaries', async () => {
  // Settings mutation: accountId change returns server-picked model via rememberConfirmed().
  const h = harness({ apiVersion: 112 });
  const original = { ...h.remote.threads[0]! };
  const update = h.relay.call(T, 'threads.update', { threadId: T, accountId: 'claude-2' });
  await settle();
  assert.equal(h.relay.overlay(h.remote).threads[0]!.accountId, 'claude-2');

  // Thread moves onto this runner and is forgotten while the remote command is still in flight.
  h.remote.threads.length = 0;
  h.relay.forget(T);
  const publishedBefore = h.published.length;

  // Remote command completes late with a server-picked model.
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', result: { accountId: 'claude-2', model: 'sonnet' } });
  await assert.rejects(update, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  assert.equal(h.published.length, publishedBefore, 'must not publish an empty/default thread.updated over the local thread');
  // Overrides must stay cleared (not recreated by rememberConfirmed).
  h.remote.threads.push({ ...original });
  assert.equal(h.relay.overlay(h.remote), h.remote, 'no stale overrides recreated after forget');

  // Multi-field update (archive) completing late after forget: no override, no thread.updated.
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await settle();
  h.remote.threads.length = 0;
  h.relay.forget(T);
  const pub2 = h.published.length;
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done' });
  await assert.rejects(archive, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  assert.equal(h.published.length, pub2);
  h.remote.threads.push({ ...original });
  assert.equal(h.relay.overlay(h.remote), h.remote);

  // Failed mutation after forget: rejects with the command error without publishing a stale summary.
  const rename = h.relay.call(T, 'threads.update', { threadId: T, title: 'New' });
  await settle();
  h.remote.threads.length = 0;
  h.relay.forget(T);
  const pub3 = h.published.length;
  h.subs.get('relay:commandState')![2]!.onUpdate({ state: 'failed', note: 'gone' });
  await assert.rejects(rename, /gone/);
  assert.equal(h.published.length, pub3);

  // If the thread becomes local even before forget() is called, late completion skips overrides/publish too.
  let local = false;
  const hLocal = harness({ apiVersion: 112, isLocal: (id) => id === T && local });
  const localOriginal = { ...hLocal.remote.threads[0]! };
  const modelChange = hLocal.relay.call(T, 'threads.update', { threadId: T, accountId: 'claude-3' });
  await settle();
  local = true;
  const pub4 = hLocal.published.length;
  hLocal.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done', result: { accountId: 'claude-3', model: 'haiku' } });
  await assert.rejects(modelChange, (e: unknown) => e instanceof RpcError && e.code === ErrorCode.threadNotFound);
  assert.equal(hLocal.published.length, pub4);
  local = false;
  assert.equal(hLocal.relay.overlay({ ...hLocal.remote, threads: [localOriginal] }).threads[0]!.accountId, localOriginal.accountId);
});

test('a late archive reply cannot put a missing remote thread back in the list', async () => {
  const h = harness();
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((resolve) => setImmediate(resolve));
  const removed = h.remote.threads.splice(0);
  const watch = h.subs.get('relay:remoteThread')![0]!;
  watch.onUpdate({ ...idle, pendingReviews: 1 });
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  const { thread } = await archive as { thread: RemoteThread };
  assert.equal(thread.title, 'A thread');
  assert.equal(thread.runnerId, 'mac-mini');
  assert.ok(thread.archivedAt);
  const listUpdates = () => h.published.filter((event) => (event as { method: string }).method === 'thread.updated');
  assert.equal(listUpdates().length, 0);
  h.remote.threads.push(...removed);
  assert.equal(watch.closed, false);
  watch.onUpdate({ ...idle, pendingReviews: 2 });
  assert.ok(listUpdates().length);
});

test('a thread missing at the backend asks the desktop to reconcile its lists', async () => {
  const h = harness({ queueFails: 'missing' });
  await assert.rejects(h.relay.call(T, 'threads.update', { threadId: T, archived: true }),
    (error: unknown) => error instanceof RpcError && error.code === ErrorCode.threadNotFound);
});

test('a share that changes during an index reload reaches the app when the row returns', async () => {
  const h = harness();
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const removed = h.remote.threads.splice(0);
  const share = { access: 'link', slug: 'abc' };
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ ...idle, share });
  assert.equal(h.published.length, 0);
  h.remote.threads.push(...removed);
  h.relay.overlay(h.remote);
  h.relay.overlay(h.remote);
  const updates = h.published as { method: string; params: { thread: { share?: unknown } } }[];
  assert.deepEqual(updates.filter((u) => u.method === 'thread.updated').map((u) => u.params.thread.share), [share]);
});

test('a cached summary during Undo cannot settle it before the delayed archive row arrives', async () => {
  const h = harness();
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  const undo = h.relay.call(T, 'threads.update', { threadId: T, archived: false });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await archive;
  const [row] = h.remote.threads.splice(0);
  h.subs.get('relay:commandState')![1]!.onUpdate({ state: 'done' });
  await undo;
  h.remote.threads.push({ ...row!, archivedAt: at(20) });
  assert.equal(h.relay.overlay(h.remote).threads[0]!.archivedAt, undefined);
});

test('a thread deleted after queueing also asks the desktop to reconcile its lists', async () => {
  const h = harness();
  const archive = h.relay.call(T, 'threads.update', { threadId: T, archived: true });
  await new Promise((r) => setImmediate(r));
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'failed', note: 'That thread has gone.' });
  await assert.rejects(archive, (error: unknown) => error instanceof RpcError && error.code === ErrorCode.threadNotFound);
});

test('a share reply sent during an index gap does not swallow the deferred link', async () => {
  let share = { access: 'link', slug: 'old' };
  const h = harness({ row: () => ({ ...idle, share }) });
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 0 });
  const fresh = h.relay.call(T, 'threads.share', { threadId: T, access: 'link', newLink: true });
  await new Promise((r) => setImmediate(r));
  const removed = h.remote.threads.splice(0);
  share = { access: 'link', slug: 'new' };
  h.subs.get('relay:remoteThread')![0]!.onUpdate({ ...idle, share });
  h.subs.get('relay:commandState')![0]!.onUpdate({ state: 'done' });
  await fresh;
  const before = h.published.length;
  h.remote.threads.push(...removed);
  h.relay.overlay(h.remote);
  const updates = h.published.slice(before) as { method: string; params: { thread: { share?: unknown } } }[];
  assert.deepEqual(updates.filter((u) => u.method === 'thread.updated').map((u) => u.params.thread.share), [share]);
});

test('the Mac still hears a slow cloud wake succeed or fail after a normal send or create would time out', async () => {
  const h = harness();
  h.remote.runners[0]!.wakeUntil = h.clock.now() + 120_000;
  const sent = h.relay.call(T, 'threads.send', { threadId: T, text: 'wake up' });
  const made = h.relay.create('mac-mini', { text: 'new thread' });
  const failure = assert.rejects(sent, /cloud connection/);
  const success = assert.doesNotReject(made);
  await new Promise((r) => setImmediate(r));
  h.clock.advance(70_000);
  const subs = h.subs.get('relay:commandState')!;
  for (const sub of subs) {
    assert.equal(sub.closed, false);
    const command = h.calls.filter((c) => c.fn === 'relay:queueCommand')[subs.indexOf(sub)]!;
    sub.onUpdate(command.args.kind === 'send' ? { state: 'failed', note: 'cloud connection' } : { state: 'done', threadId: 'fresh' });
  }
  await Promise.all([failure, success]);
  assert.equal(subs.length, 2);
});

test("a watched remote thread's own work reaches the app, and goes when it's over", async () => {
  const h = harness();
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const watch = h.subs.get('relay:remoteThread')![0]!;
  type Sent = { waitingForWork?: { what: string } };
  const updates = () => h.published.filter((event) => (event as { method: string }).method === 'thread.updated') as unknown as { params: { thread: Sent } }[];
  h.remote.threads[0]!.waitState = 'job';
  watch.onUpdate({ ...idle, waitState: 'job', working: 'Waiting for the YouTube upload' });
  assert.deepEqual(updates().at(-1)?.params.thread.waitingForWork, { what: 'the YouTube upload' });
  assert.deepEqual((h.relay.overlay(h.remote).threads[0] as Sent).waitingForWork, { what: 'the YouTube upload' }, 'the sidebar list keeps it');
  // A job its CLI runs has its own words.
  watch.onUpdate({ ...idle, waitState: 'job', working: 'npm run build' });
  assert.equal(updates().at(-1)?.params.thread.waitingForWork, undefined);
  watch.onUpdate({ ...idle, waitState: 'job', working: 'Waiting for the YouTube upload' });
  h.remote.threads[0]!.waitState = 'done';
  watch.onUpdate({ ...idle, waitState: 'done' });
  assert.equal(updates().at(-1)?.params.thread.waitingForWork, undefined);
  assert.equal((h.relay.overlay(h.remote).threads[0] as Sent).waitingForWork, undefined);
});

test("a watched remote thread's council stage bar reaches the app as it changes, and goes when it ends", async () => {
  const h = harness();
  await h.relay.call(T, 'threads.subscribe', { threadId: T, afterSeq: 119 });
  const watch = h.subs.get('relay:remoteThread')![0]!;
  const updates = () => h.published.filter((event) => (event as { method: string }).method === 'thread.updated') as unknown as { params: { thread: { council?: { stage: string } } } }[];
  const council = { stage: 'alone', startedAt: '2026-12-20T10:00:00.000Z', canFinish: true as const, models: [{ name: 'Claude', status: 'Claude working alone', active: true as const }] };
  watch.onUpdate({ ...idle, council });
  assert.equal(updates().at(-1)?.params.thread.council?.stage, 'alone');
  assert.equal((h.relay.overlay(h.remote).threads[0] as unknown as { council?: unknown }).council, council, 'the sidebar list keeps it');
  const before = updates().length;
  watch.onUpdate({ ...idle, council });
  assert.equal(updates().length, before, 'said once');
  watch.onUpdate({ ...idle, council: { ...council, stage: 'chair' } });
  assert.equal(updates().at(-1)?.params.thread.council?.stage, 'chair');
  watch.onUpdate({ ...idle });
  assert.equal(updates().at(-1)?.params.thread.council, undefined);
});
