// Small runner + Convex sync tests (coordinator sync, remote reset hints, share ordering).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { COORDINATORS_API_VERSION, forBackend, toThreadDoc, RESET_HINT_API_VERSION, toAccountDoc, ConvexSync, BACKEND_API_VERSION, SETTLE_MS, type ThreadDoc } from '../../src/sync.ts';
import { toIndexRow } from '../../src/thread-index.ts';
import { load } from '../helpers/convex-memory.ts';
import { RpcServer } from '../../src/rpc.ts';
import { RunnerClient } from '../../src/client.ts';
import { nullLogger } from '../../src/log.ts';
import type { Account } from '../../src/protocol.ts';
import path from 'node:path';

describe('coordinator-sync', () => {
  test('coordinator metadata reaches phones and remote Macs, and old backends receive normal rows', () => {
    const h = makeHarness();
    const { thread } = h.runner.create({ text: 'Coordinate the project', accountId: 'claude-3' });
    const awake = { ...thread, coordinatorProjectId: 'p_threadbear' };
    const awakeDoc = toThreadDoc(awake, 'r1', h.clock.now());
    assert.equal(awakeDoc.coordinatorProjectId, 'p_threadbear');
    assert.equal(awakeDoc.view, 'inbox');
    assert.equal(forBackend(awakeDoc, COORDINATORS_API_VERSION, h.clock.now()).coordinatorProjectId, 'p_threadbear');
    const idleDoc = toThreadDoc({ ...awake, waitState: 'hibernating' }, 'r1', h.clock.now());
    assert.equal(idleDoc.coordinatorProjectId, 'p_threadbear');
    assert.equal(idleDoc.view, 'hibernating');
    const t = { ...awake, snoozedUntil: new Date(h.clock.now() + 3600_000).toISOString(), starredAt: thread.lastActivityAt };
    const doc = toThreadDoc(t, 'r1', h.clock.now());
    assert.equal(doc.coordinatorProjectId, 'p_threadbear');
    assert.equal(doc.view, 'inbox');
    assert.equal(forBackend(doc, COORDINATORS_API_VERSION, h.clock.now()).coordinatorProjectId, 'p_threadbear');
    const old = forBackend(doc, COORDINATORS_API_VERSION - 1, h.clock.now());
    assert.equal(old.coordinatorProjectId, undefined);
    assert.equal(old.view, 'inbox');
    const oldUnstarred = forBackend(toThreadDoc({ ...awake, snoozedUntil: t.snoozedUntil }, 'r1', h.clock.now()), COORDINATORS_API_VERSION - 1, h.clock.now());
    assert.equal(oldUnstarred.coordinatorProjectId, undefined);
    assert.equal(oldUnstarred.view, 'hibernating');
    assert.equal(toIndexRow(t).coordinatorProjectId, 'p_threadbear');
    assert.equal(toIndexRow(t, true, true, true, true, true, true, true, false).coordinatorProjectId, undefined);
    assert.equal(toThreadDoc({ ...t, archivedAt: t.lastActivityAt }, 'r1', h.clock.now()).view, 'den');
  });

  test('bad coordinator hints are omitted rather than moving an ordinary thread', () => {
    const h = makeHarness();
    const { thread } = h.runner.create({ text: 'Ordinary work', accountId: 'claude-3' });
    for (const bad of ['', '  ', 12, null, {}]) {
      const t = { ...thread, coordinatorProjectId: bad as string };
      assert.equal(toThreadDoc(t, 'r1', h.clock.now()).coordinatorProjectId, undefined);
      assert.equal(toIndexRow(t).coordinatorProjectId, undefined);
    }
  });
});

describe('reset-hint-remote', () => {
  // A login's usage resets and the hint to use one, across machines
  // (docs/protocol/settings.md, "Telling Mike about resets"): a subscription is
  // one limit wherever it's signed in, so the count and the hint go up with the
  // login's row (backend API 104), and Use a reset in a remote thread's login
  // list spends it on this Mac's twin of that login, or else on that runner.

  // What the tests read back of an account row.
  type Doc = { resetHint?: unknown; usage: { resets?: unknown } };

  const OUT: Account = {
    id: 'codex-1',
    provider: 'codex',
    title: 'Codex · alex@example.net',
    configDir: '/tmp/codex-1',
    email: 'alex@example.net',
    usage: { windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: 0 }], readAt: '2026-11-26T05:00:00.000Z', source: 'live', blocked: true, resets: { available: 2, nextExpiresAt: '2026-12-10T00:00:00.000Z', readAt: '2026-11-26T05:00:00.000Z' } },
    resetHint: { why: 'out', available: 2, nextExpiresAt: '2026-12-10T00:00:00.000Z' },
  };

  test("a login's row carries its resets and hint only to a backend that takes them", () => {
    const doc = toAccountDoc(OUT, RESET_HINT_API_VERSION) as Doc;
    assert.deepEqual(doc.resetHint, OUT.resetHint);
    assert.deepEqual(doc.usage.resets, OUT.usage!.resets);
    const old = toAccountDoc(OUT, RESET_HINT_API_VERSION - 1) as Doc;
    assert.equal(old.resetHint, undefined);
    assert.equal(old.usage.resets, undefined);
  });

  test('the backend keeps the row, hands it to another runner and the Mac, and lets only the owner key queue a reset', async () => {
    const { memoryBackend, call } = await import('../helpers/convex-memory.ts');
    const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
    const sync = load('sync');
    const relay = load('relay');
    const prevKey = process.env.RUNNER_KEY;
    const prevNext = process.env.RUNNER_KEY_NEXT;
    process.env.RUNNER_KEY = 'owner-key';
    delete process.env.RUNNER_KEY_NEXT;
    try {
      const b = memoryBackend();
      const BRUCE = 'b2c3d4e5f6a7';
      const MINI = 'cb921b2447ea';
      await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256('tbr_mac-mini'), name: 'mac-mini', createdAt: 1 });
      await b.ctx.db.insert('runners', { runnerId: MINI, name: 'mac-mini', version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: Date.now() });
      // Bruce writes with the owner key, so its readings are shared.
      await call(b.ctx, sync.upsertAccounts, { key: 'owner-key', runnerId: BRUCE, removed: [], accounts: [toAccountDoc(OUT, RESET_HINT_API_VERSION)] });
      const rows = (await call(b.ctx, relay.remoteAccounts, { key: 'owner-key', runnerId: BRUCE })) as Doc[];
      assert.deepEqual(rows[0].resetHint, OUT.resetHint);
      const shared = (await call(b.ctx, sync.sharedUsage, { key: 'owner-key', runnerId: 'm5aaaaaaaaaa' })) as (Doc & { provider: string })[];
      assert.deepEqual(shared.find((r) => r.provider === 'codex')?.usage.resets, OUT.usage!.resets);
      // Use a reset on a login only the Mac mini has: the owner's key alone, and
      // nothing but the login goes in the row.
      const { commandArgs } = relay as { commandArgs: (kind: string, a: unknown) => Record<string, unknown> };
      assert.deepEqual(commandArgs('call', { method: 'accounts.useReset', params: { accountId: 'codex-1', extra: 'x' } }), { method: 'accounts.useReset', params: { accountId: 'codex-1' } });
      assert.throws(() => commandArgs('call', { method: 'accounts.useReset', params: { accountId: '../x' } }), /needs a login/);
      const args = { method: 'accounts.useReset', params: { accountId: 'codex-1' } };
      await assert.rejects(call(b.ctx, relay.queueCommand, { key: 'tbr_mac-mini', runnerId: MINI, kind: 'call', args }));
      const id = await call(b.ctx, relay.queueCommand, { key: 'owner-key', runnerId: MINI, kind: 'call', args });
      assert.equal((b.rows('commands') as unknown as { _id: unknown; args: { from?: string } }[]).find((c) => c._id === id)?.args.from, 'mac');
    } finally {
      if (prevKey === undefined) delete process.env.RUNNER_KEY; else process.env.RUNNER_KEY = prevKey;
      if (prevNext === undefined) delete process.env.RUNNER_KEY_NEXT; else process.env.RUNNER_KEY_NEXT = prevNext;
    }
  });

  test("Use a reset on a remote thread's login spends it on this runner's twin, else on that runner", async () => {
    const h = makeHarness();
    const spent: string[] = [];
    const relayed: [string, string][] = [];
    const mine: Account = { ...OUT, id: 'codex-main', email: 'Alex@Example.net' };
    h.runner.safeAccounts = () => [mine];
    h.runner.useReset = async (id: string) => (spent.push(id), { outcome: 'reset' as const, account: mine });
    const relay = {
      owns: () => false,
      call: async () => undefined,
      create: async () => undefined,
      listFolder: async () => undefined,
      logins: async () => ({ accounts: [OUT, { ...OUT, id: 'codex-2', email: 'sam@example.net' }, { ...OUT, id: 'claude-main', provider: 'claude' }] }),
      useReset: async (runnerId: string, accountId: string) => (relayed.push([runnerId, accountId]), { outcome: 'reset' }),
    };
    const server = new RpcServer({ host: '127.0.0.1', port: 0, token: 'tok', runner: h.runner, log: nullLogger, relay });
    const { port } = await server.listen();
    const c = new RunnerClient(`ws://127.0.0.1:${port}/rpc`, 'tok');
    try {
      await c.opened;
      // The same email here: one subscription, spent here.
      assert.deepEqual(await c.call('accounts.useReset', { accountId: 'codex-1', runnerId: 'bruce' }), { outcome: 'reset', account: mine });
      assert.deepEqual(spent, ['codex-main']);
      assert.deepEqual(relayed, []);
      // No twin here: on that runner, through Convex.
      assert.deepEqual(await c.call('accounts.useReset', { accountId: 'codex-2', runnerId: 'bruce' }), { outcome: 'reset' });
      assert.deepEqual(relayed, [['bruce', 'codex-2']]);
      // An older app may still ask for a remote Claude reset. The remote
      // runner needn't be online to tell the app where to use it.
      await assert.rejects(c.call('accounts.useReset', { accountId: 'claude-main', runnerId: 'bruce' }), /https:\/\/claude\.ai\/settings\/usage/);
      assert.deepEqual(relayed, [['bruce', 'codex-2']]);
      // Without a runnerId it's this runner's own login, as before.
      await c.call('accounts.useReset', { accountId: 'codex-main' });
      assert.deepEqual(spent, ['codex-main', 'codex-main']);
    } finally {
      c.close();
      await server.close();
    }
  });
});

describe('sync-share-order', () => {
  // A thread's messages never reach the mirror while its row there is still
  // shared by a link Mike has stopped or replaced: share:view reads the row's
  // share and returns the messages (Daybreak, 8 Nov, "Startup settling leaks new
  // messages through revoked share links"). The fake backend here keeps each
  // row's share as the last upsert left it (upsertThreads replaces the row) and
  // records, for every message appended, the link the row had at that moment.

  type Msg = { threadId: string; seq: number; text: string };

  function setup() {
    const h = makeHarness();
    const cachePath = path.join(tmpDir('tb-sync-share-'), 'sync-sent.json');
    const statePath = path.join(path.dirname(cachePath), 'sync-state.json');
    // The mirror: each row's share, and what an anonymous holder of each slug
    // could read through share:view (messages appended while it was "link").
    const share = new Map<string, { access: string; slug: string } | undefined>();
    const readable: { slug: string; msg: Msg }[] = [];
    const appended: Msg[] = [];
    const skipRows = new Set<string>();
    const failUpsert = { value: false };
    const make = () =>
      new ConvexSync({
        config: { enabled: true, url: 'https://x.convex.cloud', name: 'TestMac', runnerId: 'r1' },
        key: 'k',
        runner: h.runner,
        version: '0.1.0+test',
        startedAt: '2026-10-27T00:00:00.000Z',
        clock: h.clock,
        log: nullLogger,
        cachePath,
        statePath,
        home: h.home,
        subscriber: { subscribe: () => () => {}, close: async () => {} },
        post: async (_kind, fn, args) => {
          if (fn === 'sync:heartbeat') return { apiVersion: BACKEND_API_VERSION };
          if (fn === 'sync:upsertThreads') {
            if (failUpsert.value) throw new Error('down');
            const skipped: string[] = [];
            for (const t of args.threads as ThreadDoc[]) {
              if (skipRows.has(t.threadId)) {
                skipped.push(t.threadId);
                continue;
              }
              share.set(t.threadId, t.share);
            }
            return skipped.length ? { skipped } : null;
          }
          if (fn === 'sync:appendMessages') {
            for (const m of args.messages as Msg[]) {
              appended.push(m);
              const s = share.get(m.threadId);
              if (s?.access === 'link') readable.push({ slug: s.slug, msg: m });
            }
            return null;
          }
          if (fn === 'sync:sharedThreads') return [...share].filter(([, s]) => s?.access === 'link').map(([id]) => id);
          if (fn === 'sync:messageHeads') return [];
          return null;
        },
      });
    return { h, make, share, readable, appended, skipRows, failUpsert };
  }

  const tick = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  };

  // Lets the sync's own timers run (no flushNow, which ends the settle early).
  async function run(s: ReturnType<typeof setup>, ms: number) {
    for (let left = ms; left > 0; left -= 500) {
      s.h.clock.advance(Math.min(500, left));
      await tick();
    }
  }

  async function sharedThenRestart(s: ReturnType<typeof setup>) {
    const t = s.h.runner.create({ text: 'hello', cwd: s.h.cfg.defaults.cwd, accountId: 'claude-3' }).thread;
    const slug = s.h.runner.share(t.id, { access: 'link' }).thread.share!.slug;
    const first = s.make();
    first.start();
    await tick();
    await first.flushNow();
    await run(s, 3000);
    await first.flushNow();
    await first.stop();
    assert.equal(s.share.get(t.id)?.access, 'link', 'the mirror has the link');
    return { t, slug };
  }

  for (const how of ['stop sharing', 'a new link'] as const) {
    test(`${how} in the settle after a cached start goes before the thread's next message`, async () => {
      const s = setup();
      const { t, slug } = await sharedThenRestart(s);
      const again = s.make();
      again.start();
      await run(s, 1000);
      if (how === 'stop sharing') s.h.runner.share(t.id, { access: 'off' });
      else s.h.runner.share(t.id, { access: 'link', newLink: true });
      s.h.runner.send(t.id, 'POST-REVOCATION PRIVATE TEXT');
      await run(s, 4000); // well inside SETTLE_MS
      assert.ok(4000 + 1000 < SETTLE_MS);
      assert.ok(s.appended.some((m) => m.text === 'POST-REVOCATION PRIVATE TEXT'), 'the message did go up');
      assert.deepEqual(s.readable.filter((r) => r.slug === slug && r.msg.text === 'POST-REVOCATION PRIVATE TEXT'), [], 'never readable through the old link');
      if (how === 'stop sharing') assert.equal(s.share.get(t.id)?.access, 'off');
      else assert.notEqual(s.share.get(t.id)?.slug, slug);
      await again.stop();
    });
  }

  test('a share stopped while the runner was down is written before any of the thread\'s messages', async () => {
    const s = setup();
    const { t, slug } = await sharedThenRestart(s);
    s.h.runner.share(t.id, { access: 'off' });
    s.h.runner.send(t.id, 'written while sync was off');
    await tick();
    const again = s.make();
    again.start();
    await run(s, 4000);
    assert.equal(s.share.get(t.id)?.access, 'off', 'stopped in the mirror inside the settle');
    assert.deepEqual(s.readable.filter((r) => r.slug === slug && r.msg.text === 'written while sync was off'), []);
    await again.stop();
  });

  test('a stop the backend leaves out holds the thread\'s messages back, and they go once it lands', async () => {
    const s = setup();
    const { t, slug } = await sharedThenRestart(s);
    const again = s.make();
    again.start();
    await again.flushNow();
    s.skipRows.add(t.id);
    s.h.runner.share(t.id, { access: 'off' });
    s.h.runner.send(t.id, 'after the stop');
    await run(s, 6000);
    assert.equal(s.share.get(t.id)?.access, 'link', 'the row was left out');
    assert.ok(!s.appended.some((m) => m.text === 'after the stop'), 'its message waits');
    // Another thread's messages still go.
    const other = s.h.runner.create({ text: 'unrelated', cwd: s.h.cfg.defaults.cwd, accountId: 'claude-3' }).thread;
    await run(s, 3000);
    assert.ok(s.appended.some((m) => m.threadId === other.id), 'other threads are not held up');
    // The backend takes it next time: the row, then the message.
    s.skipRows.clear();
    s.h.runner.update({ threadId: t.id, title: 'Renamed' });
    await run(s, 3000);
    await again.flushNow();
    assert.equal(s.share.get(t.id)?.access, 'off');
    assert.ok(s.appended.some((m) => m.text === 'after the stop'), 'it goes once the row is up');
    assert.deepEqual(s.readable.filter((r) => r.slug === slug && r.msg.text === 'after the stop'), []);
    await again.stop();
  });

  test('a stop whose write failed, maybe after landing, keeps messages back until a write goes through', async () => {
    const s = setup();
    const { t, slug } = await sharedThenRestart(s);
    const again = s.make();
    again.start();
    await again.flushNow();
    s.failUpsert.value = true;
    s.h.runner.share(t.id, { access: 'off' });
    s.h.runner.send(t.id, 'during the outage');
    await run(s, 6000);
    assert.ok(!s.appended.some((m) => m.text === 'during the outage'));
    s.failUpsert.value = false;
    await run(s, 70_000);
    await again.flushNow();
    assert.equal(s.share.get(t.id)?.access, 'off');
    assert.ok(s.appended.some((m) => m.text === 'during the outage'));
    assert.deepEqual(s.readable.filter((r) => r.slug === slug && r.msg.text === 'during the outage'), []);
    await again.stop();
  });
});
