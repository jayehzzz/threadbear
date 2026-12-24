import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend } from '../helpers/convex-memory.ts';
import { makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import { nullLogger } from '../../src/log.ts';
import { ARTIFACT_ACCESS_REQUESTS_API_VERSION, ARTIFACT_LIST_API_VERSION, BACKEND_API_VERSION, ConvexSync } from '../../src/sync.ts';
import type { Notification } from '../../src/runner.ts';
import { MAX_ARTIFACT_BYTES, slugFromUrl } from '../../../convex/artifactPage.ts';

const OWNER = 'owner-key';
const TOKEN = 'browser-token';
const SOURCE = '1'.repeat(64);
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DAY = 24 * 60 * 60_000;

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  const now = Date.now();
  await b.ctx.db.insert('tokens', {
    hash: await sha256(TOKEN),
    name: 'browser',
    kind: 'browser',
    expiresAt: now + 30 * DAY,
    createdAt: now,
  });
  return b;
}

test('sync stores large HTML in file storage as private by default, updates in place, switches visibility, and cleans up blobs', async () => {
  const b = await setup();
  const f1 = b.file('html-v1', 2 * 1024 * 1024);
  const first = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Phone sizes', storageId: f1, digest: DIGEST_A },
  });
  assert.equal(first.changed, true);
  assert.equal(first.visibility, 'private');
  assert.equal(first.digest, DIGEST_A);
  const slug = slugFromUrl(first.url);
  assert.ok(slug);
  assert.equal(await sync.storageInUse(b.ctx, f1), true);

  // A private page never returns its file to the gate.
  const read1 = await call(b.ctx, sync.hostedArtifact, { slug });
  assert.deepEqual(read1, { gate: 'private' });
  const { ticket } = await call(b.ctx, sync.issueArtifactView, { slug, token: TOKEN });
  assert.deepEqual(await call(b.ctx, sync.hostedArtifact, { slug, ticket }), { title: 'Phone sizes', storageId: f1, visibility: 'private' });

  // Switch visibility to public; custom origin URL still matches by slug.
  const customUrl = `https://threadbear.example/a/${slug}`;
  const madePublic = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'setVisibility', visibility: 'public', expected: customUrl },
  });
  assert.equal(madePublic.changed, true);
  assert.equal(madePublic.visibility, 'public');
  assert.equal((await call(b.ctx, sync.hostedArtifact, { slug })).visibility, 'public');

  // Re-syncing new bytes keeps public visibility and deletes old blob.
  const f2 = b.file('html-v2', 3 * 1024 * 1024);
  const second = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Phone sizes v2', storageId: f2, digest: DIGEST_B },
  });
  assert.equal(second.url, first.url);
  assert.equal(second.visibility, 'public');
  assert.equal(second.digest, DIGEST_B);
  assert.equal(b.hasFile(f1), false);
  assert.equal(b.hasFile(f2), true);

  // Unpublish deletes row and stored file.
  const removed = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'unpublish', expected: customUrl },
  });
  assert.equal(removed.changed, true);
  assert.equal(removed.url, null);
  assert.equal(b.hasFile(f2), false);
  assert.equal(await call(b.ctx, sync.hostedArtifact, { slug }), null);
});

test('sync rejects files over 10 MiB without throwing so the blob deletion commits', async () => {
  const b = await setup();
  const huge = b.file('too-big', MAX_ARTIFACT_BYTES + 1);
  const res = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Huge', storageId: huge, digest: DIGEST_A },
  });
  assert.equal(res.changed, false);
  assert.match(res.error ?? '', /10 MiB/);
  assert.equal(b.hasFile(huge), false);
});

test('a delayed sync after unpublish does not recreate the removed artifact and frees its blob', async () => {
  const b = await setup();
  const f1 = b.file('v1', 1024);
  const first = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Page', storageId: f1, digest: DIGEST_A },
  });
  await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'unpublish', expected: first.url },
  });
  const staleBlob = b.file('v2-stale', 2048);
  const late = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Page', storageId: staleBlob, digest: DIGEST_B, expected: first.url },
  });
  assert.equal(late.changed, false);
  assert.equal(late.url, null);
  assert.equal(b.hasFile(staleBlob), false);
});

test('legacy inline HTML rows without visibility remain public on read and when upgraded via sync', async () => {
  const b = await setup();
  const slug = 'f0c19bda392576b4eee9c2fa5dd1000a';
  await b.ctx.db.insert('artifacts', { slug, title: 'Legacy', html: '<h1>Old</h1>', source: SOURCE });
  assert.deepEqual(await call(b.ctx, sync.artifactPreview, { key: OWNER, slug }), { html: '<h1>Old</h1>' });
  await call(b.ctx, load('migrations').run, { name: 'artifactBodies' });
  const read = await call(b.ctx, sync.hostedArtifact, { slug });
  assert.deepEqual(read, { title: 'Legacy', html: '<h1>Old</h1>', visibility: 'public' });
  assert.deepEqual(await call(b.ctx, sync.artifactPreview, { key: OWNER, slug }), { html: '<h1>Old</h1>' });

  const upgradedBlob = b.file('upgraded', 4096);
  const upgraded = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Legacy v2', storageId: upgradedBlob, digest: DIGEST_B, expected: `https://site.example/a/${slug}` },
  });
  assert.equal(upgraded.changed, true);
  assert.equal(upgraded.visibility, 'public');
  assert.equal(b.rows('artifactBodies').length, 0);
  assert.equal((await call(b.ctx, sync.hostedArtifact, { slug })).visibility, 'public');
});

function pageRoute(b: ReturnType<typeof memoryBackend>) {
  type Route = { pathPrefix: string; method: string; handler(ctx: unknown, req: Request): Promise<Response> };
  const route = (load('http').__default.routes as Route[]).find((r) => r.pathPrefix === '/a/' && r.method === 'GET')!;
  const run = (fn: unknown, args: Record<string, unknown>) => {
    const parts = String(fn).split('.');
    return call(b.ctx, load(parts.at(-2)!)[parts.at(-1)!], args);
  };
  return { route, run };
}

test('Live page limits leave room for the reload after the last status poll', async () => {
  const b = await setup();
  const artifacts = load('artifacts');
  const { route, run } = pageRoute(b);
  const url = await call(b.ctx, artifacts.publish, { title: 'Open', html: '<p>Home</p>' });
  const get = (suffix: string) => route.handler({ runQuery: run, runMutation: run }, new Request(url + suffix));
  assert.equal((await get('/access-status')).status, 200);
  const [counter] = b.componentRows('writeLimits');
  assert.ok(counter);
  assert.equal(counter.count, 1);
  counter.count = artifacts.PAGE_GET_LIMITS.shared - 1;
  assert.equal((await get('/access-status')).status, 200);
  assert.equal((await get('/access-status')).status, 429);
  assert.equal((await get('')).status, 200);
  const pageCounter = b.componentRows('writeLimits')[1]!;
  pageCounter.count = artifacts.PAGE_GET_LIMITS.shared;
  for (const suffix of ['', '/card?v=0']) {
    const response = await route.handler({ runMutation: run }, new Request(url + suffix));
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
  }
  const slug = slugFromUrl(url)!;
  const from = (source: string) => call(b.ctx, artifacts.admitPageGet, { slug, source, poll: false });
  for (let i = 0; i < artifacts.PAGE_GET_LIMITS.source; i++) assert.equal(await from('192.0.2.1'), 0);
  assert.ok(await from('192.0.2.1') > 0);
  assert.equal(await from('192.0.2.2'), 0);
});

test('the one-time inline migration pauses GETs until the last batch is done', async () => {
  const b = await setup();
  const slug = '8'.repeat(32);
  const html = '<p>Plan</p>'.padEnd(512 * 1024);
  for (let i = 0; i < 10; i++) {
    await b.ctx.db.insert('artifacts', { slug: i ? i.toString().padStart(32, '0') : slug, title: 'Plan', html });
  }
  const { route, run } = pageRoute(b);
  const get = () => route.handler({ runQuery: run, runMutation: run }, new Request('https://site.example/a/' + slug));
  const steps = load('stepping').STEPPING as string[];
  steps.push('artifactBodies');
  try {
    assert.equal((await get()).status, 503);
    assert.equal(b.bytesRead(), 0);
    const migrate = () => call(b.ctx, load('migrations').run, { name: 'artifactBodies' });
    assert.equal((await migrate()).done, false);
    assert.equal((await get()).status, 503);
    assert.equal((await migrate()).done, true);
    assert.equal(b.rows('artifactBodies').length, 10);
    assert.equal((await get()).status, 200);
  } finally {
    steps.pop();
  }
});

test('private Live page gates and polling read only metadata, including after the inline backfill', async () => {
  const b = await setup();
  const artifacts = load('artifacts');
  const migrations = load('migrations');
  const html = '<h1>Trip</h1>'.padEnd(512 * 1024);
  const oldSlug = '3'.repeat(32);
  await b.ctx.db.insert('artifacts', { slug: oldSlug, title: 'Before', visibility: 'private', html });
  const url = await call(b.ctx, artifacts.publish, { title: 'Now', visibility: 'private', html });
  for (let i = 0; i < 2; i++) assert.deepEqual(await call(b.ctx, migrations.run, { name: 'artifactBodies' }), { done: true });
  assert.equal(b.rows('artifactBodies').length, 2);
  const { route, run } = pageRoute(b);
  for (const slug of [oldSlug, slugFromUrl(url)!]) {
    const get = async (suffix = '', ticket?: string) => {
      b.resetReads();
      return route.handler({ runQuery: run, runMutation: run }, new Request('https://site.example/a/' + slug + suffix, {
        headers: ticket ? { cookie: 'tb_a=' + ticket } : {},
      }));
    };
    assert.deepEqual(await (await get('/access-status')).json(), { ok: true, public: false });
    assert.ok(b.bytesRead() < 4096);
    assert.equal((await get('/card?v=0')).status, 404);
    assert.ok(b.bytesRead() < 4096);
    assert.doesNotMatch(await (await get()).text(), /parts.push\("/);
    assert.ok(b.bytesRead() < 4096);
    b.resetReads();
    const { ticket } = await call(b.ctx, sync.issueArtifactView, { slug, token: TOKEN });
    assert.ok(ticket);
    assert.ok(b.bytesRead() < 4096);
    const page = await get('', ticket);
    assert.equal(page.status, 200);
    assert.ok(b.bytesRead() >= html.length);
    assert.match(await page.text(), /parts.push\("PGgxPlRyaXA8L2gx/);
    await get('', ticket);
    assert.ok(b.bytesRead() < 4096);
  }
  await call(b.ctx, artifacts.publish, { slug: oldSlug, title: 'Updated', html: '<p>new</p>', visibility: 'public' });
  assert.equal(b.rows('artifactBodies').length, 2);
  assert.equal((await call(b.ctx, artifacts.readPreview, { slug: oldSlug, version: 1 })).html, '<p>new</p>');
  await call(b.ctx, artifacts.unpublish, { slug: oldSlug });
  assert.equal(b.rows('artifactBodies').length, 1);
});

test('private artifact view tickets require a valid token, match one slug, and are single-use', async () => {
  const b = await setup();
  const f1 = b.file('priv-html', 1200);
  const saved = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Secret', storageId: f1, digest: DIGEST_A },
  });
  const slug = slugFromUrl(saved.url)!;
  const otherSlug = '0'.repeat(32);

  // Bad token -> 401.
  assert.deepEqual(
    await call(b.ctx, sync.issueArtifactView, { token: 'wrong-token', slug }),
    { ok: false, status: 401 },
  );
  // Missing slug -> 404.
  assert.deepEqual(
    await call(b.ctx, sync.issueArtifactView, { token: TOKEN, slug: otherSlug }),
    { ok: false, status: 404 },
  );
  // Valid token + slug -> single-use ticket bound to that slug.
  const issued = await call(b.ctx, sync.issueArtifactView, { token: TOKEN, slug });
  assert.equal(issued.ok, true);
  assert.match(issued.ticket, /^[a-f0-9]{48}$/);

  // Wrong slug consumes & rejects.
  const issued2 = await call(b.ctx, sync.issueArtifactView, { token: TOKEN, slug });
  assert.equal(await call(b.ctx, sync.consumeArtifactView, { ticket: issued2.ticket, slug: otherSlug }), false);
  // Replay after wrong-slug attempt is already spent.
  assert.equal(await call(b.ctx, sync.consumeArtifactView, { ticket: issued2.ticket, slug }), false);

  // Matching slug succeeds once, then replay fails.
  assert.equal(await call(b.ctx, sync.consumeArtifactView, { ticket: issued.ticket, slug }), true);
  assert.equal(await call(b.ctx, sync.consumeArtifactView, { ticket: issued.ticket, slug }), false);
});

test('private page access requests deduplicate, rate-limit, push once per cooldown, and settle on approval or ignore', async () => {
  const b = await setup();
  const phone = load('phone');
  const f1 = b.file('trip-html', 1500);
  const saved = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'SF Trip Plan', storageId: f1, digest: DIGEST_A },
  });
  const slug = slugFromUrl(saved.url)!;

  // Missing slug -> 404.
  assert.deepEqual(
    await call(b.ctx, sync.requestArtifactAccess, { slug: '0'.repeat(32), name: 'Mike', source: '198.51.100.1' }),
    { ok: false, status: 404, error: 'This page is unavailable.' },
  );
  assert.deepEqual(
    await call(b.ctx, sync.artifactAccessStatus, { slug }),
    { exists: true, isPublic: false },
  );

  // First visitor requests access -> pending row + opaque pushId + scheduled push.
  const r1 = await call(b.ctx, sync.requestArtifactAccess, { slug, name: '  Mike \n Cann ', source: '198.51.100.1' });
  assert.deepEqual(r1, { ok: true, status: 200, state: 'pending' });
  const list1 = await call(b.ctx, sync.artifactAccessRequests, { key: OWNER });
  assert.equal(list1.length, 1);
  assert.equal(list1[0].slug, slug);
  assert.equal(list1[0].title, 'SF Trip Plan');
  assert.equal(list1[0].count, 1);
  assert.equal(list1[0].requesterName, 'Mike Cann');
  assert.match(list1[0].pushId, /^artifact-access-[a-f0-9]{24}$/);
  assert.ok(!list1[0].pushId.includes(slug));

  // Phone API returns the same grouped pending request.
  const phoneList = await call(b.ctx, phone.artifactAccessRequests, { token: TOKEN });
  assert.equal(phoneList.length, 1);
  assert.equal(phoneList[0].id, list1[0].id);

  // Repeat request from same source while pending is idempotent (no duplicate row).
  const r1Dup = await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Mike again', source: '198.51.100.1' });
  assert.deepEqual(r1Dup, { ok: true, status: 200, state: 'pending' });
  assert.equal((await call(b.ctx, sync.artifactAccessRequests, { key: OWNER }))[0].count, 1);

  // Second visitor from another IP groups into the same page banner with count: 2.
  const r2 = await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Sam', source: '198.51.100.2' });
  assert.deepEqual(r2, { ok: true, status: 200, state: 'pending' });
  const list2 = await call(b.ctx, sync.artifactAccessRequests, { key: OWNER });
  assert.equal(list2.length, 1);
  assert.equal(list2[0].count, 2);

  // Updating the artifact's title while private updates the live banner title immediately.
  const f2 = b.file('trip-html-v2', 1600);
  await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Updated Confidential Plan', storageId: f2, digest: DIGEST_B },
  });
  assert.equal((await call(b.ctx, sync.artifactAccessRequests, { key: OWNER }))[0].title, 'Updated Confidential Plan');

  // Ignoring dismisses all pending requests for that page and keeps it private.
  const ignored = await call(b.ctx, sync.resolveArtifactAccessRequest, { key: OWNER, id: list2[0].id, action: 'ignore' });
  assert.deepEqual(ignored, { ok: true, slug, visibility: 'private', changed: true });
  assert.deepEqual(await call(b.ctx, sync.artifactAccessStatus, { slug }), { exists: true, isPublic: false });
  assert.equal((await call(b.ctx, sync.artifactAccessRequests, { key: OWNER })).length, 0);

  // A stale Make public click on the already-ignored request does not flip the page public.
  const stale = await call(b.ctx, sync.resolveArtifactAccessRequest, { key: OWNER, id: list2[0].id, action: 'makePublic' });
  assert.deepEqual(stale, { ok: true, slug, visibility: 'private', changed: false });
  assert.deepEqual(await call(b.ctx, sync.artifactAccessStatus, { slug }), { exists: true, isPublic: false });

  // Sam retrying repeatedly after ignore hits the per-source hourly cap (3).
  await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Sam 2', source: '198.51.100.2' });
  const sam2 = (await call(b.ctx, sync.artifactAccessRequests, { key: OWNER }))[0]!;
  await call(b.ctx, sync.resolveArtifactAccessRequest, { key: OWNER, id: sam2.id, action: 'ignore' });
  await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Sam 3', source: '198.51.100.2' });
  const sam3 = (await call(b.ctx, sync.artifactAccessRequests, { key: OWNER }))[0]!;
  await call(b.ctx, sync.resolveArtifactAccessRequest, { key: OWNER, id: sam3.id, action: 'ignore' });
  const sam4 = await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Sam 4', source: '198.51.100.2' });
  assert.equal(sam4.ok, false);
  assert.equal(sam4.status, 429);

  // A fresh visitor asks; if the owner holds an older updatedAt after the page
  // was updated, makePublic refuses rather than publishing the newer revision.
  await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Alex', source: '198.51.100.3' });
  const alex = (await call(b.ctx, sync.artifactAccessRequests, { key: OWNER }))[0]!;
  const staleRevision = await call(b.ctx, phone.resolveArtifactAccessRequest, {
    token: TOKEN,
    id: alex.id,
    action: 'makePublic',
    expectedUpdatedAt: (alex.artifactUpdatedAt ?? 0) - 1000,
  });
  assert.equal(staleRevision.ok, false);
  assert.equal(staleRevision.changed, false);
  assert.deepEqual(await call(b.ctx, sync.artifactAccessStatus, { slug }), { exists: true, isPublic: false });

  // Approving with the current updatedAt flips public and clears pending.
  const approved = await call(b.ctx, phone.resolveArtifactAccessRequest, {
    token: TOKEN,
    id: alex.id,
    action: 'makePublic',
    expectedUpdatedAt: alex.artifactUpdatedAt,
  });
  assert.deepEqual(approved, { ok: true, slug, visibility: 'public', changed: true });
  assert.deepEqual(await call(b.ctx, sync.artifactAccessStatus, { slug }), { exists: true, isPublic: true });
  assert.equal((await call(b.ctx, sync.artifactAccessRequests, { key: OWNER })).length, 0);

  // Requesting on an already-public page answers status: 'public' immediately.
  assert.deepEqual(
    await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Late', source: '198.51.100.9' }),
    { ok: true, status: 200, state: 'public' },
  );
});

test('non-owner runner keys cannot read or resolve artifact access requests, and unpublish expires pending ones', async () => {
  const b = await setup();
  const runnerKey = 'tbr_other-runner-key';
  await b.ctx.db.insert('runnerKeys', {
    runnerId: 'bruce',
    name: 'Bruce',
    keyHash: await sha256(runnerKey),
    createdAt: Date.now(),
  });
  const f1 = b.file('secret-html', 1200);
  const saved = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Private Notes', storageId: f1, digest: DIGEST_A },
  });
  const slug = slugFromUrl(saved.url)!;
  await call(b.ctx, sync.requestArtifactAccess, { slug, name: 'Alex', source: '203.0.113.5' });
  const pending = await call(b.ctx, sync.artifactAccessRequests, { key: OWNER });
  assert.equal(pending.length, 1);

  await assert.rejects(() => call(b.ctx, sync.artifactAccessRequests, { key: runnerKey }));
  await assert.rejects(() => call(b.ctx, sync.resolveArtifactAccessRequest, { key: runnerKey, id: pending[0].id, action: 'makePublic' }));

  // Unpublishing the page expires pending requests.
  await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'unpublish', expected: saved.url },
  });
  assert.equal((await call(b.ctx, sync.artifactAccessRequests, { key: OWNER })).length, 0);
  assert.deepEqual(await call(b.ctx, sync.artifactAccessStatus, { slug }), { exists: false, isPublic: false });
});

test('ConvexSync watches artifact access requests on owner key >= API 129 and publishes updates on resolve', async () => {
  const h = makeHarness();
  const home = tmpDir('access-req-sync');
  const published: Notification[] = [];
  let pushRequests: ((value: unknown) => void) | undefined;
  const mutations: { fn: string; args: Record<string, unknown> }[] = [];

  const cs = new ConvexSync({
    config: { enabled: true, url: 'https://test.convex.cloud', runnerId: 'mac1', name: 'Mac' },
    key: OWNER,
    version: '0.1.0',
    startedAt: '2026-12-06T00:00:00Z',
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
      mutations.push({ fn, args });
      if (fn === 'sync:heartbeat') return { apiVersion: BACKEND_API_VERSION };
      if (fn === 'sync:artifactVisibilityOf') return 'public';
      if (fn === 'sync:resolveArtifactAccessRequest') {
        return {
          ok: true,
          slug: 'a'.repeat(32),
          ...(args.action === 'makePublic' ? { visibility: 'public' } : {}),
          changed: true,
        };
      }
      return null;
    },
    subscriber: {
      subscribe: (fn, _args, onUpdate) => {
        if (fn === 'sync:artifactAccessRequests') pushRequests = onUpdate;
        return () => {};
      },
      close: () => {},
    },
  });

  assert.equal(BACKEND_API_VERSION >= ARTIFACT_ACCESS_REQUESTS_API_VERSION, true);
  cs.start();
  await tick();
  assert.ok(pushRequests, 'owner runner subscribes to sync:artifactAccessRequests');

  pushRequests!([
    { id: 'req1', slug: 'a'.repeat(32), title: 'SF Trip Plan', requesterName: 'Mike', requestedAt: 1000 },
  ]);
  assert.equal(cs.artifactAccessRequests().length, 1);
  assert.ok(published.some((n) => n.method === 'artifacts.accessRequests' && n.params.requests.length === 1));

  const resolved = await cs.resolveArtifactAccessRequest('req1', 'makePublic');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.visibility, 'public');
  assert.equal(cs.artifactAccessRequests().length, 0);
  assert.ok(
    published.some(
      (n) => n.method === 'artifacts.visibilityChanged' && n.params.slug === 'a'.repeat(32) && n.params.visibility === 'public',
    ),
  );

  // Remote approval (from phone or web) clears the slug via subscription and
  // publishes artifacts.visibilityChanged after confirming it is now public.
  pushRequests!([
    { id: 'req2', slug: 'b'.repeat(32), title: 'Remote Page', pushId: 'artifact-access-' + 'b'.repeat(24), count: 1, requestedAt: 2000 },
  ]);
  pushRequests!([]);
  await tick();
  assert.ok(
    published.some(
      (n) => n.method === 'artifacts.visibilityChanged' && n.params.slug === 'b'.repeat(32) && n.params.visibility === 'public',
    ),
  );

  await cs.stop();
});

test('artifactsList gives the owner every page for the Live pages list, and never the page itself', async () => {
  const b = await setup();
  const mine = await call(b.ctx, sync.manageArtifact, {
    key: OWNER,
    source: SOURCE,
    change: { action: 'sync', title: 'Phone sizes', storageId: b.file('html-v1', 2048), digest: DIGEST_A },
  });
  // A row from before visibility and sources: inline HTML, public, made by the CLI.
  const legacyId = await b.ctx.db.insert('artifacts', { slug: 'c'.repeat(32), title: 'Old report', html: '<p>old</p>' });
  await call(b.ctx, load('migrations').run, { name: 'artifactBodies' });
  const rows = await call(b.ctx, sync.artifactsList, { key: OWNER });
  assert.equal(rows.length, 2);
  const row = rows.find((r: { title: string }) => r.title === 'Phone sizes');
  assert.equal(row.url, mine.url);
  assert.equal(row.visibility, 'private');
  assert.equal(row.hasTables, false);
  assert.equal(row.source, SOURCE);
  assert.equal(row.bytes, 2048);
  assert.equal(typeof row.updatedAt, 'number');
  assert.deepEqual(
    rows.find((r: { title: string }) => r.title === 'Old report'),
    { url: `https://site.example/a/${'c'.repeat(32)}`, title: 'Old report', visibility: 'public', hasTables: false, updatedAt: (await b.ctx.db.get(legacyId))?._creationTime },
  );
  const slug = slugFromUrl(mine.url);
  assert.deepEqual(await call(b.ctx, sync.artifactPreview, { key: OWNER, slug }), { download: 'https://files.example/html-v1' });
  assert.deepEqual(await call(b.ctx, sync.artifactPreview, { key: OWNER, slug: 'c'.repeat(32) }), { html: '<p>old</p>' });
  assert.equal(await call(b.ctx, sync.artifactPreview, { key: OWNER, slug: 'd'.repeat(32) }), null);
  await assert.rejects(call(b.ctx, sync.artifactPreview, { key: 'someone-else', slug }));
  assert.ok(!JSON.stringify(rows).includes('<p>old</p>'));
  await assert.rejects(call(b.ctx, sync.artifactsList, { key: 'someone-else' }));
});

test('ConvexSync lists hosted pages only from an owner backend of API 137, with links at the site the user opens', async () => {
  const make = (apiVersion: number, key = OWNER) => {
    const h = makeHarness();
    const asked: string[] = [];
    const cs = new ConvexSync({
      config: { enabled: true, url: 'https://test.convex.cloud', runnerId: 'mac1', name: 'Mac' },
      key,
      version: '0.1.0',
      startedAt: '2026-12-11T00:00:00Z',
      home: tmpDir('artifact-list-sync'),
      download: async (url) => {
        assert.equal(url, 'https://files.example/preview');
        return Buffer.from('<p>Stored page</p>');
      },
      runner: {
        onNotification: (fn) => h.runner.onNotification(fn),
        list: (inc) => h.runner.list(inc),
        get: (id) => h.runner.get(id),
        events: (id, o) => h.runner.events(id, o),
      },
      clock: h.clock,
      log: nullLogger,
      publish: () => {},
      post: async (_kind, fn, args) => {
        asked.push(fn);
        if (fn === 'sync:heartbeat') return { apiVersion };
        if (fn === 'sync:artifactPreview') return args.slug === 'a'.repeat(32) ? { html: '<h1>RSVP</h1>' } : { download: 'https://files.example/preview' };
        if (fn === 'sync:artifactsList') return [{ url: `https://test.convex.site/a/${'a'.repeat(32)}`, title: 'RSVP', visibility: 'public', hasTables: true, source: SOURCE }];
        return null;
      },
    });
    return { cs, asked };
  };
  const now = make(BACKEND_API_VERSION);
  // Before the backend has answered there is nothing to go by.
  assert.equal(await now.cs.artifactsList(), undefined);
  now.cs.start();
  await tick();
  await tick();
  const rows = await now.cs.artifactsList();
  assert.equal(rows?.length, 1);
  assert.equal(rows?.[0].source, SOURCE);
  assert.match(rows?.[0].url ?? '', /\/a\/a{32}$/);
  assert.ok(rows);
  assert.deepEqual(await now.cs.fetchArtifactPreview(rows[0].url), { html: '<h1>RSVP</h1>' });
  assert.deepEqual(await now.cs.fetchArtifactPreview(`https://test.convex.site/a/${'b'.repeat(32)}`), { html: '<p>Stored page</p>' });
  await assert.rejects(now.cs.fetchArtifactPreview('https://example.org/other'), /page link/);
  now.cs.stop();

  const listOnly = make(139);
  listOnly.cs.start();
  await tick();
  await tick();
  assert.equal((await listOnly.cs.artifactsList())?.length, 1);
  await assert.rejects(listOnly.cs.fetchArtifactPreview(rows[0].url), /Update/);
  assert.ok(!listOnly.asked.includes('sync:artifactPreview'));
  listOnly.cs.stop();

  const old = make(ARTIFACT_LIST_API_VERSION - 1);
  old.cs.start();
  await tick();
  await tick();
  assert.equal(await old.cs.artifactsList(), undefined);
  assert.ok(!old.asked.includes('sync:artifactsList'));
  await assert.rejects(old.cs.fetchArtifactPreview(rows[0].url), /Update/);
  assert.ok(!old.asked.includes('sync:artifactPreview'));
  old.cs.stop();
});

test('only a currently public Live page serves its preview, including cached and in-flight images', async () => {
  const b = await setup();
  const { route, run } = pageRoute(b);
  const change = (params: object) => call(b.ctx, sync.manageArtifact, { key: OWNER, source: SOURCE, change: params });
  const html = '<title>Picnic &amp; lunch</title><meta name="description" content="&quot;&gt;&lt;script&gt;">';
  const storageId = b.file('picnic', html.length);
  const { url } = await change({ action: 'sync', title: 'index', storageId, digest: DIGEST_A });
  let renders = 0;
  let duringRender = async () => {};
  const get = (href: string) => route.handler({
    storage: { get: async (id: string) => id === storageId ? new Blob([html]) : null },
    runQuery: run,
    runMutation: run,
    runAction: async (_fn: unknown, args: Record<string, unknown>) => {
      assert.deepEqual(args, { title: 'Picnic & lunch', description: '"><script>' });
      renders++;
      await duringRender();
      return new Uint8Array([1, 2, 3]).buffer;
    },
  }, new Request(href));
  const share = (visibility: string) => change({ action: 'setVisibility', visibility, expected: url });
  const image = (page: string) => {
    const link = page.match(/property="og:image" content="([^"]+)"/)?.[1];
    assert.ok(link?.startsWith(url + '/card?v='));
    return link!;
  };
  assert.doesNotMatch(await (await get(url)).text(), /og:|twitter:|Picnic/);
  await share('public');
  const page = await (await get(url + '?owner=0')).text();
  assert.match(page, /property="og:title" content="Picnic &amp; lunch"/);
  assert.match(page, /property="og:description" content="&quot;&gt;&lt;script&gt;"/);
  assert.match(page, /name="twitter:card" content="summary_large_image"/);
  assert.ok(page.includes('property="og:url" content="' + url + '"'));
  assert.match(page, /property="og:image:type" content="image\/png"/);
  const link = image(page);
  const oldLink = link.replace('/card?', '/card.png?');
  const redirect = await get(oldLink);
  assert.equal(redirect.status, 302);
  assert.equal(new URL(redirect.headers.get('Location')!, oldLink).href, link);
  const response = await get(link);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.match(response.headers.get('Cache-Control')!, /no-store/);
  assert.deepEqual(new Uint8Array(await (await get(link)).arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.equal(renders, 1);
  await share('private');
  assert.equal((await get(link)).status, 404);
  assert.equal((await get(oldLink)).status, 404);
  assert.equal(b.rows('artifactCards').length, 0);
  await share('public');
  const next = image(await (await get(url)).text());
  assert.notEqual(next, link);
  assert.equal((await get(link)).status, 404);
  duringRender = () => share('private');
  assert.equal((await get(next)).status, 404);
  assert.equal(b.rows('artifactCards').length, 0);
  await share('public');
  duringRender = async () => {};
  const again = image(await (await get(url)).text());
  assert.equal((await get(again)).status, 200);
  await change({ action: 'sync', title: 'index', html: '<h1>Revised</h1>', expected: url });
  assert.equal((await get(again)).status, 404);
  assert.equal(b.rows('artifactCards').length, 0);
  assert.match(await (await get(url)).text(), /property="og:title" content="Revised"/);
  await change({ action: 'unpublish', expected: url });
  assert.equal((await get(again)).status, 404);
});
