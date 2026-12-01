import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { call, claimAndFinish, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { copyVideoInto, placeVideoPaths, sniffVideo } from '../../src/media.ts';
import { pastedImagesInEvent } from '../../src/share-images.ts';
import { titleFrom } from '../../src/runner/messages.ts';
import { ConvexSync, type CommandHost } from '../../src/sync.ts';
import { FakeClock } from '../../src/clock.ts';
import { createLogger } from '../../src/log.ts';

const OWNER = 'owner-key';
const LAPTOP = 'laptop000001';
const TOKEN = 'phone-token';
const OTHER_TOKEN = 'other-phone';
const DAY = 24 * 60 * 60_000;

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const phone = load('phone');

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  const now = Date.now();
  await b.ctx.db.insert('tokens', { hash: await sha256(TOKEN), name: 'iphone', kind: 'phone', expiresAt: now + 100 * DAY, createdAt: now });
  await b.ctx.db.insert('tokens', { hash: await sha256(OTHER_TOKEN), name: 'web', kind: 'browser', expiresAt: now + 100 * DAY, createdAt: now });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  await b.ctx.db.insert('runners', { runnerId: LAPTOP, name: LAPTOP, version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: now, byOwner: true });
  return b;
}
type S = Awaited<ReturnType<typeof setup>>;

const thread = (threadId: string, runnerId: string) => ({ threadId, runnerId, ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false });

async function phoneUpload(s: S, id: string, token = TOKEN, bytes = 1024): Promise<string> {
  const ticket = new URL(await call(s.ctx, phone.imageUploadUrl, { token })).searchParams.get('ticket')!;
  assert.equal(await claimAndFinish(s.ctx, phone.claimPhoneUpload, phone.finishPhoneUpload, { ticket, storageId: s.file(id), bytes }), true);
  return id;
}

// Minimal valid ISO BMFF MP4 header (`ftypisom`) + payload bytes.
function sampleMp4(extraBytes = 64): Buffer {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x14, // size = 20
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00, // minor version
    0x69, 0x73, 0x6f, 0x6d, // compatible brand
  ]);
  return Buffer.concat([ftyp, Buffer.alloc(extraBytes, 0x42)]);
}

test('phone:send and phone:create accept single and chunked videos, track commandFiles, and clean up on finish/cancel', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T1', LAPTOP)] });
  const c1 = await phoneUpload(s, 'chunk-1');
  const c2 = await phoneUpload(s, 'chunk-2');
  const c3 = await phoneUpload(s, 'chunk-3');

  const cmdId = await call(s.ctx, phone.send, {
    token: TOKEN,
    threadId: 'T1',
    text: 'Check [Video 1]',
    videos: [{ chunks: [c1, c2, c3], name: '../weird/clip name?.mp4' }],
  });

  // All 3 chunks are tracked in commandFiles.
  assert.equal(s.rows('commandFiles').length, 3);
  const waiting = await call(s.ctx, phone.waiting, { token: TOKEN, threadId: 'T1' });
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].videos, 1);
  assert.equal(waiting[0].photos, 0);

  // Name is sanitized on the queued command.
  const cmd = await s.ctx.db.get(cmdId);
  assert.ok(cmd);
  assert.equal(cmd.args.videos[0].name, 'clip name_.mp4');
  assert.equal(cmd.args.videos[0].chunks.length, 3);

  // An older runner (no `videos: true`) cannot take a video command, leaving
  // it pending with its chunks intact until a newer runner takes it.
  assert.equal(await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: cmdId }), false);
  assert.equal((await s.ctx.db.get(cmdId))?.state, 'pending');
  assert.equal(s.rows('commandFiles').length, 3);

  // Finishing deletes commandFiles and every chunk from storage.
  assert.equal(await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: cmdId, videos: true }), true);
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: cmdId, ok: true });
  assert.equal(s.rows('commandFiles').length, 0);
  for (const id of [c1, c2, c3]) assert.equal(s.hasFile(id), false, `${id} deleted on finish`);

  // Cancel also deletes every chunk.
  const k1 = await phoneUpload(s, 'cancel-1');
  const k2 = await phoneUpload(s, 'cancel-2');
  const cancelCmd = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'T1', text: '', videos: [{ chunks: [k1, k2] }] });
  assert.equal(s.rows('commandFiles').length, 2);
  assert.equal(await call(s.ctx, phone.cancel, { token: TOKEN, commandId: cancelCmd }), true);
  assert.equal(s.rows('commandFiles').length, 0);
  assert.equal(s.hasFile(k1), false);
  assert.equal(s.hasFile(k2), false);

  // phone:create also works with videos and cleans up on finish.
  const n1 = await phoneUpload(s, 'create-1');
  const createCmd = await call(s.ctx, phone.create, { token: TOKEN, text: '', videos: [{ chunks: [n1], name: 'demo.mov' }] });
  assert.equal(s.rows('commandFiles').length, 1);
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: createCmd, videos: true });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: createCmd, ok: true });
  assert.equal(s.rows('commandFiles').length, 0);
  assert.equal(s.hasFile(n1), false);
});

test('phone video commands enforce token ownership and chunk/attachment limits', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T1', LAPTOP)] });
  const theirs = await phoneUpload(s, 'theirs', OTHER_TOKEN);
  assert.equal(
    await outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'T1', text: '', videos: [{ chunks: [theirs] }] })),
    'notFound',
  );

  const mine = await phoneUpload(s, 'mine');
  // Empty chunk list refused.
  assert.equal(
    await outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'T1', text: '', videos: [{ chunks: [] }] })),
    'invalid',
  );
  // Over 12 chunks for one video refused.
  assert.equal(
    await outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'T1', text: '', videos: [{ chunks: Array(13).fill(mine) }] })),
    'invalid',
  );
  // Over 24 chunks total across videos refused (3 videos x 9 chunks = 27).
  assert.equal(
    await outcome(
      call(s.ctx, phone.send, {
        token: TOKEN,
        threadId: 'T1',
        text: '',
        videos: [{ chunks: Array(9).fill(mine) }, { chunks: Array(9).fill(mine) }, { chunks: Array(9).fill(mine) }],
      }),
    ),
    'invalid',
  );
  // Combined images + videos > 6 refused.
  assert.equal(
    await outcome(
      call(s.ctx, phone.send, {
        token: TOKEN,
        threadId: 'T1',
        text: '',
        images: [mine, mine, mine, mine],
        videos: [{ chunks: [mine] }, { chunks: [mine] }, { chunks: [mine] }],
      }),
    ),
    'invalid',
  );
  // 24 chunks (2 x 12) succeeds and endCommandFiles deletes all unique rows.
  const ids = [];
  for (let i = 0; i < 24; i++) ids.push(await phoneUpload(s, `big-${i}`));
  const bigCmd = await call(s.ctx, phone.send, {
    token: TOKEN,
    threadId: 'T1',
    text: '',
    videos: [{ chunks: ids.slice(0, 12) }, { chunks: ids.slice(12, 24) }],
  });
  assert.equal(s.rows('commandFiles').length, 24);
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: bigCmd, videos: true });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: bigCmd, ok: true });
  assert.equal(s.rows('commandFiles').length, 0);
  for (const id of ids) assert.equal(s.hasFile(id), false);
});

test('copyVideoInto, placeVideoPaths, titleFrom and pastedImagesInEvent handle phone videos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-video-test-'));
  try {
    const src = path.join(dir, 'input.part');
    fs.writeFileSync(src, sampleMp4(32));
    const media = path.join(dir, 'media');
    const ref = copyVideoInto(media, src, 'My Clip (1).mov');
    assert.equal(ref.mediaType, 'video/mp4');
    assert.ok(ref.path.endsWith('.mp4'), 'extension comes from sniffed container, not client name');
    assert.ok(path.basename(ref.path).startsWith('My-Clip-1-'));
    assert.ok(sniffVideo(fs.readFileSync(ref.path)));

    assert.equal(placeVideoPaths('Look at [Video 1] please', [ref]), `Look at \`${ref.path}\` please`);
    assert.equal(placeVideoPaths('', [ref]), `\`${ref.path}\``);
    assert.equal(placeVideoPaths('Check this', [ref]), `Check this\n\n\`${ref.path}\``);
    assert.equal(titleFrom(`\`${ref.path}\``), 'Video');

    const pasted = pastedImagesInEvent({
      threadId: 'th-1',
      seq: 5,
      ts: '2026-11-29T00:00:00.000Z',
      type: 'user.message',
      text: `\`${ref.path}\``,
      images: [{ path: '/tmp/a.jpg', mediaType: 'image/jpeg' }],
      videos: [ref],
    });
    assert.deepEqual(pasted, [
      { seq: 5, path: '/tmp/a.jpg', src: 'picture:1' },
      { seq: 5, path: ref.path, src: 'video:1' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ConvexSync stitches multi-chunk phone videos into inbox, passes them to send/create, and rejects non-videos', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-sync-video-'));
  try {
    const fullVideo = sampleMp4(120);
    const part1 = fullVideo.subarray(0, 50);
    const part2 = fullVideo.subarray(50, 100);
    const part3 = fullVideo.subarray(100);
    const blobs: Record<string, Uint8Array> = {
      'https://storage.example/p1': part1,
      'https://storage.example/p2': part2,
      'https://storage.example/p3': part3,
      'https://storage.example/bad': Buffer.from('not a video file at all'),
    };
    const received: { kind: string; text: string; bytes?: Buffer; name?: string }[] = [];
    const commands: CommandHost = {
      send(_threadId, text, _images, opts) {
        const v = opts.videos?.[0];
        received.push({ kind: 'send', text, bytes: v ? fs.readFileSync(v.path) : undefined, name: v?.name });
      },
      respondApproval() {},
      answerSecret() {},
      update() {},
      markSeen() {},
      create(p) {
        const v = p.videos?.[0];
        received.push({ kind: 'create', text: p.text, bytes: v ? fs.readFileSync(v.path) : undefined, name: v?.name });
        return { thread: { id: 'new-1' } as never };
      },
      share() {},
    };
    const finished: { commandId: string; ok: boolean; note?: string }[] = [];
    const clock = new FakeClock(10_000);
    let pushCommands: ((v: unknown) => void) | undefined;
    const takes: Record<string, unknown>[] = [];
    const syncer = new ConvexSync({
      config: { enabled: true, url: 'https://demo.convex.cloud', runnerId: LAPTOP, name: 'M5' },
      key: OWNER,
      version: '0.1.0',
      startedAt: '2026-11-29T00:00:00.000Z',
      runner: { list: () => [], get: () => { throw new Error('no'); }, events: () => ({ events: [], hasMore: false }), onNotification: () => () => {} } as never,
      clock,
      log: createLogger(null),
      home,
      commands,
      post: async (_kind, fn, args) => {
        if (fn === 'sync:heartbeat') return { apiVersion: 114 };
        if (fn === 'sync:takeCommand') {
          takes.push(args);
          return true;
        }
        if (fn === 'sync:finishCommand') {
          finished.push({ commandId: String(args.commandId), ok: Boolean(args.ok), note: args.note as string | undefined });
          return null;
        }
        return null;
      },
      download: async (url) => {
        const b = blobs[url];
        if (!b) throw new Error('404');
        return b;
      },
      subscriber: {
        subscribe: (fn, _args, onUpdate) => {
          if (fn === 'sync:pendingCommands') pushCommands = onUpdate;
          return () => {};
        },
        reconnect: () => {},
        close: async () => {},
      },
    });
    syncer.start();
    await new Promise((r) => setImmediate(r));
    assert.ok(pushCommands, 'subscribed to pendingCommands');

    pushCommands([
      {
        commandId: 'cmd-send',
        kind: 'send',
        threadId: 'th-1',
        createdAt: 1,
        args: {
          text: 'Here is [Video 1]',
          videos: [{ chunks: [{ url: 'https://storage.example/p1' }, { url: 'https://storage.example/p2' }, { url: 'https://storage.example/p3' }], name: 'bug.mp4' }],
        },
      },
      {
        commandId: 'cmd-create',
        kind: 'create',
        createdAt: 2,
        args: {
          text: '',
          videos: [{ chunks: [{ url: 'https://storage.example/p1' }, { url: 'https://storage.example/p2' }, { url: 'https://storage.example/p3' }] }],
        },
      },
      {
        commandId: 'cmd-bad',
        kind: 'send',
        threadId: 'th-1',
        createdAt: 3,
        args: {
          text: '',
          videos: [{ chunks: [{ url: 'https://storage.example/bad' }] }],
        },
      },
    ]);

    for (let i = 0; i < 40 && finished.length < 3; i++) await new Promise((r) => setTimeout(r, 15));
    await syncer.stop();

    assert.equal(takes.length, 3);
    assert.ok(takes.every((t) => t.videos === true), 'runner sends videos: true on video takeCommand');
    assert.equal(received.length, 2);
    assert.equal(received[0]!.kind, 'send');
    assert.equal(received[0]!.name, 'bug.mp4');
    assert.deepEqual(received[0]!.bytes, fullVideo);
    assert.equal(received[1]!.kind, 'create');
    assert.deepEqual(received[1]!.bytes, fullVideo);

    const byId = Object.fromEntries(finished.map((f) => [f.commandId, f]));
    assert.equal(byId['cmd-send']?.ok, true);
    assert.equal(byId['cmd-create']?.ok, true);
    assert.equal(byId['cmd-bad']?.ok, false);
    assert.match(byId['cmd-bad']?.note ?? '', /not a video/i);

    // Temp files in inbox/ were cleaned up.
    const inbox = path.join(home, 'inbox');
    const leftover = fs.existsSync(inbox) ? fs.readdirSync(inbox) : [];
    assert.deepEqual(leftover, []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
