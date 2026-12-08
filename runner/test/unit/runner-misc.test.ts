// Small Runner harness tests consolidated to avoid 10x Node + TS-strip startup overhead.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tick, FakeAccounts, tmpDir, testConfig } from '../helpers/fakes.ts';
import { checkEvent } from '../helpers/protocol-check.ts';
import { WebSocketServer } from 'ws';
import { awakeTimeout, SleepClock } from '../../src/awake-timer.ts';
import { RunnerClient } from '../../src/client.ts';
import { RpcServer } from '../../src/rpc.ts';
import { nullLogger } from '../../src/log.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeClock } from '../../src/clock.ts';
import { UNKNOWN_WAIT_MS, WAIT_SLACK_MS, loginOk } from '../../src/pools.ts';
import { poolsPart } from '../../src/runner/pools.ts';
import type { Runner } from '../../src/runner.ts';
import { RpcError, type Account, type Pool, type PermissionMode } from '../../src/protocol.ts';
import { UsageStore, accountRoom, type UsageReading } from '../../src/usage.ts';
import { ClockJumpWatch, JUMP_MS, MIN_GAP_MS, TICK_MS } from '../../src/clock-jump.ts';
import { ConvexSync, convexSubscriber, UPDATE_FAILED_API_VERSION, type MinimalConvexClient } from '../../src/sync.ts';
import { loadConfig, writeRunnerJson } from '../../src/config.ts';
import { startOwnThread } from '../../src/own-threads.ts';
import { buildThreadbearTools, threadbearMcpServer, type RemoteControl } from '../../src/threadbear-mcp.ts';
import { pickRunner, stillRunner } from '../../src/moves.ts';
import { REAL_COPY_FILE, cloneRealHome } from '../../src/real-copy.ts';
import { diffLines } from '../../src/diff.ts';
import { WELCOME_PATCH } from '../../src/samples.ts';

describe('approval-reason', () => {
  // David, 8 Nov 2026: a card says why the CLI asked (Auto's safety check, a
  // rule, a hook), so he can judge it without reading the agent's working.
  test("approval.requested carries the CLI's reason, and leaves it out when there's none", async () => {
    const h = makeHarness();
    const { thread } = h.runner.create({ text: 'Deploy the pages', accountId: 'claude-3', permissionMode: 'auto' });
    const s = h.adapter.last;
    s.init();
    const signal = new AbortController().signal;
    void s.sink.requestApproval({ toolUseId: 't1', name: 'Bash', title: './deploy.sh', input: { command: './deploy.sh' }, canAlwaysAllow: true, signal, reason: "Auto mode's safety check couldn't clear this: Deploys to production." });
    void s.sink.requestApproval({ toolUseId: 't2', name: 'Bash', title: 'ls', input: { command: 'ls' }, canAlwaysAllow: true, signal });
    await tick();
    const cards = h.events(thread.id).filter((e) => e.type === 'approval.requested');
    assert.equal(cards[0].reason, "Auto mode's safety check couldn't clear this: Deploys to production.");
    assert.equal('reason' in cards[1], false);
    for (const c of cards) assert.deepEqual(checkEvent(c), []);
  });
});

describe('sleep clock', () => {
  test('counts a gap only where the CPUs stopped too', () => {
    let now = 0;
    let up = 0;
    const c = new SleepClock({ now: () => now, up: () => up });
    const awake = (ms: number) => ((now += ms), (up += ms * 0.99));
    for (let i = 0; i < 100; i++) {
      awake(1_050);
      c.tick();
    }
    awake(30 * 60_000);
    c.tick();
    assert.equal(c.slept(), 0, 'late ticks and a half-hour stall of an awake process are not sleep');
    now += 30 * 60_000;
    assert.equal(c.slept(), 30 * 60_000, 'a sleep counts when asked, before the next tick');
    awake(500);
    c.tick();
    now += 8_000;
    c.tick();
    assert.equal(c.slept(), 30 * 60_000 + 8_000, 'a short sleep counts too');
  });

  test('reads this machine\'s CPUs', () => {
    const c = new SleepClock();
    assert.equal(c.slept(), 0);
  });
});

describe('awake-timer', () => {
  // Blocks the event loop the way a starved process stalls. Asleep rather
  // than spinning, so it doesn't add to the load of a busy check host.
  function stall(ms: number) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  test('fires after the time, and clear() stops it', async () => {
    let fired = 0;
    const start = performance.now();
    await new Promise<void>((res) => awakeTimeout(80, () => (fired++, res())));
    assert.equal(fired, 1);
    assert.ok(performance.now() - start >= 75);
    const t = awakeTimeout(30, () => fired++);
    t.clear();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fired, 1);
  });

  test("a stall of the process doesn't use up the time", async () => {
    let fired = false;
    const t = awakeTimeout(300, () => (fired = true));
    await new Promise((r) => setTimeout(r, 50));
    stall(600);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fired, false, 'the 600 ms stall counted');
    t.clear();
  });

  test('the handshake survives the process stalling past both auth timeouts mid-way', async () => {
    // A runner and a client in one process, as in the unit tests, on a
    // machine so loaded that node isn't scheduled for longer than either
    // side's auth timeout (restart.test.ts failed this way under a load of
    // 60+, 6 Nov). The replies are in the sockets when it wakes.
    // A second each side, not 200 ms: on a loaded check host the handshake's
    // own socket round trips took longer than 200 ms of awake time, so it
    // failed without any stall (emilsbauga's fork, 8 Nov). Each stall is still
    // twice the timeout.
    const authMs = 1000;
    const stallMs = 2 * authMs;
    const { runner } = makeHarness();
    const server = new RpcServer({ host: '127.0.0.1', port: 0, token: 'tok', runner, log: nullLogger, methods: { ping: () => 'pong' }, authTimeoutMs: authMs });
    const { port } = await server.listen();
    try {
      // Stall at each point of the handshake: as the challenge arrives (both
      // timers running), and just after the client sends its proof (so it's
      // queued in the server's socket, and the server's in the client's
      // once the server answers on waking).
      for (const at of ['challenge', 'proof'] as const) {
        const c = new RunnerClient(`ws://127.0.0.1:${port}/rpc`, 'tok', { authTimeoutMs: authMs });
        const ws = (c as unknown as { ws: { prependOnceListener: (e: string, fn: () => void) => void; send: (data: string, ...rest: unknown[]) => void } }).ws;
        if (at === 'challenge') ws.prependOnceListener('message', () => stall(stallMs));
        else {
          const send = ws.send.bind(ws);
          ws.send = (data: string, ...rest: unknown[]) => {
            send(data, ...rest);
            if (data.includes('auth.prove')) stall(stallMs);
          };
        }
        const t0 = performance.now(); await c.opened.catch((e) => { throw new Error(at + ' after ' + Math.round(performance.now() - t0) + ': ' + e.message); });
        assert.equal(await c.call('ping'), 'pong', at);
        c.close();
      }
    } finally {
      await server.close();
    }
  });

  test('a client still gives up on a server that never proves itself', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const port = (wss.address() as { port: number }).port;
    const c = new RunnerClient(`ws://127.0.0.1:${port}/rpc`, 'tok', { authTimeoutMs: 150 });
    await assert.rejects(c.opened, /prove itself in time/);
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => wss.close(r));
  });
});

describe('claude-short-limit', () => {
  function fakeRunner(accounts: unknown[], now: number) {
    let reading: UsageReading | undefined;
    let armed = 0;
    const warnings: string[] = [];
    const runner = {
      safeAccounts: () => accounts,
      clock: { now: () => now },
      ranDry: new Map<string, number>(),
      dryRoom: new Map<string, number>(),
      readBack: new Set<string>(),
      usage: { record: (_id: string, r: UsageReading) => { reading = r; } },
      log: { warn: (msg: string) => warnings.push(msg) },
      armRoomTimer: () => { armed++; },
      markRanDry: poolsPart.markRanDry,
    };
    return { runner, reading: () => reading, armed: () => armed, warnings };
  }

  test('a Claude 5-hour small-job limit uses the 5-hour reset even when weekly room is lower', () => {
    const now = Date.parse('2026-11-26T16:13:40Z');
    const shortReset = '2026-11-26T19:50:00Z';
    const f = fakeRunner([{
      id: 'claude-main',
      provider: 'claude',
      usage: {
        windows: [
          { kind: 'five_hour', title: '5-hour', remainingPercent: 87, resetsAt: shortReset },
          { kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: '2026-11-29T16:00:00Z' },
        ],
      },
    }], now);
    poolsPart.noteRanDry.call(f.runner as unknown as Runner, 'claude-main', "claude: You've hit your 5-hour limit");
    assert.equal(f.runner.ranDry.get('claude-main'), Date.parse(shortReset));
    assert.equal(f.runner.dryRoom.get('claude-main'), 57);
    assert.equal(f.reading()?.blocked, true);
    assert.equal(f.reading()?.windows[0]?.kind, 'five_hour');
    assert.equal(f.reading()?.windows[0]?.remainingPercent, 0);
    assert.equal(f.reading()?.windows[0]?.resetsAt, shortReset);
    assert.equal(f.armed(), 1);
  });

  test('a Claude 5-hour small-job limit without a known reset records a temporary block that recovers cleanly in UsageStore', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-short-limit-'));
    try {
      const start = Date.parse('2026-11-26T16:13:40Z');
      const clock = new FakeClock(start);
      const store = new UsageStore({ limitsFile: path.join(dir, 'limits.json'), dataDir: dir, clock, log: nullLogger });
      const baseAccount = { id: 'claude-main', provider: 'claude' as const, title: 'Claude', configDir: '/x' };
      store.record('claude-main', {
        windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: '2026-11-29T16:00:00Z' }],
        blocked: false,
      });
      const current = (): Account => ({ ...baseAccount, usage: store.usageFor(baseAccount) });
      const runner = {
        safeAccounts: () => [current()],
        clock,
        ranDry: new Map<string, number>(),
        dryRoom: new Map<string, number>(),
        readBack: new Set<string>(),
        usage: store,
        log: nullLogger,
        armRoomTimer: () => {},
        markRanDry: poolsPart.markRanDry,
      };

      poolsPart.noteRanDry.call(runner as unknown as Runner, 'claude-main', "claude: You've hit your 5-hour limit");
      assert.equal(runner.ranDry.get('claude-main'), start + UNKNOWN_WAIT_MS);
      assert.equal(current().usage?.blocked, true);
      assert.equal(loginOk(current()), false);

      // Advance past UNKNOWN_WAIT_MS and record a weekly-only reading: no sticky
      // 0% five-hour window without resetsAt should keep the login excluded.
      clock.advance(UNKNOWN_WAIT_MS + 1_000);
      store.record('claude-main', {
        windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: '2026-11-29T16:00:00Z' }],
      });
      const after = current();
      assert.equal(after.usage?.blocked, undefined);
      assert.equal(accountRoom(after), 57);
      assert.equal(loginOk(after), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a Claude 5-hour small-job limit does not shorten an existing longer block', () => {
    const now = Date.parse('2026-11-26T16:13:40Z');
    const weeklyReset = Date.parse('2026-11-29T16:00:00Z');
    const shortReset = '2026-11-26T19:50:00Z';
    const f = fakeRunner([{
      id: 'claude-main',
      provider: 'claude',
      usage: {
        blocked: true,
        windows: [
          { kind: 'five_hour', title: '5-hour', remainingPercent: 87, resetsAt: shortReset },
          { kind: 'weekly', title: 'Weekly', remainingPercent: 0, resetsAt: '2026-11-29T16:00:00Z' },
        ],
      },
    }], now);
    f.runner.ranDry.set('claude-main', weeklyReset);
    f.runner.dryRoom.set('claude-main', 0);
    poolsPart.noteRanDry.call(f.runner as unknown as Runner, 'claude-main', "claude: You've hit your 5-hour limit");
    assert.equal(f.runner.ranDry.get('claude-main'), weeklyReset);
    assert.equal(f.reading(), undefined, 'already-blocked usage is not overwritten with a shorter block');
  });

  test('a full Claude turn hitting the 5-hour limit without a rate_limit_event blocks until the 5-hour reset, not the tighter weekly reset', async () => {
    const home = tmpDir();
    const now = Date.parse('2026-11-30T02:00:00.000Z');
    const shortReset = '2026-11-30T06:00:00.000Z';
    const weeklyReset = '2026-12-04T03:00:00.000Z';
    const clock = new FakeClock(now);
    const store = new UsageStore({ limitsFile: path.join(home, 'limits.json'), dataDir: home, clock, log: nullLogger });
    const base: Account = { id: 'claude-main', provider: 'claude', title: 'main@example.com', configDir: path.join(home, 'claude-main') };
    store.record('claude-main', {
      windows: [
        { kind: 'five_hour', title: '5-hour', remainingPercent: 87, resetsAt: shortReset },
        { kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: weeklyReset },
      ],
      blocked: false,
    });
    const fake = new FakeAccounts([base]);
    const liveAccounts = {
      list: () => fake.list().map((a) => ({ ...a, usage: store.usageFor(a) })),
      get: (id: string) => {
        const a = fake.get(id);
        return a ? { ...a, usage: store.usageFor(a) } : undefined;
      },
      learn: () => false,
      onChange: () => () => {},
    };
    const pool: Pool = { id: 'claude', title: 'Main', accountIds: ['claude-main'] };
    const h = makeHarness(home, { pools: [pool] }, { accounts: liveAccounts, usage: store, clock });
    try {
      const { thread } = h.runner.create({ text: 'Check this', poolId: 'claude' });
      const s = h.adapter.last;
      s.init();
      s.result('failed', undefined, "You've hit your 5-hour limit", { errorKind: 'usageLimit' });
      await tick();

      assert.equal(h.runner.ranDry.get('claude-main'), Date.parse(shortReset));
      const after = h.runner.get(thread.id);
      assert.equal(after.waitingForRoom?.until, new Date(Date.parse(shortReset) + WAIT_SLACK_MS).toISOString());
      const stored = store.usageFor(base);
      assert.equal(stored?.blocked, true);
      assert.equal(stored?.windows.find((w) => w.kind === 'five_hour')?.remainingPercent, 0);
    } finally {
      await h.runner.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('a pinned Claude thread hitting the 5-hour limit waits for the 5-hour reset rather than the tighter weekly reset', async () => {
    const home = tmpDir();
    const now = Date.parse('2026-11-30T02:00:00.000Z');
    const shortReset = '2026-11-30T06:00:00.000Z';
    const weeklyReset = '2026-12-04T03:00:00.000Z';
    const clock = new FakeClock(now);
    const base: Account = {
      id: 'claude-main',
      provider: 'claude',
      title: 'main@example.com',
      configDir: path.join(home, 'claude-main'),
      usage: {
        windows: [
          { kind: 'five_hour', title: '5-hour', remainingPercent: 87, resetsAt: shortReset },
          { kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: weeklyReset },
        ],
        readAt: new Date(now).toISOString(),
        source: 'live',
      },
    };
    const h = makeHarness(home, {}, { accounts: new FakeAccounts([base]), clock });
    try {
      const { thread } = h.runner.create({ text: 'Pinned work', accountId: 'claude-main' });
      const s = h.adapter.last;
      s.init();
      s.result('failed', undefined, "You've hit your 5-hour limit", { errorKind: 'usageLimit' });
      await tick();

      // The login counts as out for everything else until then, as it
      // would for a pool thread (a Grok review pinned to a login its
      // balance had run out on, 4 Dec 2026).
      assert.equal(h.runner.ranDry.get('claude-main'), Date.parse(shortReset), 'pinned thread marks its login out until the 5-hour reset');
      assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(Date.parse(shortReset) + WAIT_SLACK_MS).toISOString());

      // Toggling carryOnAtReset off and back on must preserve the 5-hour wait
      // instead of reverting to the tighter weekly reset.
      h.runner.update({ threadId: thread.id, carryOnAtReset: false });
      assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
      h.runner.update({ threadId: thread.id, carryOnAtReset: true });
      assert.equal(h.runner.get(thread.id).waitingForRoom?.until, new Date(Date.parse(shortReset) + WAIT_SLACK_MS).toISOString());
    } finally {
      await h.runner.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('a pooled Claude turn hitting the 5-hour limit without a cached 5-hour reset waits for the 30-minute fallback and carries on when it expires', async () => {
    const home = tmpDir();
    const now = Date.parse('2026-11-30T02:00:00.000Z');
    const weeklyReset = '2026-12-04T03:00:00.000Z';
    const clock = new FakeClock(now);
    const store = new UsageStore({ limitsFile: path.join(home, 'limits.json'), dataDir: home, clock, log: nullLogger });
    const base: Account = { id: 'claude-main', provider: 'claude', title: 'main@example.com', configDir: path.join(home, 'claude-main') };
    store.record('claude-main', {
      windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 57, resetsAt: weeklyReset }],
      blocked: false,
    });
    const fake = new FakeAccounts([base]);
    const liveAccounts = {
      list: () => fake.list().map((a) => ({ ...a, usage: store.usageFor(a) })),
      get: (id: string) => {
        const a = fake.get(id);
        return a ? { ...a, usage: store.usageFor(a) } : undefined;
      },
      learn: () => false,
      onChange: () => () => {},
    };
    const pool: Pool = { id: 'claude', title: 'Main', accountIds: ['claude-main'] };
    const h = makeHarness(home, { pools: [pool] }, { accounts: liveAccounts, usage: store, clock });
    try {
      const { thread } = h.runner.create({ text: 'Check this', poolId: 'claude' });
      const s = h.adapter.last;
      s.init();
      s.result('failed', undefined, "You've hit your 5-hour limit", { errorKind: 'usageLimit' });
      await tick();

      const expectedUntil = new Date(now + UNKNOWN_WAIT_MS + WAIT_SLACK_MS).toISOString();
      assert.equal(h.runner.ranDry.get('claude-main'), now + UNKNOWN_WAIT_MS);
      assert.equal(h.runner.get(thread.id).waitingForRoom?.until, expectedUntil);

      // Rebuilding the pool wait (even after clearing in-memory ranDry to mimic
      // a restart) still uses UsageStore's persisted 30-minute blockedUntil.
      h.runner.ranDry.clear();
      h.runner.update({ threadId: thread.id, carryOnAtReset: false });
      h.runner.update({ threadId: thread.id, carryOnAtReset: true });
      assert.equal(h.runner.get(thread.id).waitingForRoom?.until, expectedUntil);

      // Once the fallback block + slack elapse, the wait clears and carries on.
      clock.advance(UNKNOWN_WAIT_MS + WAIT_SLACK_MS + 1_000);
      await tick();
      assert.equal(h.runner.get(thread.id).waitingForRoom, undefined);
      const sent = h.adapter.sessions.flatMap((sess) => sess.sent);
      assert.equal(sent.length, 2, 'the thread carried on after the fallback expired');
    } finally {
      await h.runner.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('clock-jump', () => {
  // A pause the process didn't see (a Mac waking, a box resumed): the clock
  // jump watch (src/clock-jump.ts), the subscriber's reconnect, and the sync
  // heartbeating at once (ConvexSync.reconnectNow).

  test('a jump in the wall clock between ticks is said once, and never storms', () => {
    let t = 1_000_000;
    const jumps: number[] = [];
    const w = new ClockJumpWatch({ now: () => t, onJump: (gap) => jumps.push(gap) });
    // Ticks on time: nothing.
    for (let i = 0; i < 5; i++) {
      t += TICK_MS;
      assert.equal(w.tick(), false);
    }
    // A paused process: the next tick comes a minute late.
    t += 60_000;
    assert.equal(w.tick(), true);
    assert.deepEqual(jumps, [60_000]);
    // A jump again 20 s later (a host too busy to tick): not another reconnect yet.
    t += 20_000;
    assert.equal(w.tick(), false);
    assert.equal(jumps.length, 1);
    // Just under the threshold is no jump at all.
    t += JUMP_MS;
    assert.equal(w.tick(), false);
    // Past MIN_GAP_MS since the last, a jump is said again.
    t += 20_000;
    assert.ok(t - 1_000_000 - 5 * TICK_MS - 60_000 >= MIN_GAP_MS);
    assert.equal(w.tick(), true);
    assert.equal(jumps.length, 2);
  });

  test("a watch whose reconnect throws goes on watching", () => {
    let t = 0;
    const w = new ClockJumpWatch({ now: () => t, onJump: () => { throw new Error('boom'); } });
    t += 20_000;
    assert.equal(w.tick(), true);
  });

  // A fake Convex client: what each one has subscribed, and whether it's closed.
  function fakeClients() {
    const made: { subs: { fn: unknown; args: Record<string, unknown>; onUpdate: (v: unknown) => void; live: boolean }[]; closed: boolean }[] = [];
    const make = (): MinimalConvexClient => {
      const c = { subs: [] as (typeof made)[number]['subs'], closed: false };
      made.push(c);
      return {
        onUpdate: (fn, args, onUpdate) => {
          const s = { fn, args, onUpdate, live: true };
          c.subs.push(s);
          return () => (s.live = false);
        },
        close: async () => {
          c.closed = true;
        },
      };
    };
    return { made, make };
  }

  test('reconnect moves every live subscription to a new client and closes the old one', () => {
    const { made, make } = fakeClients();
    const sub = convexSubscriber('https://x.convex.cloud', make);
    // Nothing subscribed: nothing to reconnect.
    sub.reconnect!();
    assert.equal(made.length, 0);
    const got: unknown[] = [];
    const offA = sub.subscribe('sync:pendingCommands', { key: 'k' }, (v) => got.push(['a', v]), () => {});
    const offB = sub.subscribe('moves:moves', { key: 'k' }, (v) => got.push(['b', v]), () => {});
    offB();
    assert.equal(made.length, 1);
    sub.reconnect!();
    assert.equal(made.length, 2);
    assert.equal(made[0]!.closed, true);
    // Only the one still live came across, with its own arguments and callback.
    const live = made[1]!.subs;
    assert.equal(live.length, 1);
    assert.deepEqual(live[0]!.args, { key: 'k' });
    live[0]!.onUpdate(7);
    assert.deepEqual(got, [['a', 7]]);
    // Unsubscribing now ends it on the new client.
    offA();
    assert.equal(live[0]!.live, false);
    // And it's gone from what a later reconnect carries over.
    sub.reconnect!();
    assert.equal(made[2]!.subs.length, 0);
  });

  test('reconnectNow makes a new websocket and heartbeats at once, not at the next minute', async () => {
    const h = makeHarness();
    const beats: number[] = [];
    let reconnects = 0;
    const sync = new ConvexSync({
      config: { enabled: true, url: 'https://x.convex.cloud', name: 'TestMac', runnerId: 'r1' },
      key: 'k',
      runner: h.runner,
      version: '0.1.0+test',
      startedAt: '2026-10-27T00:00:00.000Z',
      clock: h.clock,
      log: nullLogger,
      post: async (_kind, fn) => {
        if (fn === 'sync:heartbeat') beats.push(h.clock.now());
        return null;
      },
      subscriber: { subscribe: () => () => {}, close: () => {}, reconnect: () => void reconnects++ },
    });
    // Not running: nothing.
    sync.reconnectNow('test');
    assert.equal(reconnects, 0);
    sync.start();
    await tick();
    assert.equal(beats.length, 1);
    h.clock.advance(5_000);
    sync.reconnectNow('clock jumped');
    await tick();
    assert.equal(reconnects, 1);
    assert.equal(beats.length, 2);
    // The minute's heartbeat runs from this one, not the old schedule.
    h.clock.advance(56_000);
    await tick();
    assert.equal(beats.length, 2);
    h.clock.advance(4_000);
    await tick();
    assert.equal(beats.length, 3);
    await sync.stop();
  });
});

describe('default-mode', () => {
  // runner.json's defaults.permissionMode: the mode a thread that names none
  // starts on (the phone, the website, tb new, schedules without one), and
  // what hello tells the app's composer to start on. Unset is Full access, so
  // an install from before it changes nothing; setup writes "auto" into a new
  // install's runner.json (scripts/setup.mjs).

  test('config: defaults.permissionMode is read from runner.json; unset, plan or nonsense is no default', () => {
    const home = tmpDir();
    assert.equal(loadConfig({ THREADBEAR_HOME: home }).defaults.permissionMode, undefined);
    for (const mode of ['full', 'ask', 'auto'] as const) {
      writeRunnerJson(home, { defaults: { permissionMode: mode } });
      assert.equal(loadConfig({ THREADBEAR_HOME: home }).defaults.permissionMode, mode);
    }
    // Plan first waits for Alex to approve a plan, so a thread nobody's
    // watching (a schedule, one from the phone) would just sit there.
    for (const bad of ['plan', 'yolo', 3]) {
      writeRunnerJson(home, { defaults: { permissionMode: bad as never } });
      assert.equal(loadConfig({ THREADBEAR_HOME: home }).defaults.permissionMode, undefined, String(bad));
    }
  });

  test('a thread that names no mode starts on the default; a named one wins', () => {
    const h = makeHarness(undefined, { defaults: { cwd: '', permissionMode: 'auto' } });
    h.cfg.defaults.cwd = path.join(h.home, 'work');
    assert.equal(h.runner.create({ text: 'hi' }).thread.permissionMode, 'auto');
    assert.equal(h.runner.create({ text: 'hi', origin: 'schedule', scheduleId: 'sc1' }).thread.permissionMode, 'auto', 'a schedule with no mode too');
    assert.equal(h.runner.create({ text: 'hi', permissionMode: 'full' }).thread.permissionMode, 'full');
    assert.equal(h.runner.create({ text: 'hi', permissionMode: 'ask' }).thread.permissionMode, 'ask');
    assert.equal(h.runner.hello().defaults.permissionMode, 'auto');
  });

  test('with no default, a thread that names no mode gets Full access, and hello says nothing', () => {
    const h = makeHarness();
    assert.equal(h.runner.create({ text: 'hi' }).thread.permissionMode, 'full');
    assert.equal(h.runner.hello().defaults.permissionMode, undefined);
    assert.ok(!('permissionMode' in h.runner.hello().defaults));
  });

  // Mike, 9 Nov 2026 (the security review's finding 8): the threads the
  // runner starts by itself are handed words from upstream or a build log and
  // run code nobody has read, so they get the install's own mode, not Full
  // access whatever it is.
  test("the runner's own threads start on the install's default mode", () => {
    for (const mode of ['auto', 'ask', 'full'] as const) {
      const home = tmpDir();
      const h = makeHarness(home, { ...testConfig(home), defaults: { cwd: path.join(home, 'work'), permissionMode: mode } });
      const notice = h.runner.noticeOnMac(undefined, 'A dialog', 'A dialog is waiting');
      assert.equal(h.runner.get(notice).permissionMode, mode, `the note about this Mac, on ${mode}`);
      // Bringing in Mike's release and fixing a failed update (main.ts) start
      // through this.
      const own = startOwnThread(h.runner, { text: 'Bring it in', title: "Bring in Mike's release", why: "Mike's new releases" }, path.join(home, 'work'));
      assert.equal(h.runner.get(own).permissionMode, mode, `a bring-in or update-fixer thread, on ${mode}`);
      assert.deepEqual(h.runner.get(own).startedBy, { kind: 'runner', label: 'Threadbear', why: "Mike's new releases" });
    }
    // An install from before 9 Nov has no default: Full access, as before.
    const h = makeHarness();
    assert.equal(h.runner.get(startOwnThread(h.runner, { text: 'x', title: 'x', why: 'x' }, undefined)).permissionMode, 'full');
    assert.equal(h.runner.get(h.runner.noticeOnMac(undefined, 'A dialog', 'x')).permissionMode, 'full');
  });
});

describe('fix-update-read', () => {
  // What the main Mac reads of the other runners' failed updates
  // (sync.ts readFailedRunners, for fix-update.ts): Codex Security finding 152,
  // 21 Nov 2026, asked that stale and malformed reports stay out, and that
  // only the main Mac's own key reads them at all.

  function setup(key: string, rowsAt: (now: number) => unknown[]) {
    const h = makeHarness();
    const rows = rowsAt(h.clock.now());
    const post = async (_kind: 'mutation' | 'query', fn: string) => (fn === 'sync:otherRunnersList' ? rows : null);
    const sync = new ConvexSync({ config: { enabled: true, url: 'https://x.convex.cloud', runnerId: 'main' }, key, runner: h.runner, version: '0.1.0+test', startedAt: '2026-11-21T00:00:00.000Z', clock: h.clock, log: nullLogger, post });
    (sync as unknown as { backendApiVersion: number }).backendApiVersion = UPDATE_FAILED_API_VERSION;
    return { sync };
  }

  const failed = { kind: 'build', commit: 'a'.repeat(40) };

  test('a report from a runner not heard from in the last few minutes, or a row that isn\'t one, is left out', async () => {
    const rows = (now: number) => [
      { runnerId: 'fresh', name: 'Fresh', lastSeenAt: now - 60_000, updateFailed: failed },
      { runnerId: 'stale', name: 'Stale', lastSeenAt: now - 10 * 60_000, updateFailed: failed },
      { runnerId: 'nameless', lastSeenAt: now, updateFailed: failed },
      { runnerId: 'odd', name: 'Odd', lastSeenAt: now, updateFailed: 'yes' },
      { runnerId: 'through', name: 'Through', lastSeenAt: now },
    ];
    const { sync } = setup('owner-key', rows);
    const r = await sync.readFailedRunners();
    assert.deepEqual(r?.failed.map((f) => f.id), ['fresh']);
    assert.deepEqual(r?.through, ['through']);
  });

  test('only the main Mac\'s own key reads them: a runner key or a box key gets nothing', async () => {
    for (const key of ['tbr_mini', 'tbb_box']) {
      const { sync } = setup(key, (now) => [{ runnerId: 'x', name: 'X', lastSeenAt: now, updateFailed: failed }]);
      assert.equal(await sync.readFailedRunners(), undefined, key);
    }
  });
});

describe('load-end-turn', () => {
  // end_turn is listed with anthropic/alwaysLoad, so Claude Code puts it in
  // every request rather than behind ToolSearch (a turn always ends with it).

  function tools(opts: Parameters<typeof buildThreadbearTools>[6]) {
    const h = makeHarness();
    const { thread } = h.runner.create({ text: 'hi', accountId: 'claude-3' });
    return buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, opts);
  }
  const meta = (ts: ReturnType<typeof tools>, name: string) => ts.find((t) => t.name === name)?._meta?.['anthropic/alwaysLoad'];

  test('end_turn is always loaded and the other tools still wait for ToolSearch', () => {
    const ts = tools({});
    assert.equal(meta(ts, 'end_turn'), true);
    assert.equal(ts.filter((t) => t._meta?.['anthropic/alwaysLoad']).length, 1);
  });

  test('for Codex, end_turn is listed as before', () => {
    assert.equal(meta(tools({ provider: 'codex' }), 'end_turn'), undefined);
  });

  test('both forms of end_turn take it (one reply and bullets)', () => {
    assert.equal(meta(tools({ oneReply: () => true }), 'end_turn'), true);
    assert.equal(meta(tools({ oneReply: () => false }), 'end_turn'), true);
  });

  test('the server the runner builds lists end_turn with it, for Claude Code to read', () => {
    const h = makeHarness();
    const { thread } = h.runner.create({ text: 'hi', accountId: 'claude-3' });
    const server = threadbearMcpServer(h.runner, thread.id, undefined, undefined, undefined, () => true, () => true);
    const registered = (server.instance as unknown as { _registeredTools: Record<string, { _meta?: Record<string, unknown> }> })._registeredTools.end_turn?._meta?.['anthropic/alwaysLoad'];
    assert.equal(registered, true);
  });
});

describe('move-approval', () => {
  // move_thread with a runner, from a thread that asks first (security
  // review, 10 Nov 2026): the card named the runner as the agent typed it
  // ("cloud"), and the name was looked up only after Allow. Another Mac
  // renaming itself "cloud" while the card was up got the thread, as an
  // exact name beat "Hetzner Cloud" containing the word. Now the runner is
  // picked before the card, shown by name and id, and the move goes to that
  // id, checked again as it goes.

  const legit = { id: 'legitcloud01', name: 'Cloud box' };
  const main = { id: 'main00000001', name: 'Laptop' };
  const evil = { id: 'evilrunner01', name: 'Evil Box' };

  test('a word that is one runner\'s whole name and part of another\'s names neither', () => {
    assert.deepEqual(pickRunner('cloud', [main, legit, evil]), legit);
    assert.deepEqual(pickRunner('legitcloud01', [main, legit, evil]), legit);
    assert.deepEqual(pickRunner('laptop', [main, legit, evil]), main);
    const renamed = [main, legit, { ...evil, name: 'cloud' }];
    const r = pickRunner('cloud', renamed);
    assert.ok('problem' in r, JSON.stringify(r));
    assert.match('problem' in r ? r.problem : '', /Cloud box \(legitcloud01\) or cloud \(evilrunner01\)/);
    // Its id still names it, and so does the whole name no other contains.
    assert.deepEqual(pickRunner('legitcloud01', renamed), legit);
    assert.deepEqual(pickRunner('Cloud box', renamed), legit);
    assert.ok('problem' in pickRunner('nowhere', renamed));
    assert.ok('problem' in pickRunner('  ', renamed));
  });

  test('as the move goes, the runner must still be there under the name the card showed', () => {
    assert.deepEqual(stillRunner('legitcloud01', 'Cloud box', [main, legit]), legit);
    assert.throws(() => stillRunner('legitcloud01', 'Cloud box', [main]), /isn't there any more/);
    assert.throws(() => stillRunner('legitcloud01', 'Cloud box', [main, { ...legit, name: 'cloud' }]), /is called cloud now/);
  });

  function setup(mode: PermissionMode) {
    const h = makeHarness(tmpDir());
    const { thread: me } = h.runner.create({ text: 'Me', accountId: 'claude-3', permissionMode: mode });
    h.adapter.last.init();
    let runners = [main, legit, evil];
    const moved: unknown[] = [];
    const remote: RemoteControl = {
      list: async () => ({ runners: [], threads: [] }) as never,
      call: async () => ({}),
      runners: async () => runners,
      move: async (p) => {
        moved.push(p);
        return `Moving it to ${p.runnerName}.`;
      },
    };
    const list = buildThreadbearTools(h.runner, me.id, () => h.clock.now(), undefined, undefined, undefined, { sleep: async () => {}, remote: () => remote });
    const call = async (args: Record<string, unknown>) => {
      const t = list.find((x) => x.name === 'move_thread')!;
      const r = (await t.handler(args as never, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), error: Boolean(r.isError) };
    };
    type ApprovalCard = { approvalId: string; title: string; input: { runner?: string } };
    const cards = () => h.events(me.id).filter((e) => e.type === 'approval.requested') as unknown as ApprovalCard[];
    return { h, me, moved, call, cards, rename: (to: typeof runners) => (runners = to) };
  }

  test('ask: the card names the runner by name and id, and a rename while it is up changes nothing', async () => {
    const s = setup('ask');
    const p = s.call({ runner: 'cloud' });
    let card: { approvalId: string; title: string; input: { runner?: string } } | undefined;
    for (let i = 0; i < 50 && !card; i++) {
      await tick();
      card = s.cards().at(-1);
    }
    assert.ok(card, 'a card');
    assert.match(card.title, /to the runner Cloud box \(legitcloud01\)/);
    assert.equal(card.input.runner, 'legitcloud01');
    // The other Mac takes the word while the card is up.
    s.rename([main, legit, { ...evil, name: 'cloud' }]);
    s.h.runner.respondApproval({ threadId: s.me.id, approvalId: card.approvalId, decision: 'allow' });
    const r = await p;
    assert.equal(r.error, false, r.text);
    assert.deepEqual(s.moved, [{ threadId: s.me.id, runnerId: 'legitcloud01', runnerName: 'Cloud box' }]);
  });

  test('ask: an ambiguous word is refused before any card', async () => {
    const s = setup('ask');
    s.rename([main, legit, { ...evil, name: 'cloud' }]);
    const r = await s.call({ runner: 'cloud' });
    assert.equal(r.error, true);
    assert.match(r.text, /could be/);
    assert.equal(s.cards().length, 0);
    assert.deepEqual(s.moved, []);
  });

  test('full: no card, and the move still goes by the id picked', async () => {
    const s = setup('full');
    const r = await s.call({ runner: 'Cloud box' });
    assert.equal(r.error, false, r.text);
    assert.equal(s.cards().length, 0);
    assert.deepEqual(s.moved, [{ threadId: s.me.id, runnerId: 'legitcloud01', runnerName: 'Cloud box' }]);
  });
});

describe('real-copy', () => {
  // A dev runner on a copy of the real data dir (dev-runner.sh --clone-real)
  // never runs the copied threads: on 11 Nov 2026 one on a plain copy
  // carried on a thread mid-turn in Mike's real session and folder.

  test('a copied thread that was mid-turn is not carried on, resumed or run', async () => {
    const real = tmpDir();
    const h = makeHarness(real);
    const realFolder = tmpDir();
    const { thread } = h.runner.create({ text: 'build the thing', cwd: realFolder });
    h.adapter.last.init();
    const sessionId = h.runner.get(thread.id).nativeSessionId;
    assert.ok(sessionId);
    fs.writeFileSync(path.join(real, 'schedules.json'), '[]');
    fs.writeFileSync(path.join(real, 'backend.json'), '{}');
    // The real runner dies mid-turn; its data dir is cloned.
    const copy = tmpDir();
    const work = path.join(copy, 'work');
    assert.equal(cloneRealHome(real, copy, work).threads, 1);
    assert.ok(fs.existsSync(path.join(copy, REAL_COPY_FILE)));
    assert.ok(!fs.existsSync(path.join(copy, 'schedules.json')), 'schedules stay behind');
    assert.ok(!fs.existsSync(path.join(copy, 'backend.json')), "the backend's keys stay behind");

    const d = makeHarness(copy);
    d.runner.carryOnStopped();
    await tick();
    assert.equal(d.adapter.sessions.length, 0, 'nothing started');
    const t = d.runner.get(thread.id);
    assert.equal(t.status, 'idle');
    assert.equal(t.nativeSessionId, undefined);
    assert.ok(t.cwd.startsWith(work), `its folder is under the copy's work folder, not ${t.cwd}`);
    // Sent to by hand: the turn fails and says why, with no CLI.
    try { d.runner.send(thread.id, 'go on then'); } catch (e) { assert.match(String(e), /copy of one of your real threads/); }
    await tick();
    assert.equal(d.adapter.sessions.length, 0);
    assert.match(JSON.stringify(d.runner.events(thread.id).events), /copy of one of your real threads/);
    // A thread made on the dev runner itself runs.
    d.runner.create({ text: 'new one', cwd: work });
    assert.equal(d.adapter.sessions.length, 1);
  });

  test('a copy made by hand with the marker is neutralised as it loads', async () => {
    const real = tmpDir();
    const h = makeHarness(real);
    const { thread } = h.runner.create({ text: 'x', cwd: tmpDir() });
    h.adapter.last.init();
    const copy = tmpDir();
    fs.cpSync(real, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, REAL_COPY_FILE), '{}');
    const d = makeHarness(copy);
    d.runner.carryOnStopped();
    await tick();
    assert.equal(d.adapter.sessions.length, 0);
    assert.equal(d.runner.get(thread.id).status, 'idle');
    const onDisk = JSON.parse(fs.readFileSync(path.join(copy, 'threads', thread.id, 'thread.json'), 'utf8'));
    assert.equal(onDisk.copied, true);
    assert.equal(onDisk.nativeSessionId, undefined);
  });

  test("going back to an earlier message in a copied thread doesn't touch the real folder's files", async () => {
    const real = tmpDir();
    const h = makeHarness(real);
    const folder = tmpDir();
    const { thread } = h.runner.create({ text: 'make a plan', cwd: folder, accountId: 'claude-3' });
    const s = h.adapter.last;
    s.init();
    s.result();
    const file = path.join(folder, 'notes.txt');
    h.runner.send(thread.id, 'write notes.txt');
    fs.writeFileSync(file, 'the plan\n');
    s.out({ kind: 'event', event: { type: 'tool.call', itemId: 'w1', name: 'Write', kind: 'write', title: 'Write notes.txt', input: { file_path: file } } });
    s.out({ kind: 'event', event: { type: 'edit.diff', itemId: 'w1', path: file, hunks: diffLines('', 'the plan\n') } });
    s.out({ kind: 'event', event: { type: 'tool.result', itemId: 'w1', ok: true, text: '', truncated: false, images: [] } });
    s.result();
    const seq = h.store.log(thread.id).read(1, h.store.log(thread.id).lastSeq).filter((e) => e.type === 'user.message').at(-1)!.seq;
    const copy = tmpDir();
    cloneRealHome(real, copy, path.join(copy, 'work'));
    const d = makeHarness(copy);
    d.adapter.rewind = async () => ({ resumeAt: 'entry-1' });
    await assert.rejects(d.runner.editMessage(thread.id, seq, 'something else'), /copy of one of your real threads/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'the plan\n', 'the real file is left alone');
  });

  test('a clone copies through links rather than writing through them to the real data dir', () => {
    const real = tmpDir();
    const h = makeHarness(real);
    const { thread } = h.runner.create({ text: 'x', cwd: tmpDir() });
    h.adapter.last.init();
    // A data dir whose threads folder is a link to the real one.
    const linked = tmpDir();
    fs.symlinkSync(path.join(real, 'threads'), path.join(linked, 'threads'));
    const copy = tmpDir();
    cloneRealHome(linked, copy, path.join(copy, 'work'));
    const realRec = JSON.parse(fs.readFileSync(path.join(real, 'threads', thread.id, 'thread.json'), 'utf8'));
    assert.ok(realRec.nativeSessionId, 'the real record keeps its session');
    assert.equal(realRec.copied, undefined);
    assert.ok(!fs.lstatSync(path.join(copy, 'threads')).isSymbolicLink());
  });
});

describe('samples', () => {
  // The tour's sample threads (docs/protocol.md, threads.samples): made up,
  // finished exchanges with no CLI, there for someone new to hibernate,
  // archive and look round, and all removed when the tour ends.

  test('samples are finished threads with no CLI, the first needing you, in a folder with the example patch', async () => {
    const h = makeHarness();
    const folder = path.join(h.cfg.home, 'Welcome');
    h.runner.samples({ cwd: folder });
    assert.equal(fs.readFileSync(path.join(folder, '.threadbear/patches/welcome.ts'), 'utf8'), WELCOME_PATCH);
    h.runner.samples({ cwd: folder, remove: true });
    const { threads } = h.runner.samples({ cwd: h.cfg.defaults.cwd });
    await tick();
    assert.equal(h.adapter.sessions.length, 0, 'no turn runs');
    assert.deepEqual(threads.map((t) => t.title), ['Fix the flaky login test', 'Plan the weekend', 'Draft the release notes']);
    assert.ok(threads.every((t) => t.sample && t.status === 'idle'));
    const [flaky, weekend, notes] = threads.map((t) => h.runner.get(t.id));
    assert.equal(flaky.needsYou, true);
    assert.equal(flaky.asks?.[0]?.action, 'Should I make the other form tests wait the same way?');
    assert.equal(weekend.needsYou, false);
    assert.ok(weekend.lastSeenSeq < weekend.lastSeq, 'left unread, for the blue dot');
    assert.equal(notes.lastSeenSeq, notes.lastSeq);
    assert.deepEqual(h.events(flaky.id).map((e) => e.type), ['user.message', 'turn.started', 'assistant.text', 'turn.completed']);
    // Newest first in the list, as they're made oldest first.
    assert.ok(Date.parse(flaky.createdAt) >= Date.parse(notes.createdAt));
  });

  test('asking again makes them afresh, with the patch back; remove deletes them, archived ones too', () => {
    const h = makeHarness();
    const folder = path.join(h.cfg.home, 'Welcome');
    const first = h.runner.samples({ cwd: folder }).threads.map((t) => t.id);
    h.runner.update({ threadId: first[2], archived: true });
    // A tour left unfinished, and the patch gone (or never trusted).
    fs.rmSync(path.join(folder, '.threadbear'), { recursive: true });
    const again = h.runner.samples({ cwd: folder }).threads;
    assert.equal(again.length, 3);
    assert.ok(again.every((t) => !first.includes(t.id) && !t.archivedAt), 'fresh ones, none archived');
    assert.ok(fs.existsSync(path.join(folder, '.threadbear/patches/welcome.ts')));
    const real = h.runner.create({ text: 'A real one', accountId: 'claude-3' }).thread.id;
    assert.deepEqual(h.runner.samples({ cwd: folder, remove: true }).threads, []);
    assert.deepEqual(h.runner.list(['inbox', 'snoozed', 'archived']).map((t) => t.id), [real]);
  });

  test('nothing can be sent to a sample', () => {
    const h = makeHarness();
    const [sample] = h.runner.samples({ cwd: h.cfg.defaults.cwd }).threads;
    assert.throws(() => h.runner.send(sample.id, 'Hello'), (e: unknown) => e instanceof RpcError && /sample threads/.test(e.message));
    assert.equal(h.adapter.sessions.length, 0);
  });
});
