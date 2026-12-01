// Synced model-picker favourites (API 116): shared across Mac desktop, iPhone
// and Android via Convex (`starredModels`), with monotonic `rev` ordering,
// one-time atomic seeding from existing local favourites (`onlyIfUnset`) with
// retry on transient failure, and no resurrection of an explicit clear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { call, load, memoryBackend, outcome } from '../helpers/convex-memory.ts';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { nullLogger } from '../../src/log.ts';
import { BACKEND_API_VERSION, ConvexSync, STARRED_MODELS_API_VERSION, validStarredModelKey } from '../../src/sync.ts';
import type { Notification } from '../../src/runner.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const MINI = 'cb921b2447ea';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const syncFn = load('sync');
const phoneFn = load('phone');

async function backendSetup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  const now = Date.now();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  const token = 'phone-token';
  await b.ctx.db.insert('tokens', { hash: await sha256(token), name: 'phone', expiresAt: now + 100_000, createdAt: now });
  return { ...b, token };
}

test('starredModels is null until first saved, then shared with monotonic rev', async () => {
  const s = await backendSetup();
  assert.equal(await call(s.ctx, phoneFn.starredModels, { token: s.token }), null);
  assert.equal(await call(s.ctx, syncFn.starredModels, { key: OWNER }), null);
  assert.equal(await call(s.ctx, syncFn.starredModels, { key: MINI_KEY }), null);

  const initial = ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol', 'opencode:google/gemini-4-neon'];
  const saved = await call(s.ctx, syncFn.setStarredModels, { key: OWNER, models: initial });
  assert.deepEqual(saved, { models: ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol'], rev: 1 });
  assert.deepEqual(await call(s.ctx, phoneFn.starredModels, { token: s.token }), {
    models: ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol'],
    rev: 1,
  });
  assert.deepEqual(await call(s.ctx, syncFn.starredModels, { key: MINI_KEY }), {
    models: ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol'],
    rev: 1,
  });

  // Identical save does not bump rev.
  assert.deepEqual(
    await call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol'] }),
    { models: ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol'], rev: 1 },
  );

  // Phone updates and clears; rev advances monotonically and explicit clear returns [] (not null).
  assert.deepEqual(await call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: ['claude:opus'] }), {
    models: ['claude:opus'],
    rev: 2,
  });
  assert.deepEqual(await call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: [] }), {
    models: [],
    rev: 3,
  });
  assert.deepEqual(await call(s.ctx, syncFn.starredModels, { key: OWNER }), { models: [], rev: 3 });
  assert.equal(s.rows('starredModels').length, 1);
});

test('onlyIfUnset seeds once atomically and never overwrites an existing or cleared list', async () => {
  const s = await backendSetup();
  const seeded = await call(s.ctx, syncFn.setStarredModels, { key: OWNER, models: ['codex:gpt-6.2-sol'], onlyIfUnset: true });
  assert.deepEqual(seeded, { models: ['codex:gpt-6.2-sol'], rev: 1 });

  // A second device trying to seed sees the existing list unchanged.
  const second = await call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: ['claude:opus'], onlyIfUnset: true });
  assert.deepEqual(second, { models: ['codex:gpt-6.2-sol'], rev: 1 });
  assert.deepEqual(await call(s.ctx, phoneFn.starredModels, { token: s.token }), { models: ['codex:gpt-6.2-sol'], rev: 1 });

  // After an explicit clear, onlyIfUnset still does not resurrect old local stars.
  await call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: [] });
  const afterClear = await call(s.ctx, syncFn.setStarredModels, { key: OWNER, models: ['codex:gpt-6.2-sol'], onlyIfUnset: true });
  assert.deepEqual(afterClear, { models: [], rev: 2 });
  assert.deepEqual(await call(s.ctx, syncFn.starredModels, { key: OWNER }), { models: [], rev: 2 });
});

test('starredModels checks auth, runner key permissions and key shape', async () => {
  const s = await backendSetup();
  assert.equal(await outcome(call(s.ctx, phoneFn.starredModels, { token: 'bad' })), 'auth');
  assert.equal(await outcome(call(s.ctx, phoneFn.setStarredModels, { token: 'bad', models: ['claude:opus'] })), 'auth');
  assert.equal(await outcome(call(s.ctx, syncFn.setStarredModels, { key: MINI_KEY, models: ['claude:opus'] })), 'forbidden');
  assert.equal(await call(s.ctx, syncFn.starredModels, { key: MINI_KEY }), null);
  for (const bad of ['', 'claude', ':opus', 'claude:', 'claude:opus\nnext', `claude:${'x'.repeat(200)}`]) {
    assert.equal(validStarredModelKey(bad), false, bad);
    assert.equal(await outcome(call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: [bad] })), 'invalid', bad);
  }
  const tooMany = Array.from({ length: 101 }, (_, i) => `claude:m${i}`);
  assert.equal(await outcome(call(s.ctx, phoneFn.setStarredModels, { token: s.token, models: tooMany })), 'invalid');
  assert.equal(s.rows('starredModels').length, 0);
});

test('ConvexSync watches sync:starredModels, retries transient seed failure, and ignores stale save replies', async () => {
  const h = makeHarness();
  const home = tmpDir('starred-seed');
  fs.writeFileSync(
    path.join(home, 'gpui-prefs.json'),
    JSON.stringify({ starredModels: ['opencode:google/gemini-4-neon', 'bad-entry', 'codex:gpt-6.2-sol', 'codex:gpt-6.2-sol'] }),
  );
  const posted: { fn: string; args: Record<string, unknown> }[] = [];
  const published: Notification[] = [];
  let pushStarred: ((value: unknown) => void) | undefined;
  let failNextSeed = true;
  let holdSaveReply: ((value: unknown) => void) | undefined;

  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://test.convex.cloud', runnerId: 'mac1', name: 'Mac' },
    key: OWNER,
    version: '0.1.0',
    startedAt: '2026-11-30T00:00:00Z',
    home,
    runner: {
      onNotification: (fn) => h.runner.onNotification(fn),
      list: (inc) => h.runner.list(inc),
      get: (id) => h.runner.get(id),
      events: (id, o) => h.runner.events(id, o),
    },
    clock: h.clock,
    log: nullLogger,
    publish: (n) => published.push(n),
    post: async (_kind, fn, args) => {
      posted.push({ fn, args });
      if (fn === 'sync:heartbeat') return { apiVersion: BACKEND_API_VERSION };
      if (fn === 'sync:setStarredModels') {
        if (args.onlyIfUnset && failNextSeed) {
          failNextSeed = false;
          throw new Error('temporary network blip');
        }
        if (holdSaveReply) {
          return new Promise((resolve) => {
            const cb = holdSaveReply!;
            holdSaveReply = undefined;
            cb(resolve);
          });
        }
        return { models: args.models, rev: 1 };
      }
      return null;
    },
    subscriber: {
      subscribe: (fn, _args, onUpdate) => {
        if (fn === 'sync:starredModels') pushStarred = onUpdate;
        return () => {};
      },
      close: () => {},
    },
  });

  assert.equal(BACKEND_API_VERSION >= STARRED_MODELS_API_VERSION, true);
  assert.deepEqual(sync.starredModelsState(), { models: null, synced: false });

  sync.start();
  await tick();
  assert.ok(pushStarred, 'subscribes to sync:starredModels after heartbeat >= 116');

  // First seed attempt fails transiently; advancing the retry timer retries and succeeds.
  pushStarred(null);
  await tick();
  assert.equal(posted.filter((c) => c.fn === 'sync:setStarredModels').length, 1);
  assert.deepEqual(sync.starredModelsState(), { models: null, synced: true });

  await h.clock.advance(15_000);
  await tick();
  const seedCalls = posted.filter((c) => c.fn === 'sync:setStarredModels');
  assert.equal(seedCalls.length, 2);
  assert.deepEqual(seedCalls[1]!.args.models, ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol']);
  assert.equal(seedCalls[1]!.args.onlyIfUnset, true);
  assert.deepEqual(sync.starredModelsState(), {
    models: ['opencode:google/gemini-4-neon', 'codex:gpt-6.2-sol'],
    rev: 1,
    synced: true,
  });

  // Delayed save reply (rev 2) arrives AFTER phone cleared favourites (rev 3): must NOT resurrect rev 2!
  let resolveSlowSave!: (value: unknown) => void;
  holdSaveReply = (resolve) => {
    resolveSlowSave = resolve as (value: unknown) => void;
  };
  const slowSavePromise = sync.setStarredModels(['claude:opus']);
  await tick();
  pushStarred({ models: [], rev: 3 });
  assert.deepEqual(sync.starredModelsState(), { models: [], rev: 3, synced: true });
  resolveSlowSave({ models: ['claude:opus'], rev: 2 });
  const slowResult = await slowSavePromise;
  assert.deepEqual(slowResult, { models: [], rev: 3, synced: true });
  assert.deepEqual(sync.starredModelsState(), { models: [], rev: 3, synced: true });
  const lastNote = published.filter((n) => n.method === 'starredModels.updated').at(-1);
  assert.deepEqual(lastNote, { method: 'starredModels.updated', params: { models: [], rev: 3, synced: true } });

  await sync.stop();
});

test('ConvexSync setStarredModels returns synced: false on an older backend or runner key', async () => {
  const h = makeHarness();
  const posted: string[] = [];
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://test.convex.cloud', runnerId: 'mini1', name: 'Mini' },
    key: MINI_KEY,
    version: '0.1.0',
    startedAt: '2026-11-30T00:00:00Z',
    runner: {
      onNotification: (fn) => h.runner.onNotification(fn),
      list: (inc) => h.runner.list(inc),
      get: (id) => h.runner.get(id),
      events: (id, o) => h.runner.events(id, o),
    },
    clock: h.clock,
    log: nullLogger,
    post: async (_kind, fn) => {
      posted.push(fn);
      if (fn === 'sync:heartbeat') return { apiVersion: BACKEND_API_VERSION };
      return null;
    },
    subscriber: { subscribe: () => () => {}, close: () => {} },
  });
  sync.start();
  await tick();
  const res = await sync.setStarredModels(['claude:opus']);
  assert.deepEqual(res, { models: ['claude:opus'], synced: false });
  assert.equal(posted.includes('sync:setStarredModels'), false);
  await sync.stop();
});
