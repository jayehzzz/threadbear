// Virtual runner threads through the relay (relay.ts):
// 1. Deleting an archived virtual-runner thread calls the backend
//    (boxes:deleteThread), gated on API 119; another Mac's is still deleted there.
// 2. A virtual-runner thread is named after its virtual runner ("Cloud (Fly)")
//    rather than its machine id, and offers this Mac's login its cloud token
//    is for, with that login's models.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Relay } from '../../src/relay.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { ThreadIndex, type RemoteThreads } from '../../src/thread-index.ts';
import { makeHarness } from '../helpers/fakes.ts';

const T = 'thread-on-a-box';
const at = new Date('2026-11-25T05:00:00Z').toISOString();
const MAC = 'mac000000001';
const BOX = 'box000000001';

const accountRows: Record<string, unknown[]> = {
  [MAC]: [
    { runnerId: MAC, id: 'claude-main', provider: 'claude', title: 'Main', email: 'wayne@example.com', models: [{ id: 'opus', title: 'Opus' }, { id: 'fable', title: 'Fable' }] },
    { runnerId: MAC, id: 'claude-two', provider: 'claude', title: 'Two', email: 'other@example.com', models: [{ id: 'sonnet', title: 'Sonnet' }, { id: 'haiku', title: 'Haiku' }] },
    { runnerId: MAC, id: 'codex-main', provider: 'codex', title: 'Codex', email: 'wayne@example.com' },
  ],
  [BOX]: [],
};

function makeRelay(opts: { box: boolean; login?: string; apiVersion?: number; del?: (threadId: string) => Promise<unknown> }) {
  const remote: RemoteThreads = {
    runners: [
      {
        id: BOX,
        name: opts.box ? 'e82d4d91b721d8' : 'mac-mini',
        online: true,
        lastSeenAt: at,
        ...(opts.box ? { box: { state: 'gone', service: 's1', login: opts.login ?? 'Wayne@example.com' } } : {}),
      },
    ],
    threads: [
      {
        runnerId: BOX,
        threadId: T,
        title: 'A thread',
        cwd: '/work/x',
        accountId: 'claude-main',
        provider: 'claude',
        status: 'idle',
        needsYou: false,
        unread: false,
        preview: '',
        createdAt: at,
        lastActivityAt: at,
        archivedAt: at,
      },
    ],
    services: [{ id: 's1', name: 'Cloud (Fly)', provider: 'fly' }],
  };
  const asked: string[] = [];
  const relay = new Relay({
    source: () => ({
      key: 'owner',
      apiVersion: opts.apiVersion ?? 119,
      upload: async () => '',
      download: async () => new Uint8Array(),
      post: async (_k, fn, args) => {
        asked.push(`${fn}:${args.runnerId}`);
        if (fn === 'relay:remotePools') return null;
        return accountRows[String(args.runnerId)] ?? [];
      },
    }),
    remote: () => remote,
    publish: () => undefined,
    subscribed: () => false,
    ...(opts.del ? { deleteBoxThread: opts.del } : {}),
    ownRunnerId: () => MAC,
    clock: new FakeClock(),
    log: nullLogger,
  });
  return { relay, asked };
}

test("a virtual runner's archived thread is deleted by the backend", async () => {
  const asked: string[] = [];
  const { relay } = makeRelay({ box: true, del: async (id) => void asked.push(id) });
  assert.deepEqual(await relay.call(T, 'threads.delete', { threadId: T }), {});
  assert.deepEqual(asked, [T]);
});

test('deleting a virtual runner thread on an older backend refuses cleanly before calling boxes:deleteThread', async () => {
  const asked: string[] = [];
  const { relay } = makeRelay({ box: true, apiVersion: 118, del: async (id) => void asked.push(id) });
  await assert.rejects(relay.call(T, 'threads.delete', { threadId: T }), /Convex backend is updated/);
  assert.deepEqual(asked, []);
});

test('what the backend says about a delete it refused reaches the app', async () => {
  const { relay } = makeRelay({
    box: true,
    del: async () => {
      throw Object.assign(new Error('ConvexError'), { data: { kind: 'conflict', message: 'Its machine is still being put away. Try again in a minute.' } });
    },
  });
  await assert.rejects(relay.call(T, 'threads.delete', { threadId: T }), /still being put away/);
});

test("another Mac's thread is still deleted on that Mac", async () => {
  const asked: string[] = [];
  const { relay } = makeRelay({ box: false, del: async (id) => void asked.push(id) });
  await assert.rejects(relay.call(T, 'threads.delete', { threadId: T }), /isn't possible through Convex yet/);
  assert.deepEqual(asked, []);
});

test("a box's thread offers this Mac's login its cloud token is for, with its models", async () => {
  const { relay, asked } = makeRelay({ box: true });
  const got = await relay.logins(BOX);
  assert.deepEqual(asked, [`relay:remoteAccounts:${MAC}`]);
  assert.deepEqual((got.accounts as { id: string }[]).map((a) => a.id), ['claude-main']);
  assert.deepEqual((got.accounts as { models: { id: string }[] }[])[0]!.models.map((m) => m.id), ['opus', 'fable']);
});

test("a box running on a secondary Mac login (claude-two) maps that login to claude-main with its title and models", async () => {
  const { relay, asked } = makeRelay({ box: true, login: 'other@example.com' });
  const got = await relay.logins(BOX);
  assert.deepEqual(asked, [`relay:remoteAccounts:${MAC}`]);
  const accounts = got.accounts as { id: string; title: string; email: string; models: { id: string }[] }[];
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.id, 'claude-main', 'mapped to the account id the box actually recognizes');
  assert.equal(accounts[0]!.title, 'Two');
  assert.equal(accounts[0]!.email, 'other@example.com');
  assert.deepEqual(accounts[0]!.models.map((m) => m.id), ['sonnet', 'haiku']);
  assert.equal(got.defaults.accountId, 'claude-main');
});

test("another Mac's thread still offers that Mac's own logins", async () => {
  const { relay, asked } = makeRelay({ box: false });
  await relay.logins(BOX);
  assert.ok(asked.includes(`relay:remoteAccounts:${BOX}`));
  assert.ok(!asked.includes(`relay:remoteAccounts:${MAC}`));
});

test("a box's thread is named after its virtual runner where the relay names it", async () => {
  const { relay } = makeRelay({ box: true });
  await assert.rejects(relay.call(T, 'threads.update', { threadId: T, cwd: '/elsewhere' }), /Do it on Cloud \(Fly\)\./);
});

test('a healthy secondary-login box (no token warning) keeps its login through ThreadIndex into Relay.logins', async () => {
  const h = makeHarness();
  let onRunners: ((v: unknown) => void) | undefined;
  const index = new ThreadIndex({
    post: async () => null,
    subscribe: (fn, _args, onUpdate) => {
      if (fn === 'sync:otherRunnersList') onRunners = onUpdate;
      return () => undefined;
    },
    key: 'owner',
    runnerId: MAC,
    home: h.home,
    host: h.runner,
    publish: () => undefined,
    clock: h.clock,
    log: nullLogger,
    takesSince: () => true,
  });
  index.start();
  index.list();
  // Healthy cloud token: backend emits `login` without `token`.
  onRunners!([{ runnerId: BOX, name: 'e82d4d91b721d8', lastSeenAt: h.clock.now(), box: { state: 'awake', service: 's1', login: 'other@example.com' } }]);
  assert.deepEqual(index.list().runners.find((r) => r.id === BOX)?.box, { state: 'awake', service: 's1', login: 'other@example.com' });

  const relay = new Relay({
    source: () => ({
      key: 'owner',
      apiVersion: 119,
      upload: async () => '',
      download: async () => new Uint8Array(),
      post: async (_k, fn, args) => {
        if (fn === 'relay:remotePools') return null;
        return accountRows[String(args.runnerId)] ?? [];
      },
    }),
    remote: () => index.list(),
    publish: () => undefined,
    subscribed: () => false,
    ownRunnerId: () => MAC,
    clock: h.clock,
    log: nullLogger,
  });
  const got = await relay.logins(BOX);
  const accounts = got.accounts as { id: string; title: string; email: string; models: { id: string }[] }[];
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.id, 'claude-main');
  assert.equal(accounts[0]!.title, 'Two', 'resolved the secondary Mac login rather than falling back to claude-main');
  assert.equal(accounts[0]!.email, 'other@example.com');
  assert.deepEqual(accounts[0]!.models.map((m) => m.id), ['sonnet', 'haiku']);
  index.stop();
});
