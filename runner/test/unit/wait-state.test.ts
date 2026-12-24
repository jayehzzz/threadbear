// The wait state (runner/src/wait-state.ts): the runner gets every case in
// shared/cases/wait-states.json, and every move the rule can make between two
// cases' threads is one the table lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { PATIENCE_MS } from '../helpers/patience.ts';
import type { Schedule } from '../../src/protocol.ts';
import { WAIT_MOVES, WAIT_STATES, allowed, countsForMike, sectionOf, urgencyOf, waitStateOf, type WaitInputs, type WaitState } from '../../src/wait-state.ts';

type Case = { name: string; thread: Partial<WaitInputs> & { starredAt?: string }; scheduled?: boolean; state: WaitState; section: string; urgency: number; counted: boolean };
const file = JSON.parse(fs.readFileSync(new URL('../../../shared/cases/wait-states.json', import.meta.url), 'utf8')) as { now: string; cases: Case[] };
const now = Date.parse(file.now);

for (const c of file.cases) {
  test(`wait state: ${c.name}`, () => {
    const t: WaitInputs = { status: 'idle', needsYou: false, ...c.thread };
    const state = waitStateOf(t, { now, scheduled: Boolean(c.scheduled) });
    assert.equal(state, c.state);
    assert.equal(sectionOf(state, Boolean(c.thread.starredAt)), c.section);
    assert.equal(urgencyOf(state, t.status), c.urgency);
    assert.equal(countsForMike(state, t.status), c.counted);
  });
}

test('every state has a description, and every move names states that exist', () => {
  for (const [state, info] of Object.entries(WAIT_STATES)) assert.ok(info.description.length > 10, state);
  for (const m of WAIT_MOVES) {
    assert.ok(m.to in WAIT_STATES, m.to);
    if (m.from !== '*') for (const f of m.from) assert.ok(f in WAIT_STATES, f);
    assert.ok(m.on.length > 5);
  }
});

test('every state can be reached and left', () => {
  for (const s of Object.keys(WAIT_STATES) as WaitState[]) {
    assert.ok(WAIT_MOVES.some((m) => m.to === s), `nothing moves into ${s}`);
    assert.ok(WAIT_MOVES.some((m) => m.from === '*' || m.from.includes(s)), `nothing moves out of ${s}`);
  }
});

test('archiving is allowed from anywhere', () => {
  for (const s of Object.keys(WAIT_STATES) as WaitState[]) assert.ok(allowed(s, 'archived'));
});

test('a few moves the table refuses', () => {
  assert.equal(allowed('done', 'card'), false, 'a card needs a turn');
  assert.equal(allowed('scheduled', 'landing'), false);
  assert.equal(allowed('hibernating', 'landing'), false);
});

test('a job can start from anything a finished turn leaves', () => {
  for (const from of ['done', 'scheduled', 'needsYou', 'review'] as WaitState[]) assert.ok(allowed(from, 'job'), from);
});

// ------------------------------------------------------------ on a real runner

const END_TURN = 'mcp__threadbear__end_turn';

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('a thread summary says what it waits on, from its first turn to done, and a schedule booked re-sends it', async () => {
  const h = makeHarness(tmpDir());
  let schedules: Schedule[] = [];
  h.runner.schedulesFor = () => schedules;
  const sent: { id: string; state?: string }[] = [];
  h.runner.onNotification((n) => {
    if (n.method === 'thread.updated') sent.push({ id: n.params.thread.id, state: n.params.thread.waitState });
  });
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main' });
  assert.equal(thread.waitState, 'working');
  const s = h.adapter.sessions.at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Done.');
  s.result('completed');
  await until(() => h.runner.get(thread.id).waitState === 'done', 'done');
  h.runner.publish({ method: 'schedules.updated', params: { schedules } });
  await until(() => !h.runner.dirty.has(thread.id), 'the first list flushed');
  sent.length = 0;
  schedules = [{ id: 's1', title: 'Check in', text: 'look again', whenText: 'tomorrow', threadId: thread.id, nextRunAt: '2099-01-01T00:00:00Z' } as Schedule];
  // A summary made before the list goes out (Codex's review, 23 Nov) doesn't
  // stop the re-send.
  assert.equal(h.runner.get(thread.id).waitState, 'scheduled');
  h.runner.publish({ method: 'schedules.updated', params: { schedules } });
  await until(() => sent.some((x) => x.id === thread.id && x.state === 'scheduled'), 'the re-sent summary');
  // A change that moves nothing sends nothing: the next thing sent for the
  // thread is what a later change of its own sends.
  sent.length = 0;
  h.runner.publish({ method: 'schedules.updated', params: { schedules } });
  h.runner.markDirty(h.runner.threads.get(thread.id)!);
  await until(() => sent.length > 0, 'the marker');
  assert.equal(sent.length, 1);
});

test('a schedule watching its own work keeps a thread under Running, until it is paused, reworded or gone', async () => {
  const h = makeHarness(tmpDir());
  let schedules: Schedule[] = [];
  h.runner.schedulesFor = () => schedules;
  const { thread } = h.runner.create({ text: 'Upload it', accountId: 'claude-main' });
  const s = h.adapter.sessions.at(-1)!;
  s.init();
  const check = { id: 's1', title: 'Upload finished', text: 'carry on', cron: '*/5 * * * *', whenText: 'Every 5 minutes (Australia/Perth)', threadId: thread.id, nextRunAt: '2099-01-01T00:00:00Z', waitingFor: 'the YouTube upload' } as Schedule;
  schedules = [check];
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', snooze: '2h' } } });
  s.text('m1', 'Uploading.');
  s.result('completed');
  // Its agent snoozing it as well doesn't put it away.
  await until(() => h.runner.get(thread.id).waitState === 'job', 'under Running');
  assert.ok(h.runner.get(thread.id).snoozedUntil);
  assert.deepEqual(h.runner.get(thread.id).waitingForWork, { what: 'the YouTube upload', line: "Checked every 5 minutes. Carries on by itself once it's over." });
  await until(() => !h.runner.dirty.has(thread.id), 'flushed');
  const sent: (string | undefined)[] = [];
  h.runner.onNotification((n) => {
    if (n.method === 'thread.updated' && n.params.thread.id === thread.id) sent.push(n.params.thread.waitingForWork?.what);
  });
  const change = async (next: Schedule[], what: string | undefined) => {
    sent.length = 0;
    schedules = next;
    h.runner.publish({ method: 'schedules.updated', params: { schedules } });
    await until(() => sent.length > 0, 'the re-sent summary');
    assert.equal(sent.at(-1), what);
  };
  await change([{ ...check, waitingFor: 'YouTube to process it' }], 'YouTube to process it');
  await change([{ ...check, paused: true }], undefined);
  await change([check], 'the YouTube upload');
  // The user's own Hibernate does put it away.
  h.runner.update({ threadId: thread.id, snoozedUntil: '2098-01-01T00:00:00Z' });
  assert.equal(h.runner.get(thread.id).waitState, 'hibernating');
  h.runner.update({ threadId: thread.id, snoozedUntil: null });
  assert.equal(h.runner.get(thread.id).waitState, 'job');
  await change([], undefined);
  assert.notEqual(h.runner.get(thread.id).waitState, 'job');
});

test('the first schedule removed after a start re-sends its thread', async () => {
  const h = makeHarness(tmpDir());
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main' });
  const s = h.adapter.sessions.at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  s.text('m1', 'Done.');
  s.result('completed');
  let schedules: Schedule[] = [{ id: 's1', title: 'Check in', text: 'look again', whenText: 'tomorrow', threadId: thread.id, nextRunAt: '2099-01-01T00:00:00Z' } as Schedule];
  h.runner.schedulesFor = () => schedules;
  await until(() => h.runner.get(thread.id).waitState === 'scheduled', 'scheduled');
  await until(() => !h.runner.dirty.has(thread.id), 'flushed');
  // No list went out yet; then the schedule goes.
  const sent: (string | undefined)[] = [];
  h.runner.onNotification((n) => {
    if (n.method === 'thread.updated' && n.params.thread.id === thread.id) sent.push(n.params.thread.waitState);
  });
  schedules = [];
  h.runner.publish({ method: 'schedules.updated', params: { schedules } });
  await until(() => sent.includes('done'), 'the re-sent summary');
});

test('a message from Mike waiting in the queue is Running, not the last turn\'s Inbox', () => {
  const asked: WaitInputs = { status: 'idle', needsYou: true, needs: 'you', asks: [{}] };
  assert.equal(waitStateOf(asked, { now, scheduled: false }), 'needsYou');
  assert.equal(waitStateOf(asked, { now, scheduled: false, queued: true }), 'working');
  assert.equal(waitStateOf({ status: 'idle', needsYou: false, needs: 'nothing' }, { now, scheduled: true, queued: true }), 'working');
  assert.equal(waitStateOf({ ...asked, pendingReviews: 1 }, { now, scheduled: false, queued: true }), 'working');
  // Still behind a card, a snooze or a usage limit.
  assert.equal(waitStateOf({ ...asked, status: 'waiting' }, { now, scheduled: false, queued: true }), 'card');
  assert.equal(waitStateOf({ ...asked, snoozedUntil: '2999-01-01T00:00:00Z' }, { now, scheduled: false, queued: true }), 'hibernating');
  assert.equal(waitStateOf({ ...asked, waitingForRoom: { until: '2999-01-01T00:00:00Z' } }, { now, scheduled: false, queued: true }), 'needsYou');
  assert.equal(waitStateOf({ status: 'idle', needsYou: false, waitingForRoom: {} }, { now, scheduled: false, queued: true }), 'limit');
});

test('a summary says working as soon as a message of Mike\'s is queued for an idle thread, unless it won\'t start by itself', async () => {
  const h = makeHarness(tmpDir());
  const { thread } = h.runner.create({ text: 'Fix it', accountId: 'claude-main' });
  const s = h.adapter.sessions.at(-1)!;
  s.init();
  s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'you', asks: [{ question: 'Which bed?' }] } } });
  s.text('m1', 'Which one?');
  s.result('completed');
  await until(() => h.runner.get(thread.id).waitState === 'needsYou', 'needs you');
  // Something brief holds it back (an edit going in), so the message waits
  // in the queue rather than starting a turn.
  const st = h.runner.threads.get(thread.id)!;
  st.rt.editing = true;
  h.runner.send(thread.id, 'The king one');
  assert.equal(st.rec.queue.length, 1);
  assert.equal(h.runner.get(thread.id).waitState, 'working');
  // Nothing starts it by itself: back on Mike.
  st.rt.queueFailed = true;
  assert.equal(h.runner.get(thread.id).waitState, 'needsYou');
  st.rt.queueFailed = undefined;
  h.runner.holdTurns(thread.id, 'save');
  assert.equal(h.runner.get(thread.id).waitState, 'needsYou');
  h.runner.releaseTurns(thread.id, 'save');
  assert.equal(h.runner.get(thread.id).waitState, 'working');
  // A deferred schedule at the front waits for Mike's next message; one
  // from another thread doesn't move it on.
  st.rec.queue.unshift({ turnId: 'sched', text: 'look again', images: [], origin: 'schedule', waitForRoom: 'message' });
  assert.equal(h.runner.get(thread.id).waitState, 'needsYou');
  // Nor one set back to 'reset' with no wait running (Carry on at reset
  // turned off and on): nothing kicks it.
  st.rec.queue[0]!.waitForRoom = 'reset';
  assert.equal(h.runner.get(thread.id).waitState, 'needsYou');
});

test('entering waitOn (waitFor or lab review) moves straight to onThreads without a hibernating -> onThreads warning', () => {
  const badMoves: { from: unknown; to: unknown }[] = [];
  const log = {
    debug() {},
    info(msg: string, data?: Record<string, unknown>) {
      if (msg === 'wait state moved where the table has no move' && data) badMoves.push({ from: data.from, to: data.to });
    },
    warn() {},
    error() {},
  };
  const h = makeHarness(tmpDir(), {}, { log });
  h.runner.schedulesFor = () => [];
  const target = h.runner.create({ text: 'Helper work', accountId: 'claude-main' }).thread.id;
  const waiter = h.runner.create({ text: 'Wait for helper', accountId: 'claude-main' }).thread.id;
  const ws = h.adapter.sessions.find((s) => s.opts.threadId === waiter)!;
  ws.init();
  assert.equal(h.runner.get(waiter).waitState, 'working');
  ws.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e1', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing', waitFor: [target] } } });
  ws.text('m1', 'Waiting.');
  ws.result('completed');
  assert.equal(h.runner.get(waiter).waitState, 'onThreads');
  // Lab review wait from an idle (done) thread (like startOwedReview or settlePendingFinish) also moves cleanly.
  const idle = h.runner.create({ text: 'Idle thread', accountId: 'claude-main' }).thread.id;
  const is = h.adapter.sessions.find((s) => s.opts.threadId === idle)!;
  is.init();
  is.out({ kind: 'event', event: { type: 'tool.call', itemId: 'e2', name: END_TURN, kind: 'mcp', title: 'end_turn', input: { needs: 'nothing' } } });
  is.text('m2', 'Done.');
  is.result('completed');
  assert.equal(h.runner.get(idle).waitState, 'done');
  h.runner.waitOnReview(h.runner.threads.get(idle)!, [target]);
  assert.equal(h.runner.get(idle).waitState, 'onThreads');
  assert.deepEqual(badMoves, []);
});
