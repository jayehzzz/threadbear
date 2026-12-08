// Cross-device user preferences (API 118): recentSlash, lastPicker, accent,
// dictationWords — synced via Convex with per-field monotonic `revs` and
// per-field atomic `onlyIfUnset` seeding so concurrent edits on different
// fields never clobber each other.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { call, load, memoryBackend, outcome } from '../helpers/convex-memory.ts';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { nullLogger } from '../../src/log.ts';
import { BACKEND_API_VERSION, ConvexSync, POOL_FOLDER_KEPT_API_VERSION, USER_PREFS_API_VERSION, validateUserPrefsPatch } from '../../src/sync.ts';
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

test('userPrefs merges independent fields with per-field monotonic revs', async () => {
  const s = await backendSetup();
  assert.equal(await call(s.ctx, phoneFn.userPrefs, { token: s.token }), null);
  assert.equal(await call(s.ctx, syncFn.userPrefs, { key: OWNER }), null);

  // Mac sets accent and lastPicker; phone sets dictationWords without touching Mac's fields.
  const first = await call(s.ctx, syncFn.setUserPrefs, {
    key: OWNER,
    patch: {
      accent: 'honey',
      lastPicker: { poolId: 'convex', poolProviders: { convex: 'opencode' }, models: { opencode: 'google/gemini-4-neon' } },
    },
  });
  assert.deepEqual(first, {
    accent: 'honey',
    lastPicker: { poolId: 'convex', poolProviders: { convex: 'opencode' }, models: { opencode: 'google/gemini-4-neon' } },
    revs: { accent: 1, lastPicker: 1 },
  });

  const second = await call(s.ctx, phoneFn.setUserPrefs, {
    token: s.token,
    patch: { dictationWords: ['Threadbear', 'Convex', 'convex', ' Tailscale '] },
  });
  assert.deepEqual(second, {
    accent: 'honey',
    lastPicker: { poolId: 'convex', poolProviders: { convex: 'opencode' }, models: { opencode: 'google/gemini-4-neon' } },
    dictationWords: ['Threadbear', 'Convex', 'Tailscale'],
    revs: { accent: 1, lastPicker: 1, dictationWords: 1 },
  });

  // Identical write does not bump rev; real change bumps only that field's rev.
  const same = await call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { accent: 'honey' } });
  assert.deepEqual((same as { revs: Record<string, number> }).revs, { accent: 1, lastPicker: 1, dictationWords: 1 });

  const changed = await call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { accent: 'berry', recentSlash: ['review', 'commit', 'review'] } });
  assert.deepEqual(changed, {
    accent: 'berry',
    lastPicker: { poolId: 'convex', poolProviders: { convex: 'opencode' }, models: { opencode: 'google/gemini-4-neon' } },
    dictationWords: ['Threadbear', 'Convex', 'Tailscale'],
    recentSlash: ['review', 'commit'],
    revs: { accent: 2, lastPicker: 1, dictationWords: 1, recentSlash: 1 },
  });
  assert.equal(s.rows('userPrefs').length, 1);
});

test('onlyIfUnset seeds per-field atomically without clobbering existing or cleared fields', async () => {
  const s = await backendSetup();
  await call(s.ctx, syncFn.setUserPrefs, { key: OWNER, patch: { accent: 'fur', recentSlash: [] }, onlyIfUnset: true });

  // Phone tries to seed accent, recentSlash AND dictationWords: only dictationWords is unset!
  const seeded = await call(s.ctx, phoneFn.setUserPrefs, {
    token: s.token,
    patch: { accent: 'sky', recentSlash: ['ship'], dictationWords: ['Threadbear'] },
    onlyIfUnset: true,
  });
  assert.deepEqual(seeded, {
    accent: 'fur',
    recentSlash: [],
    dictationWords: ['Threadbear'],
    revs: { accent: 1, recentSlash: 1, dictationWords: 1 },
  });
});

test('userPrefs checks auth, runner access and field validation', async () => {
  const s = await backendSetup();
  assert.equal(await outcome(call(s.ctx, phoneFn.userPrefs, { token: 'bad' })), 'auth');
  assert.equal(await outcome(call(s.ctx, phoneFn.setUserPrefs, { token: 'bad', patch: { accent: 'fur' } })), 'auth');
  assert.equal(await outcome(call(s.ctx, syncFn.setUserPrefs, { key: MINI_KEY, patch: { accent: 'fur' } })), 'forbidden');
  assert.equal(await call(s.ctx, syncFn.userPrefs, { key: MINI_KEY }), null);

  assert.equal(await outcome(call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { accent: 'neon-pink' } })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { recentSlash: ['bad\nline'] } })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { dictationWords: ['   '] } })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { lastPicker: { poolId: '' } } })), 'invalid');
  assert.throws(() => validateUserPrefsPatch({ accent: 'neon-pink' }));
  assert.equal(s.rows('userPrefs').length, 0);
});

test('ConvexSync watches sync:userPrefs, seeds unset local Mac prefs with retry, and ignores lower-rev replies', async () => {
  const h = makeHarness();
  const home = tmpDir('user-prefs-seed');
  fs.writeFileSync(
    path.join(home, 'gpui-prefs.json'),
    JSON.stringify({
      recentSlash: ['commit', 'deslop'],
      lastPool: 'convex',
      lastPoolProviders: { convex: 'opencode' },
      lastModels: { opencode: 'google/gemini-4-neon' },
      lastEfforts: { claude: 'high' },
    }),
  );
  fs.writeFileSync(path.join(home, 'desktop-settings.json'), JSON.stringify({ accent: 'moss' }));

  const posted: { fn: string; args: Record<string, unknown> }[] = [];
  const published: Notification[] = [];
  let pushPrefs: ((value: unknown) => void) | undefined;
  let failSeedOnce = true;
  let holdSave: ((resolve: (v: unknown) => void) => void) | undefined;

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
      if (fn === 'sync:setUserPrefs') {
        if (args.onlyIfUnset && failSeedOnce) {
          failSeedOnce = false;
          throw new Error('temporary network blip');
        }
        if (holdSave) {
          return new Promise((resolve) => {
            const cb = holdSave!;
            holdSave = undefined;
            cb(resolve);
          });
        }
        const patch = args.patch as Record<string, unknown>;
        return {
          ...patch,
          revs: Object.fromEntries(Object.keys(patch).map((k) => [k, 1])),
        };
      }
      return null;
    },
    subscriber: {
      subscribe: (fn, _args, onUpdate) => {
        if (fn === 'sync:userPrefs') pushPrefs = onUpdate;
        return () => {};
      },
      close: () => {},
    },
  });

  assert.equal(BACKEND_API_VERSION >= USER_PREFS_API_VERSION, true);
  sync.start();
  await tick();
  assert.ok(pushPrefs, 'subscribes to sync:userPrefs after heartbeat >= 118');

  // First seed fails transiently -> retries after 15s and succeeds.
  pushPrefs(null);
  await tick();
  assert.equal(posted.filter((c) => c.fn === 'sync:setUserPrefs').length, 1);

  await h.clock.advance(15_000);
  await tick();
  const seedCalls = posted.filter((c) => c.fn === 'sync:setUserPrefs');
  assert.equal(seedCalls.length, 2);
  assert.deepEqual(seedCalls[1]!.args.patch, {
    recentSlash: ['commit', 'deslop'],
    lastPicker: {
      poolId: 'convex',
      poolProviders: { convex: 'opencode' },
      models: { opencode: 'google/gemini-4-neon' },
      efforts: { claude: 'high' },
    },
    accent: 'moss',
  });
  assert.equal(seedCalls[1]!.args.onlyIfUnset, true);

  // Delayed save reply (accent rev 2) arrives AFTER phone updated accent to berry (rev 3): must NOT overwrite!
  let resolveSlow!: (v: unknown) => void;
  holdSave = (r) => {
    resolveSlow = r;
  };
  const slowPromise = sync.setUserPrefs({ accent: 'honey' });
  await tick();
  pushPrefs({ accent: 'berry', revs: { accent: 3 } });
  assert.equal(sync.userPrefsState().prefs?.accent, 'berry');
  resolveSlow({ accent: 'honey', revs: { accent: 2 } });
  const slowRes = await slowPromise;
  assert.equal(slowRes.prefs.accent, 'berry');
  assert.equal(sync.userPrefsState().prefs?.accent, 'berry');
  const lastNote = published.filter((n) => n.method === 'userPrefs.updated').at(-1);
  assert.equal((lastNote as { params: { prefs: { accent?: string } } }).params.prefs.accent, 'berry');

  await sync.stop();
});

test('heartbeat marks folder-kept usagePools only from POOL_FOLDER_KEPT_API_VERSION (API 130) and seed skips folder-kept lastPool', async () => {
  for (const [apiVersion, expectFlag] of [
    [POOL_FOLDER_KEPT_API_VERSION - 1, false],
    [POOL_FOLDER_KEPT_API_VERSION, true],
  ] as const) {
    const h = makeHarness();
    const home = tmpDir('folder-kept-pool');
    fs.writeFileSync(path.join(home, 'gpui-prefs.json'), JSON.stringify({ lastPool: 'convex', lastPoolProviders: { convex: 'opencode' } }));
    const heartbeats: unknown[] = [];
    const seeds: unknown[] = [];
    let pushPrefs: ((value: unknown) => void) | undefined;
    const sync = new ConvexSync({
      config: { enabled: true, url: 'https://example.convex.cloud', runnerId: 'mac-main', name: 'Mac' },
      key: OWNER,
      version: '1.0.0',
      startedAt: '2026-12-07T00:00:00Z',
      home,
      runner: {
        onNotification: (fn) => h.runner.onNotification(fn),
        list: (inc) => h.runner.list(inc),
        get: (id) => h.runner.get(id),
        events: (id, o) => h.runner.events(id, o),
        listPools: () => ({
          pools: [
            { id: 'main', title: 'Main', accountIds: ['claude-1'] },
            { id: 'convex', title: 'Convex', accountIds: ['claude-2'], folders: ['~/dev/convex'] },
          ],
        }),
      },
      clock: h.clock,
      log: nullLogger,
      post: async (_kind, fn, args) => {
        if (fn === 'sync:heartbeat') {
          heartbeats.push(args.runner);
          return { apiVersion };
        }
        if (fn === 'sync:setUserPrefs') {
          seeds.push(args.patch);
          return { ...(args.patch as Record<string, unknown>), revs: { lastPicker: 1 } };
        }
        return null;
      },
      subscriber: {
        subscribe: (fn, _args, onUpdate) => {
          if (fn === 'sync:userPrefs') pushPrefs = onUpdate;
          return () => {};
        },
        close: () => {},
      },
    });
    sync.start();
    await tick();
    await h.clock.advance(60_000);
    await tick();
    const last = heartbeats.at(-1) as { usagePools?: { id: string; folderKept?: boolean }[] };
    assert.deepEqual(last.usagePools, [
      { id: 'main', title: 'Main', accountIds: ['claude-1'] },
      { id: 'convex', title: 'Convex', accountIds: ['claude-2'], ...(expectFlag ? { folderKept: true } : {}) },
    ]);
    if (expectFlag) {
      pushPrefs?.(null);
      await tick();
      assert.deepEqual(seeds[0], { lastPicker: { poolProviders: { convex: 'opencode' } } });
    }
    await sync.stop();
  }
});
