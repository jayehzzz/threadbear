// Design reviews on another runner from the desktop app (backend API 131):
// relay:queueCommand accepts `designReviews` and `respondReview`,
// relay:reviewImages reads the stills, clips, sounds and HTML files that
// runner uploaded, and Relay caches them locally so the review pane renders
// them through the same local pipeline as this machine's own reviews.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { call, claimAndFinish, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { Relay } from '../../src/relay.ts';
import { FakeClock } from '../../src/clock.ts';
import { nullLogger } from '../../src/log.ts';
import { draftFromPhone, phoneReview, reviewImageSource } from '../../src/phone-reviews.ts';
import { BACKEND_API_VERSION } from '../../src/sync.ts';
import type { DesignReview } from '../../src/protocol.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const LAPTOP = 'laptop000001';
const MINI = 'cb921b2447ea';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const relayApi = load('relay');

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  const now = Date.now();
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  for (const [runnerId, byOwner] of [[LAPTOP, true], [MINI, false]] as const) {
    await b.ctx.db.insert('runners', { runnerId, name: runnerId, version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: now, ...(byOwner ? { byOwner } : {}) });
  }
  await call(b.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [{ threadId: 'B', runnerId: MINI, ...THREAD_BASICS, title: 'Remote design thread', view: 'inbox', needsYou: true, pendingReviews: 1 }] });
  return b;
}
type S = Awaited<ReturnType<typeof setup>>;

async function ownerUpload(s: S, id: string, bytes = 1): Promise<string> {
  const url = new URL(await call(s.ctx, relayApi.pictureUploadUrl, { key: OWNER }));
  assert.equal(await claimAndFinish(s.ctx, relayApi.claimRelayUpload, relayApi.finishRelayUpload, { ticket: url.searchParams.get('ticket'), storageId: s.file(id), bytes }), true);
  return id;
}

const PAGE = '<meta name="viewport" content="width=1280, height=960"><h1>Live</h1>';

test('relay:queueCommand accepts designReviews and respondReview with validation and reply pictures', async () => {
  const s = await setup();
  const listCmd = await call(s.ctx, relayApi.queueCommand, { key: OWNER, runnerId: MINI, threadId: 'B', kind: 'designReviews', args: {} });
  assert.equal(s.rows('commands').find((r) => r._id === listCmd)?.kind, 'designReviews');

  const getCmd = await call(s.ctx, relayApi.queueCommand, { key: OWNER, runnerId: MINI, threadId: 'B', kind: 'designReviews', args: { reviewId: 'rev-1' } });
  assert.deepEqual(s.rows('commands').find((r) => r._id === getCmd)?.args, { reviewId: 'rev-1', from: 'mac' });

  // Bad review id is rejected.
  assert.equal(await outcome(call(s.ctx, relayApi.queueCommand, { key: OWNER, runnerId: MINI, threadId: 'B', kind: 'designReviews', args: { reviewId: '../bad' } })), 'badArgs');

  // respondReview with an uploaded composer picture.
  const pic = await ownerUpload(s, 'reply-pic');
  const respondCmd = await call(s.ctx, relayApi.queueCommand, {
    key: OWNER,
    runnerId: MINI,
    threadId: 'B',
    kind: 'respondReview',
    args: {
      reviewId: 'rev-1',
      revision: 2,
      draft: { pickedIds: ['A'], notes: [{ id: 'A', text: 'Clean' }], reply: 'Use A [Picture 1]', replyImages: [0] },
      images: [pic],
    },
  });
  const stored = s.rows('commands').find((r) => r._id === respondCmd)!;
  assert.equal(stored.kind, 'respondReview');
  assert.equal(stored.args.images.length, 1);
  assert.deepEqual(stored.args.draft.replyImages, [0]);

  // Out-of-bounds replyImages index is rejected.
  assert.equal(
    await outcome(
      call(s.ctx, relayApi.queueCommand, {
        key: OWNER,
        runnerId: MINI,
        threadId: 'B',
        kind: 'respondReview',
        args: { reviewId: 'rev-1', revision: 0, draft: { notes: [], replyImages: [1] } },
      }),
    ),
    'badArgs',
  );

  // Runner keys cannot queue relay commands.
  assert.equal(await outcome(call(s.ctx, relayApi.queueCommand, { key: MINI_KEY, runnerId: MINI, threadId: 'B', kind: 'designReviews', args: {} })), 'forbidden');
});

test('relay:reviewImages returns another runner’s uploaded stills and media for the owner only', async () => {
  const s = await setup();
  const src = `review:rev-1:${'a'.repeat(64)}`;
  const htmlSrc = `review:rev-1:${'b'.repeat(64)}`;
  await s.ctx.db.insert('replyImages', { threadId: 'B', seq: 0, path: src, src, storageId: s.file('still-1'), mediaType: 'image/png', width: 800, height: 600 });
  await s.ctx.db.insert('replyImages', { threadId: 'B', seq: 0, path: htmlSrc, src: htmlSrc, storageId: s.file('page-1'), mediaType: 'text/html' });

  const got = (await call(s.ctx, relayApi.reviewImages, { key: OWNER, threadId: 'B', sources: [src, htmlSrc] })) as { src: string; url: string; mediaType: string; width?: number; height?: number }[];
  assert.equal(got.length, 2);
  assert.equal(got.find((r) => r.src === src)?.width, 800);
  assert.equal(got.find((r) => r.src === htmlSrc)?.mediaType, 'text/html');

  // Invalid source format rejected, non-owner rejected.
  assert.equal(await outcome(call(s.ctx, relayApi.reviewImages, { key: OWNER, threadId: 'B', sources: ['/etc/passwd'] })), 'badArgs');
  assert.equal(await outcome(call(s.ctx, relayApi.reviewImages, { key: MINI_KEY, threadId: 'B', sources: [src] })), 'forbidden');
});

test('draftFromPhone keeps validated replyImages indices as draft.images', () => {
  const pic = { path: '/inbox/p1.png', mediaType: 'image/png', width: 100, height: 80 };
  const draft = draftFromPhone({ pickedIds: ['A'], notes: [], reply: 'Look [Picture 1]', replyImages: [0] }, [pic]);
  assert.deepEqual(draft.images, [pic]);
  assert.throws(() => draftFromPhone({ notes: [], replyImages: [2] }, [pic]));
});

test('Relay lists, fetches (with local asset caching), and responds to design reviews on another runner', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reviews-'));
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const at = new Date(clock.now()).toISOString();
    const stillSrc = reviewImageSource('rev-1', '/remote/a.png');
    const htmlSrc = reviewImageSource('rev-1', '/remote/a.html');
    const sourceReview: DesignReview = {
      id: 'rev-1',
      title: 'Sidebar layout',
      recommended: 'A',
      status: 'pending',
      revision: 3,
      createdAt: at,
      updatedAt: at,
      draft: { notes: {} },
      options: [
        {
          id: 'A',
          title: 'Compact',
          note: 'Fits on laptops.',
          image: { path: '/remote/a.png', mediaType: 'image/png' },
          shots: [
            {
              title: 'Live page',
              image: { path: '/remote/a.png', mediaType: 'image/png' },
              media: { path: '/remote/a.html', mediaType: 'text/html' },
              marks: [{ kind: 'circle', box: [0.1, 0.2, 0.3, 0.4], note: 'Tighter gap', ink: 'yellow' }],
            },
          ],
        },
      ],
    };
    const dto = phoneReview(sourceReview, new Set(), new Set([htmlSrc]));
    const queued: { kind: string; args: Record<string, unknown> }[] = [];
    const downloaded: string[] = [];
    let imageReads = 0;

    const r = new Relay({
      source: () => ({
        key: OWNER,
        apiVersion: BACKEND_API_VERSION,
        upload: async () => 'st-reply',
        download: async (url) => {
          downloaded.push(url);
          return url.includes('html') ? Buffer.from(PAGE) : Buffer.from('PNGDATA');
        },
        post: async (_kind, fn, args) => {
          if (fn === 'relay:queueCommand') {
            queued.push({ kind: String(args.kind), args: args.args as Record<string, unknown> });
            return `cmd-${queued.length}`;
          }
          if (fn === 'relay:reviewImages') {
            imageReads++;
            // Simulate upload arriving on the second poll.
            if (imageReads === 1) return [{ seq: 0, src: stillSrc, url: 'https://files.example/still.png', mediaType: 'image/png', width: 640, height: 480 }];
            return [
              { seq: 0, src: stillSrc, url: 'https://files.example/still.png', mediaType: 'image/png', width: 640, height: 480 },
              { seq: 0, src: htmlSrc, url: 'https://files.example/page.html', mediaType: 'text/html' },
            ];
          }
          return null;
        },
        subscribe: (_fn, args, onUpdate) => {
          const idx = Number(String(args.commandId).replace('cmd-', '')) - 1;
          const cmd = queued[idx];
          if (cmd?.kind === 'designReviews') {
            const result = cmd.args.reviewId ? { review: dto } : { reviews: [{ id: 'rev-1', title: 'Sidebar layout' }] };
            queueMicrotask(() => onUpdate({ state: 'done', result }));
          } else {
            queueMicrotask(() => onUpdate({ state: 'done' }));
          }
          return () => {};
        },
      }),
      remote: () => ({
        runners: [{ id: MINI, name: 'bruce', online: true, lastSeenAt: at }],
        threads: [{ runnerId: MINI, threadId: 'B', title: 'Remote', cwd: '/x', accountId: 'a', provider: 'claude', status: 'idle', needsYou: true, unread: false, preview: '', createdAt: at, lastActivityAt: at }],
      }),
      readPicture: () => ({ bytes: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }),
      reviewsCacheDir: cacheDir,
      subscribed: () => false,
      publish: () => {},
      clock,
      log: nullLogger,
    });

    // 1. reviews.list
    const listed = (await r.call('B', 'reviews.list', { threadId: 'B' })) as { reviews: DesignReview[] };
    assert.equal(listed.reviews.length, 1);
    assert.equal(listed.reviews[0]!.id, 'rev-1');
    assert.equal(listed.reviews[0]!.title, 'Sidebar layout');

    // 2. reviews.get polls for reviewImages and caches files locally.
    const getPromise = r.call('B', 'reviews.get', { threadId: 'B', reviewId: 'rev-1' }) as Promise<{ review: DesignReview }>;
    // Let the microtask finish the command and enter the poll timer, then tick clock.
    for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
    clock.advance(300);
    const { review } = await getPromise;
    assert.equal(review.id, 'rev-1');
    assert.equal(review.recommended, 'A');
    assert.equal(review.options[0]!.shots![0]!.marks![0]!.note, 'Tighter gap');
    const cachedStill = review.options[0]!.image.path;
    const cachedHtml = review.options[0]!.shots![0]!.media!.path;
    assert.ok(cachedStill.startsWith(cacheDir) && cachedStill.endsWith('.png'), cachedStill);
    assert.ok(cachedHtml.startsWith(cacheDir) && cachedHtml.endsWith('.html'), cachedHtml);
    assert.equal(fs.readFileSync(cachedStill, 'utf8'), 'PNGDATA');
    assert.equal(fs.readFileSync(cachedHtml, 'utf8'), PAGE);
    // The size the page says, which the other runner doesn't send.
    assert.deepEqual([review.options[0]!.shots![0]!.media!.width, review.options[0]!.shots![0]!.media!.height], [1280, 960]);
    assert.equal(downloaded.length, 2);

    // 3. reviews.respond sends picks + reply + picture and returns answered review.
    const answered = (await r.call('B', 'reviews.respond', {
      threadId: 'B',
      reviewId: 'rev-1',
      revision: 3,
      draft: { pickedIds: ['A'], notes: { A: 'Ship it' }, reply: 'Go with A [Picture 1]', images: [{ path: '/inbox/shot.png', mediaType: 'image/png' }] },
    })) as { review: DesignReview };
    assert.equal(answered.review.status, 'answered');
    assert.equal(answered.review.revision, 4);
    assert.equal(queued[2]!.kind, 'respondReview');
    assert.deepEqual(queued[2]!.args.images, ['st-reply']);
    assert.deepEqual((queued[2]!.args.draft as { replyImages: number[] }).replyImages, [0]);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('Relay rejects remote reviews on backends older than API 131', async () => {
  const at = new Date(0).toISOString();
  const r = new Relay({
    source: () => ({ key: OWNER, apiVersion: 130, upload: async () => 'st', post: async () => null }),
    remote: () => ({
      runners: [{ id: MINI, name: 'bruce', online: true, lastSeenAt: at }],
      threads: [{ runnerId: MINI, threadId: 'B', title: 'Remote', cwd: '/x', accountId: 'a', provider: 'claude', status: 'idle', needsYou: false, unread: false, preview: '', createdAt: at, lastActivityAt: at }],
    }),
    subscribed: () => false,
    publish: () => {},
    clock: new FakeClock(),
    log: nullLogger,
  });
  await assert.rejects(() => r.call('B', 'reviews.list', { threadId: 'B' }), /Convex backend is updated/);
});

test('Relay refuses reply pictures when an older remote runner did not advertise canReplyImages', async () => {
  const clock = new FakeClock(1_700_000_000_000);
  const at = new Date(clock.now()).toISOString();
  const r = new Relay({
    source: () => ({
      key: OWNER,
      apiVersion: BACKEND_API_VERSION,
      upload: async () => 'st-reply',
      post: async (_kind, fn) => (fn === 'relay:queueCommand' ? 'cmd-1' : null),
      subscribe: (_fn, _args, onUpdate) => {
        // Older runner omits `canReplyImages`.
        queueMicrotask(() => onUpdate({ state: 'done', result: { review: { id: 'rev-old', title: 'Old', status: 'pending', revision: 0, options: [], draft: { notes: {} } } } }));
        return () => {};
      },
    }),
    remote: () => ({
      runners: [{ id: MINI, name: 'bruce', online: true, lastSeenAt: at }],
      threads: [{ runnerId: MINI, threadId: 'B', title: 'Remote', cwd: '/x', accountId: 'a', provider: 'claude', status: 'idle', needsYou: true, unread: false, preview: '', createdAt: at, lastActivityAt: at }],
    }),
    readPicture: () => ({ bytes: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }),
    subscribed: () => false,
    publish: () => {},
    clock,
    log: nullLogger,
  });

  await r.call('B', 'reviews.get', { threadId: 'B', reviewId: 'rev-old' });
  await assert.rejects(
    () => r.call('B', 'reviews.respond', { threadId: 'B', reviewId: 'rev-old', revision: 0, draft: { pickedIds: ['A'], notes: {}, reply: 'Pic', images: [{ path: '/inbox/p.png', mediaType: 'image/png' }] } }),
    /Update bruce to send pictures/,
  );
});

test('Relay surfaces remote pendingReviews in thread.updated and overlay', async () => {
  const clock = new FakeClock(1_700_000_000_000);
  const at = new Date(clock.now()).toISOString();
  const published: { method: string; params: Record<string, unknown> }[] = [];
  const baseRemote = {
    runners: [{ id: MINI, name: 'bruce', online: true, lastSeenAt: at }],
    threads: [{ runnerId: MINI, threadId: 'B', title: 'Remote', cwd: '/x', accountId: 'a', provider: 'claude', status: 'idle', needsYou: true, unread: false, preview: '', createdAt: at, lastActivityAt: at }],
  };
  const r = new Relay({
    source: () => ({
      key: OWNER,
      apiVersion: BACKEND_API_VERSION,
      upload: async () => 'st',
      post: async (_kind, fn) => {
        if (fn === 'relay:remoteThread') return { runnerId: MINI, status: 'idle', pendingReviews: 2 };
        if (fn === 'relay:remoteMessages') return { messages: [], hasMore: false };
        return null;
      },
    }),
    remote: () => baseRemote,
    subscribed: () => true,
    publish: (n) => published.push(n as unknown as { method: string; params: Record<string, unknown> }),
    clock,
    log: nullLogger,
  });

  await r.call('B', 'threads.subscribe', { threadId: 'B', afterSeq: 0 });
  const updated = published.find((n) => n.method === 'thread.updated' && (n.params.thread as { pendingReviews?: number })?.pendingReviews === 2);
  assert.ok(updated, 'thread.updated should carry pendingReviews from the remote thread row');
  const overlaid = r.overlay(baseRemote);
  assert.equal((overlaid.threads[0] as unknown as { pendingReviews?: number }).pendingReviews, 2);
  r.stop();
});

test('Relay refuses symlinked review cache directories and replaces symlinked cached assets', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-symlink-'));
  try {
    const realTarget = path.join(tmp, 'outside');
    fs.mkdirSync(realTarget);
    const linkedCache = path.join(tmp, 'cache-link');
    fs.symlinkSync(realTarget, linkedCache);
    const stillSrc = reviewImageSource('rev-1', '/remote/a.png');
    const clock = new FakeClock(1_700_000_000_000);
    const at = new Date(clock.now()).toISOString();
    const dto = phoneReview({
      id: 'rev-1',
      title: 'Test',
      status: 'pending',
      revision: 0,
      createdAt: at,
      updatedAt: at,
      draft: { notes: {} },
      options: [{ id: 'A', title: 'A', image: { path: '/remote/a.png', mediaType: 'image/png' } }],
    });
    const r = new Relay({
      source: () => ({
        key: OWNER,
        apiVersion: BACKEND_API_VERSION,
        upload: async () => 'st',
        download: async () => Buffer.from('PNG'),
        post: async (_kind, fn) => {
          if (fn === 'relay:queueCommand') return 'cmd-1';
          if (fn === 'relay:reviewImages') return [{ seq: 0, src: stillSrc, url: 'https://files.example/a.png', mediaType: 'image/png' }];
          return null;
        },
        subscribe: (_fn, _args, onUpdate) => {
          queueMicrotask(() => onUpdate({ state: 'done', result: { review: dto } }));
          return () => {};
        },
      }),
      remote: () => ({
        runners: [{ id: MINI, name: 'bruce', online: true, lastSeenAt: at }],
        threads: [{ runnerId: MINI, threadId: 'B', title: 'Remote', cwd: '/x', accountId: 'a', provider: 'claude', status: 'idle', needsYou: true, unread: false, preview: '', createdAt: at, lastActivityAt: at }],
      }),
      reviewsCacheDir: linkedCache,
      subscribed: () => false,
      publish: () => {},
      clock,
      log: nullLogger,
    });
    const { review } = (await r.call('B', 'reviews.get', { threadId: 'B', reviewId: 'rev-1' })) as { review: DesignReview };
    assert.equal(review.options[0]!.image.path, '', 'symlinked cacheRoot must not be written to or returned');
    assert.deepEqual(fs.readdirSync(realTarget), [], 'nothing written outside cache');
    r.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
