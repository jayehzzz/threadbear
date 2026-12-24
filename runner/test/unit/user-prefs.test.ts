// Cross-device user preferences (API 118): recentSlash, lastPicker, accent,
// dictationWords, and from API 158 taskViews — synced via Convex with per-field monotonic `revs` and
// per-field atomic `onlyIfUnset` seeding so concurrent edits on different
// fields never clobber each other. And (API 159) the website asking a
// runner to read a saved view's sentence, a `parseView` command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { call, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { nullLogger } from '../../src/log.ts';
import type { TaskBadgeCount } from '../../src/task-badge.ts';
import { BACKEND_API_VERSION, ConvexSync, PARSE_VIEW_API_VERSION, PARSE_VIEW_STALE_MS, PR_STATES_API_VERSION, PR_STATES_STALE_MS, ASK_TASK_API_VERSION, ASK_TASK_STALE_MS, POOL_FOLDER_KEPT_API_VERSION, TASK_BADGES_API_VERSION, TASK_VIEWS_API_VERSION, USER_PREFS_API_VERSION, validateUserPrefsPatch } from '../../src/sync.ts';
import { RpcError, ErrorCode } from '../../src/protocol.ts';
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

// Saved task views (API 158): the whole list as one field, kept as it came
// past its shape and size (docs/protocol/task-workspace.md, "Saved views (desktop)").
const VIEWS = [
  {
    id: 'v_bugsorurgent',
    name: 'Bugs or urgent',
    filter: {
      all: [
        { any: [{ field: 'kind', op: 'is', values: ['bug'] }, { field: 'priority', op: 'is', values: ['urgent'] }] },
        { field: 'mood', op: 'feels', values: ['heavy'] },
      ],
    },
    layout: 'board',
    madeOn: { device: 'phone' },
  },
  { id: 'v_pressing', name: 'Pressing', builtin: 'pressing', filter: { all: [] } },
];

test('taskViews round-trips views whole, unknown keys, clauses and "or" groups included', async () => {
  const s = await backendSetup();
  const saved = await call(s.ctx, syncFn.setUserPrefs, { key: OWNER, patch: { taskViews: VIEWS } });
  assert.deepEqual(saved, { taskViews: VIEWS, revs: { taskViews: 1 } });
  assert.deepEqual(await call(s.ctx, phoneFn.userPrefs, { token: s.token }), { taskViews: VIEWS, revs: { taskViews: 1 } });
  // The same list again keeps its rev; a changed one (whole) bumps it.
  const same = await call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { taskViews: structuredClone(VIEWS) } });
  assert.deepEqual(same.revs, { taskViews: 1 });
  const fewer = await call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { taskViews: VIEWS.slice(1) } });
  assert.deepEqual(fewer, { taskViews: VIEWS.slice(1), revs: { taskViews: 2 } });
  // A seed never replaces a list already there, an empty one included.
  await call(s.ctx, syncFn.setUserPrefs, { key: OWNER, patch: { taskViews: [] } });
  const seeded = await call(s.ctx, syncFn.setUserPrefs, { key: OWNER, patch: { taskViews: VIEWS, accent: 'moss' }, onlyIfUnset: true });
  assert.deepEqual(seeded, { taskViews: [], accent: 'moss', revs: { taskViews: 3, accent: 1 } });
  assert.deepEqual(validateUserPrefsPatch({ taskViews: VIEWS }), { taskViews: VIEWS });
});

test('taskViews over a limit is refused whole, by the backend and the runner', async () => {
  const s = await backendSetup();
  const view = (i: number, extra: Record<string, unknown> = {}) => ({ id: `v_view${String(i).padStart(4, '0')}`, name: `View ${i}`, filter: { all: [] }, ...extra });
  const bad: [string, unknown][] = [
    ['51 views', Array.from({ length: 51 }, (_, i) => view(i))],
    ['an id without v_', [{ ...view(1), id: 'view0001' }]],
    ['a short id', [{ ...view(1), id: 'v_abc' }]],
    ['an id with capitals', [{ ...view(1), id: 'v_ABCDEF' }]],
    ['two views with one id', [view(1), view(1)]],
    ['an empty name', [{ ...view(1), name: '' }]],
    ['a 41-character name', [{ ...view(1), name: 'x'.repeat(41) }]],
    ['no name', [{ id: 'v_view0001', filter: { all: [] } }]],
    ['a view that is not an object', ['v_view0001']],
    ['a view over 16 KB', [view(1, { prompt: 'x'.repeat(17 * 1024) })]],
    ['a list over 256 KB', Array.from({ length: 50 }, (_, i) => view(i, { prompt: 'x'.repeat(6 * 1024) }))],
  ];
  for (const [what, taskViews] of bad) {
    assert.equal(await outcome(call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { taskViews } })), 'invalid', what);
    assert.throws(() => validateUserPrefsPatch({ taskViews }), Error, what);
  }
  assert.throws(() => validateUserPrefsPatch({ taskViews: { views: [] } }), /taskViews must be a list/);
  assert.equal(s.rows('userPrefs').length, 0);
  // At the limits it's kept: 50 views, a 40-character name, 20 characters after v_.
  const full = Array.from({ length: 50 }, (_, i) => view(i, i === 0 ? { id: `v_${'a'.repeat(20)}`, name: 'x'.repeat(40) } : {}));
  assert.equal((await call(s.ctx, phoneFn.setUserPrefs, { token: s.token, patch: { taskViews: full } })).taskViews.length, 50);
});

function viewsSync(apiVersion: number, home: string, tasks?: { workspace: () => boolean; badges: (views: readonly unknown[] | undefined) => TaskBadgeCount[] | undefined }) {
  const h = makeHarness();
  const posted: { fn: string; args: Record<string, unknown> }[] = [];
  const published: Notification[] = [];
  let pushPrefs: ((value: unknown) => void) | undefined;
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://test.convex.cloud', runnerId: 'mac1', name: 'Mac' },
    key: OWNER,
    version: '0.1.0',
    startedAt: '2026-12-20T00:00:00Z',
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
    ...(tasks ? { taskWorkspace: tasks.workspace, taskBadges: tasks.badges } : {}),
    post: async (_kind, fn, args) => {
      posted.push({ fn, args });
      if (fn === 'sync:heartbeat') return { apiVersion };
      if (fn === 'sync:setUserPrefs') {
        const patch = args.patch as Record<string, unknown>;
        return { ...patch, revs: Object.fromEntries(Object.keys(patch).map((k) => [k, 1])) };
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
  return { h, sync, posted, published, push: (v: unknown) => pushPrefs?.(v) };
}

// docs/protocol/task-workspace.md, "The Tasks badge": the saved views' badges on the heartbeat (API 164).
test('the heartbeat carries the badges of the synced views, from a backend of 164 with Tasks on, and a new list brings it forward', async () => {
  const home = tmpDir('task-badges');
  const heard: (readonly unknown[] | undefined)[] = [];
  let workspace = true;
  const badges = (views: readonly unknown[] | undefined) => {
    heard.push(views);
    return views ? views.flatMap((v) => ((v as { badge?: string }).badge === 'blue' ? [{ color: 'blue' as const, count: 4, view: (v as { name: string }).name }] : [])) : undefined;
  };
  const beats = (r: ReturnType<typeof viewsSync>) => r.posted.filter((c) => c.fn === 'sync:heartbeat').map((c) => (c.args.runner as { taskBadges?: unknown }).taskBadges);
  const r = viewsSync(TASK_BADGES_API_VERSION, home, { workspace: () => workspace, badges });
  r.sync.start();
  await tick();
  // Before the views are heard: asked with none, and left off.
  assert.equal(beats(r).at(-1), undefined);
  assert.equal(heard.at(-1), undefined);
  const views = [{ id: 'v_needs1', name: 'Needs you', badge: 'blue', filter: { all: [] } }];
  r.push({ taskViews: views, revs: { taskViews: 1 } });
  await tick();
  // A new list brings the heartbeat forward, two seconds on, not a minute.
  const before = beats(r).length;
  await r.h.clock.advance(2_000);
  await tick();
  assert.equal(beats(r).length, before + 1);
  assert.deepEqual(beats(r).at(-1), [{ color: 'blue', count: 4, view: 'Needs you' }]);
  assert.deepEqual(heard.at(-1), views);
  // Views with no badge: [] goes, so the apps show no pill.
  r.push({ taskViews: [{ ...views[0], badge: undefined }], revs: { taskViews: 2 } });
  await tick();
  await r.h.clock.advance(2_000);
  await tick();
  assert.deepEqual(beats(r).at(-1), []);
  // Tasks off: none.
  workspace = false;
  await r.h.clock.advance(60_000);
  await tick();
  assert.equal(beats(r).at(-1), undefined);
  await r.sync.stop();
  // An older backend refuses the field: never sent, never counted.
  heard.length = 0;
  workspace = true;
  const older = viewsSync(TASK_BADGES_API_VERSION - 1, home, { workspace: () => true, badges });
  older.sync.start();
  await tick();
  older.push({ taskViews: views, revs: { taskViews: 1 } });
  await older.h.clock.advance(60_000);
  await tick();
  assert.ok(beats(older).length > 1);
  assert.ok(beats(older).every((b) => b === undefined));
  assert.equal(heard.length, 0);
  await older.sync.stop();
});

test('ConvexSync leaves a views list from before the starters to the Mac app', async () => {
  const home = tmpDir('task-views-no-starters');
  fs.writeFileSync(path.join(home, 'desktop-settings.json'), JSON.stringify({ accent: 'moss', taskViews: VIEWS }));
  const fresh = viewsSync(TASK_VIEWS_API_VERSION, home);
  fresh.sync.start();
  await tick();
  fresh.push(null);
  await tick();
  const seed = fresh.posted.find((c) => c.fn === 'sync:setUserPrefs');
  assert.deepEqual(seed?.args.patch, { accent: 'moss' });
  await fresh.sync.stop();
});

test('ConvexSync seeds the Mac\'s saved views once, says it carries them, and never sends them to an older backend', async () => {
  const home = tmpDir('task-views-seed');
  fs.writeFileSync(path.join(home, 'desktop-settings.json'), JSON.stringify({ accent: 'moss', taskViews: VIEWS, taskViewStarters: true }));

  const fresh = viewsSync(TASK_VIEWS_API_VERSION, home);
  // Before the backend has answered: nothing carried yet, and wait.
  assert.deepEqual(fresh.sync.userPrefsState(), { prefs: null, synced: false, fields: [], pending: true });
  fresh.sync.start();
  await tick();
  fresh.push(null);
  await tick();
  const seed = fresh.posted.find((c) => c.fn === 'sync:setUserPrefs');
  assert.deepEqual(seed?.args.patch, { accent: 'moss', taskViews: VIEWS });
  assert.equal(seed?.args.onlyIfUnset, true);
  const state = fresh.sync.userPrefsState();
  assert.equal(state.pending, false);
  assert.ok(state.fields.includes('taskViews'));
  assert.deepEqual(state.prefs?.taskViews, VIEWS);
  // Another device's list, at a newer rev, replaces it and goes to the apps.
  fresh.push({ taskViews: VIEWS.slice(1), revs: { taskViews: 2, accent: 1 } });
  const note = fresh.published.filter((n) => n.method === 'userPrefs.updated').at(-1) as { params: { prefs: { taskViews?: unknown }; fields: string[] } };
  assert.deepEqual(note.params.prefs.taskViews, VIEWS.slice(1));
  assert.ok(note.params.fields.includes('taskViews'));
  // A synced list is never seeded over.
  const seeds = fresh.posted.filter((c) => c.fn === 'sync:setUserPrefs').length;
  fresh.push({ taskViews: [], revs: { taskViews: 3 } });
  await tick();
  assert.equal(fresh.posted.filter((c) => c.fn === 'sync:setUserPrefs').length, seeds);
  await fresh.sync.stop();

  const older = viewsSync(TASK_VIEWS_API_VERSION - 1, home);
  older.sync.start();
  await tick();
  older.push(null);
  await tick();
  const olderSeed = older.posted.find((c) => c.fn === 'sync:setUserPrefs');
  assert.deepEqual(olderSeed?.args.patch, { accent: 'moss' });
  assert.equal(older.sync.userPrefsState().fields.includes('taskViews'), false);
  // An app's save with them in sends the rest, and only the rest.
  const r = await older.sync.setUserPrefs({ taskViews: VIEWS, accent: 'fur' });
  assert.deepEqual(older.posted.at(-1)?.args.patch, { accent: 'fur' });
  assert.equal(r.synced, true);
  const before = older.posted.length;
  assert.equal((await older.sync.setUserPrefs({ taskViews: VIEWS })).synced, false);
  assert.equal(older.posted.length, before);
  await older.sync.stop();

  // A backend from before userPrefs: the apps hear to stop waiting.
  const ancient = viewsSync(USER_PREFS_API_VERSION - 1, home);
  ancient.sync.start();
  await tick();
  const last = ancient.published.filter((n) => n.method === 'userPrefs.updated').at(-1) as { params: unknown } | undefined;
  assert.deepEqual(last?.params, { prefs: null, synced: false, fields: [], pending: false });
  await ancient.sync.stop();
});

// The website's saved views in words (API 159; docs/protocol/task-workspace.md,
// "Saved views on the website"): phone:parseView queues a `parseView` command for the
// runner whose heartbeat says it reads them, and phone:command hands back
// the runner's tasks.parseView reply as `result`.
test('phone:parseView checks what it queues, only for a runner that reads views, and the reply comes back as result', async () => {
  const s = await backendSetup();
  const runner = { runnerId: MINI, name: 'mac-mini', version: 'v', draining: false, threadCount: 1, startedAt: new Date().toISOString() };
  const listed = async () => ((await call(s.ctx, phoneFn.runners, { token: s.token })) as { runnerId: string; parseView?: boolean }[]).find((r) => r.runnerId === MINI);
  const view = { name: 'Due soon', filter: { all: [{ field: 'due', op: 'is', values: ['today'] }] } };

  // A runner from before says nothing, and is refused rather than left to never answer.
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, taskWorkspace: true } });
  assert.equal((await listed())?.parseView, undefined);
  assert.equal(await outcome(call(s.ctx, phoneFn.parseView, { token: s.token, runnerId: MINI, text: 'urgent' })), 'badArgs');
  // Without Tasks on the flag is dropped.
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, parseView: true } });
  assert.equal((await listed())?.parseView, undefined);
  assert.equal(await outcome(call(s.ctx, phoneFn.parseView, { token: s.token, runnerId: MINI, text: 'urgent' })), 'badArgs');
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, taskWorkspace: true, parseView: true } });
  assert.equal((await listed())?.parseView, true);

  for (const [what, args] of [
    ['empty text', { text: '' }],
    ['blank text', { text: '   ' }],
    ['text over 500 characters', { text: 'x'.repeat(501) }],
    ['a current that is a list', { text: 'also urgent', current: [view] }],
    ['a current that is text', { text: 'also urgent', current: 'Due soon' }],
    ['a current over 16 KB', { text: 'also urgent', current: { ...view, prompt: 'x'.repeat(16 * 1024) } }],
  ] as const) assert.equal(await outcome(call(s.ctx, phoneFn.parseView, { token: s.token, runnerId: MINI, ...args })), 'badArgs', what);
  assert.equal(await outcome(call(s.ctx, phoneFn.parseView, { token: s.token, runnerId: 'nobody', text: 'urgent' })), 'notFound');
  await assert.rejects(call(s.ctx, phoneFn.parseView, { token: 'nope', runnerId: MINI, text: 'urgent' }));
  assert.equal(s.rows('commands').length, 0, 'nothing refused was queued');

  // Queued for no thread, taken by its runner, answered with the reply as it is.
  const commandId = await call(s.ctx, phoneFn.parseView, { token: s.token, runnerId: MINI, text: 'also anything urgent', current: view });
  const pending = (await call(s.ctx, syncFn.pendingCommands, { key: MINI_KEY, runnerId: MINI })) as { kind: string; threadId?: string; args: unknown }[];
  assert.deepEqual(pending.map((c) => [c.kind, c.threadId, c.args]), [['parseView', undefined, { text: 'also anything urgent', current: view }]]);
  assert.equal((await call(s.ctx, phoneFn.command, { token: s.token, commandId })).state, 'pending');
  await call(s.ctx, syncFn.takeCommand, { key: MINI_KEY, commandId, attempt: 'attempt-0001' });
  const reply = { view: { ...view, filter: { all: [{ any: [view.filter.all[0], { field: 'priority', op: 'is', values: ['urgent'] }] }] } }, unused: [], changed: true };
  await call(s.ctx, syncFn.finishCommand, { key: MINI_KEY, commandId, ok: true, result: JSON.stringify(reply) });
  assert.deepEqual(await call(s.ctx, phoneFn.command, { token: s.token, commandId }), { state: 'done', result: reply });
  // Its words have done their job.
  assert.deepEqual(s.rows('commands').find((c) => c._id === commandId)?.args, {});

  // One the runner refuses ends failed with its note and no result.
  const bad = await call(s.ctx, phoneFn.parseView, { token: s.token, runnerId: MINI, text: 'also urgent', current: { name: 'A', filter: { all: [{ field: 'due', op: 'is', values: ['someday'] }] } } });
  await call(s.ctx, syncFn.takeCommand, { key: MINI_KEY, commandId: bad, attempt: 'attempt-0002' });
  await call(s.ctx, syncFn.finishCommand, { key: MINI_KEY, commandId: bad, ok: false, note: 'current.filter.all[0] is not a clause or group a view can hold.' });
  assert.deepEqual(await call(s.ctx, phoneFn.command, { token: s.token, commandId: bad }), { state: 'failed', note: 'current.filter.all[0] is not a clause or group a view can hold.' });
});

function parseViewSync(apiVersion: number, opts: { workspace?: boolean; parseView?: (p: Record<string, unknown>) => Promise<unknown>; prStates?: (urls: string[]) => Promise<unknown>; askTask?: (p: Record<string, unknown>) => Promise<unknown>; applyTaskChanges?: (p: Record<string, unknown>) => unknown } = {}) {
  const h = makeHarness();
  const posted: { fn: string; args: Record<string, unknown> }[] = [];
  let pushCommands: ((value: unknown) => void) | undefined;
  const taken = new Set<string>();
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://test.convex.cloud', runnerId: 'mac1', name: 'Mac' },
    key: OWNER,
    version: '0.1.0',
    startedAt: '2026-12-21T00:00:00Z',
    runner: {
      onNotification: (fn) => h.runner.onNotification(fn),
      list: (inc) => h.runner.list(inc),
      get: (id) => h.runner.get(id),
      events: (id, o) => h.runner.events(id, o),
    },
    commands: { schedule: () => undefined, ...(opts.parseView ? { parseView: opts.parseView } : {}), ...(opts.prStates ? { prStates: opts.prStates } : {}), ...(opts.askTask ? { askTask: opts.askTask, applyTaskChanges: opts.applyTaskChanges } : {}) } as never,
    taskWorkspace: () => opts.workspace !== false,
    clock: h.clock,
    log: nullLogger,
    post: async (_kind, fn, args) => {
      posted.push({ fn, args });
      if (fn === 'sync:heartbeat') return { apiVersion };
      if (fn === 'sync:takeCommand') return !taken.has(String(args.commandId)) && Boolean(taken.add(String(args.commandId)));
      return null;
    },
    subscriber: {
      subscribe: (fn, _args, onUpdate) => {
        if (fn === 'sync:pendingCommands') pushCommands = onUpdate;
        return () => {};
      },
      close: () => {},
    },
  });
  const finished = (id: string) => posted.find((c) => c.fn === 'sync:finishCommand' && c.args.commandId === id)?.args;
  return { h, sync, posted, push: (v: unknown) => pushCommands?.(v), finished };
}

test("the runner says it reads views only to a backend that takes it, with Tasks on, and not on a box's", async () => {
  const flag = async (apiVersion: number, opts: Parameters<typeof parseViewSync>[1]) => {
    const r = parseViewSync(apiVersion, opts);
    r.sync.start();
    await tick();
    await r.h.clock.advance(60_000);
    await tick();
    const beat = r.posted.filter((c) => c.fn === 'sync:heartbeat').at(-1)?.args.runner as { parseView?: boolean; taskWorkspace?: boolean };
    await r.sync.stop();
    return beat;
  };
  const read = async () => ({ unused: [] });
  assert.deepEqual(await flag(PARSE_VIEW_API_VERSION, { parseView: read }).then((b) => [b.taskWorkspace, b.parseView]), [true, true]);
  assert.equal((await flag(PARSE_VIEW_API_VERSION - 1, { parseView: read })).parseView, undefined, 'an older backend refuses the field');
  assert.equal((await flag(PARSE_VIEW_API_VERSION, { parseView: read, workspace: false })).parseView, undefined);
  assert.equal((await flag(PARSE_VIEW_API_VERSION, {})).parseView, undefined, 'no way to read them (a box)');
});

test("a parseView command is tasks.parseView's answer as it is; a bad one, a stale one or Tasks off fails with a plain note", async () => {
  const seen: Record<string, unknown>[] = [];
  // As main.ts wires it: answerParseView's checks, here refusing what it would.
  const parse = async (p: Record<string, unknown>) => {
    seen.push(p);
    if (p.current && (p.current as { name?: unknown }).name === undefined) throw new RpcError(ErrorCode.badParams, 'current.name must be 1 to 40 characters.');
    return { view: { name: 'Urgent', filter: { all: [{ field: 'priority', op: 'is', values: ['urgent'] }] } }, unused: ['someday'], ...(p.current ? { changed: true } : {}) };
  };
  const r = parseViewSync(BACKEND_API_VERSION, { parseView: parse });
  r.sync.start();
  await tick();
  const now = r.h.clock.now();
  const current = { name: 'Due soon', filter: { all: [] } };
  r.push([
    { commandId: 'pv1', kind: 'parseView', args: { text: 'also urgent', current }, createdAt: now },
    { commandId: 'pv2', kind: 'parseView', args: { text: 'also urgent', current: { filter: { all: [] } } }, createdAt: now },
    { commandId: 'pv3', kind: 'parseView', args: { text: 'urgent' }, createdAt: now - PARSE_VIEW_STALE_MS - 1 },
  ]);
  await tick(20);
  assert.equal(r.finished('pv1')?.ok, true);
  assert.deepEqual(JSON.parse(r.finished('pv1')?.result as string), { view: { name: 'Urgent', filter: { all: [{ field: 'priority', op: 'is', values: ['urgent'] }] } }, unused: ['someday'], changed: true });
  assert.deepEqual(r.finished('pv2'), { key: OWNER, commandId: 'pv2', ok: false, note: 'current.name must be 1 to 40 characters.' });
  assert.equal(r.finished('pv3')?.ok, false);
  assert.match(String(r.finished('pv3')?.note), /a while ago/);
  assert.deepEqual(seen, [{ text: 'also urgent', current }, { text: 'also urgent', current: { filter: { all: [] } } }], 'the stale one never reached the model');
  // One waiting on the model holds up no new thread or schedule from the phone.
  let answer: () => void = () => {};
  const slow = parseViewSync(BACKEND_API_VERSION, { parseView: () => new Promise((done) => (answer = () => done({ unused: [] }))) });
  slow.sync.start();
  await tick();
  slow.push([
    { commandId: 'pv5', kind: 'parseView', args: { text: 'urgent' }, createdAt: slow.h.clock.now() },
    { commandId: 'sc1', kind: 'schedule', args: { scheduleId: 's1', action: 'pause' }, createdAt: slow.h.clock.now() + 1 },
  ]);
  await tick(20);
  assert.equal(slow.finished('sc1')?.ok, true);
  assert.equal(slow.finished('pv5'), undefined);
  answer();
  await tick(20);
  assert.equal(slow.finished('pv5')?.ok, true);
  await slow.sync.stop();
  await r.sync.stop();
  const off = parseViewSync(BACKEND_API_VERSION, { parseView: parse, workspace: false });
  off.sync.start();
  await tick();
  off.push([{ commandId: 'pv4', kind: 'parseView', args: { text: 'urgent' }, createdAt: off.h.clock.now() }]);
  await tick(20);
  assert.equal(off.finished('pv4')?.ok, false);
  assert.match(String(off.finished('pv4')?.note), /Tasks isn't on/);
  await off.sync.stop();
});

// A task's Ask librarian box on the phones and the website (API 177;
// docs/protocol/task-workspace.md, "Asking from the phone and the website").
test('phone:askTask and applyTaskChanges check what they queue, only for a runner that answers them, and can be taken back', async () => {
  const s = await backendSetup();
  const runner = { runnerId: MINI, name: 'mac-mini', version: 'v', draining: false, threadCount: 1, startedAt: new Date().toISOString() };
  const listed = async () => ((await call(s.ctx, phoneFn.runners, { token: s.token })) as { runnerId: string; askTask?: boolean }[]).find((r) => r.runnerId === MINI)?.askTask;
  const taskId = 't_0f83a8ea8e';
  const ask = (args: Record<string, unknown> = {}) => call(s.ctx, phoneFn.askTask, { token: s.token, runnerId: MINI, taskId, text: 'isn\'t this a duplicate?', ...args });
  const change = { taskId, set: { priority: 'low' }, was: { priority: null } };
  const apply = (args: Record<string, unknown> = {}) => call(s.ctx, phoneFn.applyTaskChanges, { token: s.token, runnerId: MINI, changes: [change], ...args });

  // A runner from before, and one with Tasks off, is refused rather than left to never answer.
  for (const says of [{ taskWorkspace: true }, { askTask: true }]) {
    await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, ...says } });
    assert.equal(await listed(), undefined);
    assert.equal(await outcome(ask()), 'badArgs');
    assert.equal(await outcome(apply()), 'badArgs');
  }
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, taskWorkspace: true, askTask: true } });
  assert.equal(await listed(), true);

  for (const [what, args] of [
    ['blank text', { text: '  ' }],
    ['text over 1,000 characters', { text: 'x'.repeat(1001) }],
    ['a bad task id', { taskId: 'nope' }],
    ['too many turns', { turns: Array.from({ length: 7 }, () => ({ asked: 'a', said: 'b' })) }],
    ['a turn too long', { turns: [{ asked: 'a', said: 'x'.repeat(2001) }] }],
  ] as const) assert.equal(await outcome(ask(args)), 'badArgs', what);
  for (const [what, changes] of [
    ['no changes', []],
    ['too many', Array.from({ length: 61 }, () => change)],
    ['too big', [{ ...change, set: { details: 'x'.repeat(128 * 1024) } }]],
  ] as const) assert.equal(await outcome(apply({ changes })), 'badArgs', what);
  assert.equal(await outcome(ask({ runnerId: 'nobody' })), 'notFound');
  await assert.rejects(ask({ token: 'nope' }));
  assert.equal(s.rows('commands').length, 0, 'nothing refused was queued');

  // Asked for no thread, and answered with the reply as it is.
  const turns = [{ asked: 'what is this?', said: 'A task.' }];
  const commandId = await ask({ turns });
  const applied = await apply({ undo: true });
  const pending = (await call(s.ctx, syncFn.pendingCommands, { key: MINI_KEY, runnerId: MINI })) as { kind: string; threadId?: string; args: unknown }[];
  assert.deepEqual(pending.map((c) => [c.kind, c.threadId, c.args]), [
    ['askTask', undefined, { taskId, text: 'isn\'t this a duplicate?', turns }],
    ['askTask', undefined, { changes: [change], undo: true }],
  ]);
  await call(s.ctx, syncFn.takeCommand, { key: MINI_KEY, commandId, attempt: 'attempt-0001' });
  assert.equal(await call(s.ctx, phoneFn.cancel, { token: s.token, commandId }), false, 'its runner has started it');
  const reply = { say: 'No.', offers: [{ label: 'Drop it', done: 'Dropped.', changes: [change] }] };
  await call(s.ctx, syncFn.finishCommand, { key: MINI_KEY, commandId, ok: true, result: JSON.stringify(reply) });
  assert.deepEqual(await call(s.ctx, phoneFn.command, { token: s.token, commandId }), { state: 'done', result: reply });
  assert.deepEqual(s.rows('commands').find((c) => c._id === commandId)?.args, {}, 'the question goes once answered');
  // One never started is taken back, so it can't change anything later.
  assert.equal(await call(s.ctx, phoneFn.cancel, { token: s.token, commandId: applied }), true);
  assert.equal(await call(s.ctx, syncFn.takeCommand, { key: MINI_KEY, commandId: applied, attempt: 'attempt-0002' }), false);
});

test('an askTask command asks or applies; one asked a while ago, or with Tasks off, changes nothing', async () => {
  const seen: unknown[] = [];
  const askTask = async (p: Record<string, unknown>) => (seen.push(['ask', p]), { say: 'No.' });
  const applyTaskChanges = (p: Record<string, unknown>) => {
    seen.push(['apply', p]);
    if (p.undo) throw new RpcError(ErrorCode.other, 'Task #4 has changed since, so it was left alone.');
    return { tasks: [{ id: 't_1' }], undo: ['back'] };
  };
  const beat = async (apiVersion: number, workspace = true) => {
    const r = parseViewSync(apiVersion, { askTask, applyTaskChanges, workspace });
    r.sync.start();
    await tick();
    await r.h.clock.advance(60_000);
    await tick();
    await r.sync.stop();
    return (r.posted.filter((c) => c.fn === 'sync:heartbeat').at(-1)?.args.runner as { askTask?: boolean }).askTask;
  };
  assert.deepEqual([await beat(ASK_TASK_API_VERSION), await beat(ASK_TASK_API_VERSION - 1), await beat(ASK_TASK_API_VERSION, false)], [true, undefined, undefined]);

  const run = async (workspace: boolean, commands: { commandId: string; args: unknown; age?: number }[]) => {
    const r = parseViewSync(BACKEND_API_VERSION, { askTask, applyTaskChanges, workspace });
    r.sync.start();
    await tick();
    r.push(commands.map((c) => ({ commandId: c.commandId, kind: 'askTask', args: c.args, createdAt: r.h.clock.now() - (c.age ?? 0) })));
    await tick(20);
    await r.sync.stop();
    return commands.map((c) => r.finished(c.commandId));
  };
  const question = { taskId: 't_1', text: 'is it?', turns: undefined };
  const [asked, pressed, refused, stale] = await run(true, [
    { commandId: 'a1', args: question },
    { commandId: 'a2', args: { changes: ['c'] } },
    { commandId: 'a3', args: { changes: ['c'], undo: true } },
    { commandId: 'a4', args: question, age: ASK_TASK_STALE_MS + 1 },
  ]);
  assert.deepEqual(JSON.parse(asked?.result as string), { say: 'No.' });
  assert.deepEqual(JSON.parse(pressed?.result as string), { undo: ['back'] }, 'the tasks themselves come with the list');
  assert.deepEqual([refused?.ok, refused?.note], [false, 'Task #4 has changed since, so it was left alone.']);
  assert.match(String(stale?.note), /nothing was changed/);
  assert.deepEqual(seen, [['ask', question], ['apply', { changes: ['c'], undo: undefined }], ['apply', { changes: ['c'], undo: true }]]);
  const [off] = await run(false, [{ commandId: 'b1', args: question }]);
  assert.match(String(off?.note), /Tasks isn't on/);
});

// PRs' titles and states for their pills on the phones and website (API 175).
test('phone:prStates asks only an online runner that says it answers, and the list comes back as result', async () => {
  const s = await backendSetup();
  const url = 'https://github.com/acme/app/pull/72';
  const ask = (urls: string[], threadId = 'pr-thread') => call(s.ctx, phoneFn.prStates, { token: s.token, threadId, urls });
  const runner = { runnerId: MINI, name: 'mac-mini', version: 'v', draining: false, threadCount: 1, startedAt: new Date().toISOString() };
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner });
  await call(s.ctx, syncFn.upsertThreads, { key: MINI_KEY, threads: [{ ...THREAD_BASICS, threadId: 'pr-thread', runnerId: MINI, title: 'T', view: 'inbox', needsYou: false }] });

  // A runner from before is never asked, nor one that's shutting down.
  assert.equal(await ask([url]), null);
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, prStates: true, draining: true } });
  assert.equal(await ask([url]), null);
  await call(s.ctx, syncFn.heartbeat, { key: MINI_KEY, runner: { ...runner, prStates: true } });
  for (const [what, urls] of [
    ['none', []],
    ['another site', ['https://example.com/acme/app/pull/72']],
    ['more than an address', [`${url}/files`]],
    ['too many', Array.from({ length: 41 }, (_, i) => `https://github.com/acme/app/pull/${i + 1}`)],
  ] as const) assert.equal(await outcome(ask([...urls])), 'badArgs', what);
  assert.equal(await outcome(ask([url], 'nobody')), 'notFound');
  assert.equal(s.rows('commands').length, 0, 'nothing refused was queued');

  const commandId = await ask([url, url]);
  const pending = (await call(s.ctx, syncFn.pendingCommands, { key: MINI_KEY, runnerId: MINI })) as { kind: string; threadId?: string; args: unknown }[];
  assert.deepEqual(pending.map((c) => [c.kind, c.threadId, c.args]), [['prStates', undefined, { urls: [url] }]]);
  await call(s.ctx, syncFn.takeCommand, { key: MINI_KEY, commandId, attempt: 'attempt-0001' });
  const reply = [{ url, state: 'open', title: 'Fewer approvals' }];
  await call(s.ctx, syncFn.finishCommand, { key: MINI_KEY, commandId, ok: true, result: JSON.stringify(reply) });
  assert.deepEqual(await call(s.ctx, phoneFn.command, { token: s.token, commandId }), { state: 'done', result: reply });

  // One gone quiet isn't asked, so nothing waits for it to wake.
  const r = s.rows('runners').find((x) => x.runnerId === MINI)!;
  await s.ctx.db.patch(r._id as never, { lastSeenAt: Date.now() - 10 * 60_000 });
  assert.equal(await ask([url]), null);
});

test("a prStates command is the runner's list of what it could place, and a stale one is refused", async () => {
  const seen: string[][] = [];
  const prStates = async (urls: string[]) => (seen.push(urls), { states: { [urls[0]!]: 'merged', b: 'draft' }, titles: { [urls[0]!]: 'Faster search' } });
  const beat = async (apiVersion: number, on: boolean) => {
    const r = parseViewSync(apiVersion, on ? { prStates } : {});
    r.sync.start();
    await tick();
    await r.h.clock.advance(60_000);
    await tick();
    await r.sync.stop();
    return (r.posted.filter((c) => c.fn === 'sync:heartbeat').at(-1)?.args.runner as { prStates?: boolean }).prStates;
  };
  assert.deepEqual([await beat(PR_STATES_API_VERSION, true), await beat(PR_STATES_API_VERSION - 1, true), await beat(PR_STATES_API_VERSION, false)], [true, undefined, undefined]);

  const r = parseViewSync(BACKEND_API_VERSION, { prStates });
  r.sync.start();
  await tick();
  const now = r.h.clock.now();
  r.push([
    { commandId: 'ps1', kind: 'prStates', args: { urls: ['a', 'b', 'c'] }, createdAt: now },
    { commandId: 'ps2', kind: 'prStates', args: { urls: ['a'] }, createdAt: now - PR_STATES_STALE_MS - 1 },
  ]);
  await tick(20);
  assert.deepEqual(JSON.parse(r.finished('ps1')?.result as string), [{ url: 'a', state: 'merged', title: 'Faster search' }, { url: 'b', state: 'draft' }]);
  assert.equal(r.finished('ps2')?.ok, false);
  assert.deepEqual(seen, [['a', 'b', 'c']], 'gh was not asked for nobody');
  await r.sync.stop();
});
