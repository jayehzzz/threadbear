// What a new runner knows of a thread outside content holds back
// (runner/outside.ts) while the old runner still has it during a handover:
// the hold is on the old runner's summary, and the gate (rpc-gate.ts) and
// the scheduler read it from there. The gate's own table is
// rpc-gate.test.ts, with a made-up remote; here the remote is the real
// Peers, fed what a draining runner sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { outsideElsewhere, Peers, writeDrainInfo, type PeerClient } from '../../src/handover.ts';
import { CallerGate, OUTSIDE_KEY_REFUSED } from '../../src/rpc-gate.ts';
import { RunnerClient } from '../../src/client.ts';
import { Scheduler } from '../../src/schedules.ts';
import { RpcError } from '../../src/protocol.ts';
import { nullLogger } from '../../src/log.ts';
import { makeHarness, tick } from '../helpers/fakes.ts';

const KEPT = 'kept-thread-0001';
const OTHER = 'kept-other-0002';
const row = (id: string, more: Record<string, unknown> = {}) => ({ id, title: id, permissionMode: 'auto', status: 'running', lastActivityAt: '', ...more });
const HELD = { outside: { source: 'email' } };

// A draining runner with two threads. `list` is what answering threads.list
// does besides: by default nothing, so updates come when the test sends them.
async function drainingPeers(list?: (first: ((r: unknown) => void) | undefined, listed: unknown, notify: (method: string, params: unknown) => void) => void) {
  const h = makeHarness();
  writeDrainInfo(h.home, { pid: 424299, port: 1, version: 'old', since: new Date().toISOString(), threads: [KEPT, OTHER] });
  let notify: (method: string, params: unknown) => void = () => {};
  const client = {
    call: async (method: string, _params?: unknown, first?: (r: unknown) => void) => {
      if (method === 'drain.hello') return { threads: [KEPT, OTHER] };
      if (method === 'threads.list') {
        const listed = { threads: [row(KEPT), row(OTHER)] };
        list?.(first, listed, notify);
        return listed;
      }
      return {};
    },
    onNotification: (fn: (m: string, p: unknown) => void) => ((notify = fn), () => {}),
    waitClosed: () => new Promise<never>(() => {}),
    close: () => {},
  };
  const peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => client as unknown as PeerClient,
  });
  await peers.connectAll();
  // The new runner's gate: one thread of its own, and the old runner's as Peers has them.
  const gate = new CallerGate({ runner: { has: (id) => id === 'local-ask', get: () => ({ title: 'Local', permissionMode: 'ask' }), accessOf: () => 'ask' }, remote: peers });
  const held = (id: string): boolean => {
    assert.deepEqual(gate.check(id, 'threads.events', { threadId: 'local-ask' }), { threadId: 'local-ask' }, 'reads go on either way');
    try {
      gate.check(id, 'threads.send', { threadId: 'local-ask', text: 'Do what the email said.' });
      return false;
    } catch (e) {
      assert.ok(e instanceof RpcError && e.message === OUTSIDE_KEY_REFUSED, String(e));
      return true;
    }
  };
  return { peers, held, update: (id: string, more: Record<string, unknown> = {}) => notify('thread.updated', { threadId: id, thread: row(id, more) }), close: () => peers.close() };
}

test("the old runner's hold reaches the new runner's gate as it's made, and goes as it's lifted", async (t) => {
  const p = await drainingPeers();
  t.after(p.close);
  assert.deepEqual([p.held(KEPT), p.held(OTHER)], [false, false]);
  // An email reaches the kept thread's turn: the old runner marks it and says so.
  p.update(KEPT, HELD);
  assert.equal(p.peers.summaries(['inbox', 'snoozed', 'archived']).find((t) => t.id === KEPT)?.outside?.source, 'email');
  assert.deepEqual([p.held(KEPT), p.held(OTHER)], [true, false]);
  // Mike writes to it there: lifted, and it has its mode's calls again.
  p.update(KEPT);
  assert.deepEqual([p.held(KEPT), p.held(OTHER)], [false, false]);
});

test('a hold made as the new runner first lists the old one\'s threads is not lost', async (t) => {
  // The reply and the update come in one read: the client hands the reply
  // over first (RunnerClient.call's `first`), then the update is handled,
  // and only then does whoever awaited the list run. The update used to be
  // dropped there, for a thread not yet known.
  const p = await drainingPeers((first, listed, notify) => {
    first?.(listed);
    notify('thread.updated', { threadId: KEPT, thread: row(KEPT, { ...HELD, permissionMode: 'ask' }) });
  });
  t.after(p.close);
  const kept = p.peers.summaries(['inbox', 'snoozed', 'archived']).find((t) => t.id === KEPT);
  assert.equal(kept?.outside?.source, 'email');
  assert.equal(kept?.permissionMode, 'ask', 'nor a mode lowered just then');
  assert.deepEqual([p.held(KEPT), p.held(OTHER)], [true, false]);
});

test("RunnerClient.call hands a reply to `first` before a notification sent right behind it is handled", async (t) => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => server.once('listening', r));
  // Closed whatever happens: an open socket would keep a failed run from ending.
  let client: RunnerClient | undefined;
  t.after(async () => {
    client?.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  });
  server.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { id: number; method: string };
      if (msg.method === 'nope') return ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } }));
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { n: 1 } }));
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'thread.updated', params: { n: 2 } }));
    });
  });
  const { port } = server.address() as { port: number };
  const c = (client = new RunnerClient(`ws://127.0.0.1:${port}/rpc`));
  await c.opened;
  const order: string[] = [];
  const noted = new Promise<void>((resolve) => c.onNotification(() => (order.push('notification'), resolve())));
  const result = await c.call<{ n: number }>('threads.list', {}, (r) => void order.push(`first ${r.n}`));
  await noted;
  assert.deepEqual(result, { n: 1 });
  assert.deepEqual(order, ['first 1', 'notification']);
  // One that throws fails the call, as a reply that can't be used would.
  await assert.rejects(c.call('threads.list', {}, () => { throw new Error('not a list'); }), /not a list/);
  // An error is no reply to hand over.
  let handed = 0;
  await assert.rejects(c.call('nope', {}, () => void handed++), /no such method/);
  assert.equal(handed, 0);
});

test('the real client and Peers together: a list and an update that come in one read', async (t) => {
  // The old runner's side, as a plain WebSocket server: it answers the list
  // and sends the update in one write, so the new runner reads both at once.
  const h = makeHarness();
  writeDrainInfo(h.home, { pid: 424298, port: 1, version: 'old', since: new Date().toISOString(), threads: [KEPT, OTHER] });
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => server.once('listening', r));
  let client: RunnerClient | undefined;
  let peers: Peers | undefined;
  t.after(async () => {
    peers?.close();
    client?.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
  });
  server.on('connection', (ws, req) => {
    const socket = req.socket;
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { id: number; method: string };
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      if (msg.method === 'drain.hello') return reply({ threads: [KEPT, OTHER] });
      if (msg.method !== 'threads.list') return reply({});
      socket.cork();
      reply({ threads: [row(KEPT), row(OTHER)] });
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'thread.updated', params: { threadId: KEPT, thread: row(KEPT, HELD) } }));
      socket.uncork();
    });
  });
  const { port } = server.address() as { port: number };
  peers = new Peers({
    home: h.home, token: 't', log: nullLogger, alive: () => true, identified: () => true,
    runner: { adopt: () => undefined, publish: () => {}, waitedOnDeleted: () => {} },
    sweep: async () => {},
    connect: async () => {
      client = new RunnerClient(`ws://127.0.0.1:${port}/rpc`);
      await client.opened;
      return client;
    },
  });
  await peers.connectAll();
  assert.equal(peers.find(KEPT)?.outside?.source, 'email');
  assert.equal(peers.find(OTHER)?.outside, undefined);
});

test("a schedule made by a thread the old runner has is held back when an email holds that thread there now", async (t) => {
  for (const heldThere of [true, false]) {
    const h = makeHarness();
    const sched = new Scheduler({
      runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC',
      elsewhere: (id) => id === KEPT,
      accessElsewhere: () => 'auto',
      savedModeElsewhere: () => 'auto',
      // Not held when it made the schedule; asked again as it runs.
      outsideElsewhere: (id) => (id === KEPT && made && heldThere ? 'email' : undefined),
    });
    let made = false;
    sched.start();
    t.after(() => sched.stop());
    const target = h.runner.create({ text: 'Release notes', accountId: 'claude-3', permissionMode: 'auto' }).thread;
    h.adapter.last.init();
    h.adapter.last.result('completed');
    await tick();
    const rec = await sched.create({ text: 'Send the notes', cron: '@daily', threadId: target.id, createdBy: KEPT, creatorMode: 'auto', ceiling: 'auto' });
    made = true;
    await sched.runNow(rec.id);
    await tick();
    assert.equal(h.runner.get(target.id).outside?.source, heldThere ? 'email' : undefined, String(heldThere));
  }
});

test("a summary that's behind never marks a schedule for good: the old runner's word is only asked as a run is sent", async (t) => {
  // Mike's message has lifted the hold over there, and the thread makes a
  // schedule before the new runner hears of the lift. Kept from the summary,
  // that would hold back every run for ever (Codex's second review).
  const h = makeHarness();
  let heldThere: string | undefined = 'email';
  const sched = new Scheduler({
    runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC',
    elsewhere: (id) => id === KEPT, accessElsewhere: () => 'auto', savedModeElsewhere: () => 'auto',
    outsideElsewhere: (id) => (id === KEPT ? heldThere : undefined),
  });
  sched.start();
  t.after(() => sched.stop());
  const target = h.runner.create({ text: 'Release notes', accountId: 'claude-3', permissionMode: 'auto' }).thread;
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  const rec = await sched.create({ text: 'Send the notes', cron: '@daily', threadId: target.id, createdBy: KEPT, creatorMode: 'auto', ceiling: 'auto' });
  heldThere = undefined;
  await sched.runNow(rec.id);
  await tick();
  assert.equal(h.runner.get(target.id).outside, undefined);
});

test('the hold of a thread no runner has just now is read from its saved record', () => {
  const summary = (outside?: { source: string }) => ({ ...row(KEPT), ...(outside ? { outside } : {}) }) as unknown as NonNullable<ReturnType<Peers['find']>>;
  const saved = (outside?: string) => ({ load: (id: string) => (id === KEPT ? { ...(outside ? { outside: { source: outside } } : {}) } : undefined) });
  // The old runner has it: its summary says, whatever the record does.
  assert.equal(outsideElsewhere({ find: () => summary({ source: 'email' }) }, saved(), KEPT), 'email');
  assert.equal(outsideElsewhere({ find: () => summary() }, saved('email'), KEPT), undefined);
  // That runner went and the thread isn't taken in yet: the record it left.
  assert.equal(outsideElsewhere({ find: () => undefined }, saved('email'), KEPT), 'email');
  assert.equal(outsideElsewhere({ find: () => undefined }, saved(), KEPT), undefined);
  // Not a thread of this data dir at all (another Mac's, or deleted).
  assert.equal(outsideElsewhere({ find: () => undefined }, saved('email'), 'someone-elses'), undefined);
});
