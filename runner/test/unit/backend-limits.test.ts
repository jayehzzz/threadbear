// What a runner key or a phone token can make the backend keep, and what it
// costs to clean up (Daybreak, 7 Nov 2026): picture rows, phone uploads,
// commands, pages, phone registrations. Each test plays the write-up's
// attack against the backend's own functions in the in-memory database
// (test/helpers/convex-memory.ts), which counts the bytes a call reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { call, claimAndFinish, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const LAPTOP = 'laptop000001';
const MINI = 'cb921b2447ea';
const TOKEN = 'phone-token';
const OTHER_TOKEN = 'other-phone';
const DAY = 24 * 60 * 60_000;
// Convex's most a mutation or query may read.
const READ_LIMIT = 16 * 1024 * 1024;

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const { SENDER_GONE_NOTE, SENDER_UNKNOWN_NOTE } = load('commandSender') as Record<string, string>;
const phone = load('phone');
const share = load('share');
const relay = load('relay');
const tokens = load('tokens');
const artifacts = load('artifacts');
const devices = load('devices');

// `root`: a copy of convex/ to run instead (a stepping-stone test).
async function setup(root?: string) {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = root ? memoryBackend(root) : memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  const now = Date.now();
  const tokenId = await b.ctx.db.insert('tokens', { hash: await sha256(TOKEN), name: 'iphone', kind: 'phone', expiresAt: now + 100 * DAY, createdAt: now });
  const otherId = await b.ctx.db.insert('tokens', { hash: await sha256(OTHER_TOKEN), name: 'web', kind: 'browser', expiresAt: now + 100 * DAY, createdAt: now });
  // A backend whose rows from before the limits have been seen to (limitsMigration); its own tests start without.
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  for (const [runnerId, byOwner] of [[LAPTOP, true], [MINI, false]] as const) {
    await b.ctx.db.insert('runners', { runnerId, name: runnerId, version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: now, ...(byOwner ? { byOwner } : {}) });
  }
  return { ...b, tokenId, otherId };
}
type S = Awaited<ReturnType<typeof setup>>;

const thread = (threadId: string, runnerId: string) => ({ threadId, runnerId, ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false });

// A file uploaded the way a runner key's runner does (/runner/upload).
async function runnerUpload(s: S, id: string, bytes = 1): Promise<string> {
  const ticket = new URL(await call(s.ctx, sync.iconUploadUrl, { key: MINI_KEY })).searchParams.get('ticket')!;
  assert.equal(await claimAndFinish(s.ctx, sync.claimUpload, sync.finishUpload, { ticket, storageId: s.file(id), bytes }), true);
  return id;
}

// A photo uploaded the way the phone does now (/phone/upload).
async function phoneUpload(s: S, id: string, token = TOKEN, bytes = 1): Promise<string> {
  const url = new URL(await call(s.ctx, phone.imageUploadUrl, { token }));
  assert.equal(url.origin + url.pathname, 'https://site.example/phone/upload');
  assert.equal(await claimAndFinish(s.ctx, phone.claimPhoneUpload, phone.finishPhoneUpload, { ticket: url.searchParams.get('ticket'), storageId: s.file(id), bytes }), true);
  return id;
}

async function later<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

// Runs pruneFiles until it stops rescheduling itself, each run under Convex's read limit.
async function pruneFilesUntilDone(s: S): Promise<number> {
  for (let runs = 1; runs <= 100; runs++) {
    s.scheduled.length = 0;
    s.resetReads();
    await call(s.ctx, sync.pruneFiles, {});
    assert.ok(s.bytesRead() < READ_LIMIT, `run ${runs} read ${s.bytesRead()} bytes`);
    // What an expiry scheduled (its words and photos going: sync.ts commandEnded), as Convex runs it next.
    for (const job of s.scheduled.filter((x: any) => /commandEnded/.test(x.fn)) as { args: Record<string, unknown> }[]) await call(s.ctx, sync.commandEnded, job.args);
    if (!s.scheduled.some((x: any) => /pruneFiles/.test(x.fn))) return runs;
  }
  throw new Error('pruneFiles never finished');
}

// A backend from before the limits: no marks, so the first heartbeat starts
// limitsMigration. Runs it to the end, each step under the read limit.
async function unmigrated(s: S) {
  for (const m of s.rows('backendMarks').filter((r) => r.name.startsWith('limits-'))) await s.ctx.db.delete(m._id);
}
async function migrate(s: S): Promise<void> {
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { runnerId: LAPTOP, name: 'laptop', version: 'v', startedAt: 'x', draining: false, threadCount: 1 } });
  for (let runs = 0; runs < 2000; runs++) {
    const i = s.scheduled.findIndex((x: any) => /limitsMigration/.test(x.fn));
    if (i < 0) {
      assert.ok(s.rows('backendMarks').some((m) => m.name === 'limits-2026-11-07-done'), 'the migration finished');
      return;
    }
    const [next] = s.scheduled.splice(i, 1) as { args: Record<string, unknown> }[];
    s.resetReads();
    await call(s.ctx, sync.limitsMigration, next!.args);
    assert.ok(s.bytesRead() < READ_LIMIT, `migration read ${s.bytesRead()}`);
  }
  throw new Error('limitsMigration never finished');
}

// A `picture` command from the phone, taken by Mac mini, as the runner has it when it uploads.
async function askForPicture(s: S, threadId: string, seq: number, index = 0) {
  const commandId = await call(s.ctx, phone.requestPicture, { token: TOKEN, threadId, seq, index });
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId }), true);
  return commandId;
}

const held = (s: S, args: Record<string, unknown>) => call(s.ctx, sync.addHeldPicture, { key: MINI_KEY, threadId: 'B', seq: 1, index: 0, mediaType: 'image/png', ...args });

// ------------------------------------------------------------ held pictures

test("Daybreak's held-picture PoC: one small upload can't become 20 MB of rows", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const file = await runnerUpload(s, 'one-byte');
  const big = 'x'.repeat(512 * 1024);
  const kinds: string[] = [];
  for (let seq = 1; seq <= 40; seq++) kinds.push(await outcome(held(s, { seq, storageId: file, mediaType: big })));
  assert.deepEqual([...new Set(kinds)], ['badArgs']);
  assert.equal(s.rows('heldPictures').length, 0);
});

test('a runner key holds a picture only when asked, of a type it sends, one row per upload', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const file = await runnerUpload(s, 'pic');
  // Nobody asked for it.
  assert.equal(await outcome(held(s, { seq: 1, storageId: file })), 'forbidden');
  // Asked for, with a good type: kept. A retry of the same row is fine.
  await askForPicture(s, 'B', 1);
  assert.equal(await outcome(held(s, { seq: 1, storageId: file })), 'ok');
  assert.equal(await outcome(held(s, { seq: 1, storageId: file })), 'ok');
  assert.equal(s.rows('heldPictures').length, 1);
  // The same upload for another picture someone asked for: one file, one row.
  await askForPicture(s, 'B', 2);
  assert.equal(await outcome(held(s, { seq: 2, storageId: file })), 'forbidden');
  // Types and numbers it never sends.
  const other = await runnerUpload(s, 'pic2');
  for (const bad of [{ mediaType: 'text/html' }, { mediaType: 'image/png'.padEnd(200, ' ') }, { width: Number.NaN }, { height: 1e12 }, { index: 101 }, { seq: -1 }, { seq: Number.POSITIVE_INFINITY }]) {
    assert.equal(await outcome(held(s, { seq: 2, storageId: other, ...bad })), 'badArgs', JSON.stringify(bad));
  }
  assert.equal(await outcome(held(s, { seq: 2, storageId: other })), 'ok');
  assert.equal(s.rows('heldPictures').length, 2);
});

test("reply and share pictures from a runner key: capped paths, real types, one row per upload", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const file = await runnerUpload(s, 'f');
  const reply = (args: Record<string, unknown>) => call(s.ctx, sync.addReplyImage, { key: MINI_KEY, threadId: 'B', seq: 1, path: 'a.png', storageId: file, mediaType: 'image/png', ...args });
  const shared = (args: Record<string, unknown>) => call(s.ctx, sync.addShareImage, { key: MINI_KEY, threadId: 'B', seq: 1, path: 'a.png', storageId: file, mediaType: 'image/png', ...args });
  assert.equal(await outcome(reply({ path: 'p'.repeat(512 * 1024) })), 'badArgs');
  assert.equal(await outcome(reply({ src: 's'.repeat(512 * 1024) })), 'badArgs');
  assert.equal(await outcome(shared({ mediaType: 'm'.repeat(512 * 1024) })), 'badArgs');
  assert.equal(await outcome(reply({})), 'ok');
  // A live page (API 95) is a reply's to send, never a shared page's picture.
  const page = await runnerUpload(s, 'page');
  assert.equal(await outcome(shared({ storageId: page, path: 'g.html', mediaType: 'text/html' })), 'badArgs');
  assert.equal(await outcome(reply({ storageId: page, seq: 7, path: 'g.html', mediaType: 'text/html' })), 'ok');
  // The same upload again under new seqs, in either table.
  for (let seq = 2; seq < 6; seq++) assert.equal(await outcome(reply({ seq })), 'forbidden');
  assert.equal(await outcome(shared({ seq: 9 })), 'forbidden');
  assert.equal(s.rows('replyImages').length + s.rows('shareImages').length, 2, 'the picture and the page');
  // The owner's runner is trusted with its own rows, as before.
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('O', LAPTOP)] });
  const mine = s.file('owner-file');
  await call(s.ctx, sync.addReplyImage, { key: OWNER, threadId: 'O', seq: 1, path: 'x.heic', storageId: mine, mediaType: 'image/heic' });
  assert.equal(s.rows('replyImages').length, 3);
});

test('cleanup of many oversized held pictures sharing one file stays under the read limit, even with one expired', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const file = await runnerUpload(s, 'shared');
  // Rows from before the caps (written straight to the table), 40 x 512 KiB on one file.
  const big = 'x'.repeat(512 * 1024);
  const old = Date.now() - 2 * DAY;
  await s.ctx.db.insert('heldPictures', { threadId: 'B', seq: 1, index: 0, storageId: file, mediaType: big, at: old });
  for (let seq = 2; seq <= 40; seq++) await s.ctx.db.insert('heldPictures', { threadId: 'B', seq, index: 0, storageId: file, mediaType: big, at: Date.now() });
  // Cleanup waits for the migration, which cuts them down.
  await unmigrated(s);
  s.resetReads();
  await call(s.ctx, sync.pruneFiles, {});
  assert.equal(s.rows('heldPictures').length, 40, 'nothing before the migration');
  await migrate(s);
  assert.ok(s.rows('heldPictures').every((r) => r.mediaType.length <= 100));
  await pruneFilesUntilDone(s);
  assert.equal(s.rows('heldPictures').length, 39, 'the expired one went');
  assert.equal(s.hasFile(file), true, 'the others still name the file');
  // All of them expired: they go over a few runs, and the file with the last.
  await later(2 * DAY, () => pruneFilesUntilDone(s));
  assert.equal(s.rows('heldPictures').length, 0);
  assert.equal(s.hasFile(file), false);
});

test('a file in a waiting command is found without reading every waiting command', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T', LAPTOP)] });
  // Lots waiting for another runner, each carrying a big message.
  for (let i = 0; i < 30; i++) await s.ctx.db.insert('commands', { runnerId: MINI, kind: 'create', args: { text: 'w'.repeat(600 * 1024) }, state: 'pending', createdAt: Date.now() });
  // A photo in two messages, as phone.ts queue records them.
  const photo = s.file('photo');
  const send = async () => {
    const commandId = await s.ctx.db.insert('commands', { runnerId: LAPTOP, threadId: 'T', kind: 'send', args: { text: 'look', images: [{ storageId: photo, url: 'u' }] }, issuerTokenId: s.tokenId, state: 'pending', createdAt: Date.now() });
    await s.ctx.db.insert('commandFiles', { storageId: photo, commandId });
    return commandId;
  };
  const first = await send();
  const second = await send();
  for (const [commandId, left] of [[first, true], [second, false]] as const) {
    assert.equal(await call(s.ctx, sync.takeCommand, { key: OWNER, commandId }), true);
    s.resetReads();
    await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: true });
    assert.ok(s.bytesRead() < 1024 * 1024, `finishing read ${s.bytesRead()} bytes`);
    assert.equal(s.hasFile(photo), left, left ? 'still on its way in the other' : 'gone once nothing names it');
  }
});

// ------------------------------------------------------------ phone uploads

test('phone uploads go through a ticket of its own, with an hourly and daily allowance', async () => {
  const s = await setup();
  const url = new URL(await call(s.ctx, phone.imageUploadUrl, { token: TOKEN }));
  assert.equal(url.pathname, '/phone/upload', 'not a raw Convex upload URL');
  const ticket = url.searchParams.get('ticket')!;
  // Too big; then spent.
  assert.equal(await claimAndFinish(s.ctx, phone.claimPhoneUpload, phone.finishPhoneUpload, { ticket, storageId: s.file('huge'), bytes: 11 * 1024 * 1024 }), false);
  assert.equal(await call(s.ctx, phone.claimPhoneUpload, { ticket }), false);
  // An hour's worth, then no more URLs.
  let refused = 'ok';
  let n = 1;
  for (; n < 200 && refused === 'ok'; n++) refused = await outcome(call(s.ctx, phone.imageUploadUrl, { token: TOKEN }));
  assert.equal(refused, 'rateLimited');
  assert.ok(n <= 62, `stopped after ${n}`);
  // The day's bytes, from another token's tickets spread over hours.
  const s2 = await setup();
  let later429 = false;
  for (let i = 0; i < 40 && !later429; i++) {
    const t = new URL(await later(i * 60 * 60_000 / 2, () => call(s2.ctx, phone.imageUploadUrl, { token: OTHER_TOKEN }))).searchParams.get('ticket');
    later429 = (await later(i * 60 * 60_000 / 2, () => claimAndFinish(s2.ctx, phone.claimPhoneUpload, phone.finishPhoneUpload, { ticket: t, storageId: s2.file(`p${i}`), bytes: 9 * 1024 * 1024 }))) === 'later';
  }
  assert.ok(later429, 'over the day it answers later');
});

test("a revoked phone's ticket stores nothing", async () => {
  const s = await setup();
  const ticket = new URL(await call(s.ctx, phone.imageUploadUrl, { token: TOKEN })).searchParams.get('ticket');
  await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId });
  assert.equal(await call(s.ctx, phone.claimPhoneUpload, { ticket }), false);
  assert.equal(await claimAndFinish(s.ctx, phone.claimPhoneUpload, phone.finishPhoneUpload, { ticket, storageId: s.file('late'), bytes: 1 }), false);
});

test("a photo picked and never sent goes after a day; one in a waiting message stays until it's taken", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T', LAPTOP)] });
  const orphan = await phoneUpload(s, 'orphan');
  const sent = await phoneUpload(s, 'sent');
  const commandId = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'T', text: 'x', images: [sent] });
  await later(DAY + 60_000, () => pruneFilesUntilDone(s));
  assert.equal(s.hasFile(orphan), false);
  assert.equal(s.hasFile(sent), true);
  assert.equal(s.rows('phoneUploads').length, 0, 'the records go after a day');
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId, ok: true });
  assert.equal(s.hasFile(sent), false);
});

test("discardImage deletes only this phone's own unsent uploads", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('O', LAPTOP)] });
  // Mac mini's share picture, the owner's reply picture and project icon, a held
  // picture, a runner key's upload not yet attached, another token's photo,
  // and a file with no record at all.
  const shareFile = await runnerUpload(s, 'share');
  await call(s.ctx, sync.addShareImage, { key: MINI_KEY, threadId: 'B', seq: 1, path: 'a.png', storageId: shareFile, mediaType: 'image/png' });
  const replyFile = s.file('reply');
  await call(s.ctx, sync.addReplyImage, { key: OWNER, threadId: 'O', seq: 1, path: 'r.png', storageId: replyFile, mediaType: 'image/png' });
  const loose = await runnerUpload(s, 'loose');
  const bare = s.file('bare');
  const kept = async (storageId: string) => {
    assert.equal(await outcome(call(s.ctx, phone.discardImage, { token: TOKEN, storageId })), 'ok');
    assert.equal(s.hasFile(storageId), true, storageId);
  };
  for (const storageId of [shareFile, replyFile, loose, bare]) await kept(storageId);
  await kept(await phoneUpload(s, 'theirs', OTHER_TOKEN));
  // Its own unsent photo goes.
  const mine = await phoneUpload(s, 'mine');
  await call(s.ctx, phone.discardImage, { token: TOKEN, storageId: mine });
  assert.equal(s.hasFile(mine), false);
});

test("a phone's message can carry only that phone's own uploads", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const shareFile = await runnerUpload(s, 'share');
  await call(s.ctx, sync.addShareImage, { key: MINI_KEY, threadId: 'B', seq: 1, path: 'a.png', storageId: shareFile, mediaType: 'image/png' });
  const refused = async (storageId: string) => assert.equal(await outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x', images: [storageId] })), 'notFound', storageId);
  for (const storageId of [shareFile, s.file('bare')]) await refused(storageId);
  await refused(await phoneUpload(s, 'theirs', OTHER_TOKEN));
  const mine = await phoneUpload(s, 'mine');
  assert.equal(await outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x', images: [mine] })), 'ok');
  assert.equal(s.rows('commandFiles').length, 1);
});

// ------------------------------------------------------------ commands

test("a phone can't queue commands for a runner that doesn't exist", async () => {
  const s = await setup();
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: 'fake-runner-1' })), 'notFound');
  assert.equal(s.rows('commands').length, 0);
  // Real ones, and "any", still go.
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI })), 'ok');
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: 'any' })), 'ok');
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x' })), 'ok');
});

test('legacy phone Pocket and Quick Ask stubs validate the token and answer cleanly', async () => {
  const s = await setup();
  await s.ctx.db.insert('pocketCards', { key: 'old', title: 'Old', text: 'Still in DB', updatedAt: 'u' });
  assert.deepEqual(await call(s.ctx, phone.pocket, { token: TOKEN }), []);
  assert.equal(await call(s.ctx, phone.removePocketCard, { token: TOKEN, id: 'old' }), null);
  assert.equal(await outcome(call(s.ctx, phone.quickAsk, { token: TOKEN, question: 'q', answer: 'a', askedAt: 1, runnerId: MINI })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phone.pocket, { token: 'bad-token' })), 'auth');
  assert.equal(await outcome(call(s.ctx, phone.removePocketCard, { token: 'bad-token', id: 'old' })), 'auth');
  assert.equal(await outcome(call(s.ctx, phone.quickAsk, { token: 'bad-token', question: 'q', answer: 'a', askedAt: 1 })), 'auth');
});

test('what waits for one runner is capped, in number and in bytes', async () => {
  const s = await setup();
  let refused = 'ok';
  let n = 0;
  // From two sign-ins, so neither reaches its own send limit (SEND_LIMITS) first.
  for (; n < 300 && refused === 'ok'; n++) refused = await outcome(call(s.ctx, phone.create, { token: n % 2 ? TOKEN : OTHER_TOKEN, text: 'x', runnerId: MINI }));
  assert.equal(refused, 'tooMany');
  assert.ok(n <= 201, `stopped after ${n}`);
  // Full for everyone, not just those two.
  await signInAs(s, 'third-phone');
  assert.equal(await outcome(call(s.ctx, phone.create, { token: 'third-phone', text: 'x', runnerId: MINI })), 'tooMany');
  // Another runner isn't held up by Mac mini's.
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: LAPTOP })), 'ok');
  // Big ones stop sooner, and checking reads no more than the cap.
  const s2 = await setup();
  refused = 'ok';
  for (n = 0; n < 100 && refused === 'ok'; n++) refused = await outcome(call(s2.ctx, phone.create, { token: TOKEN, text: 'y'.repeat(700 * 1024), runnerId: MINI }));
  assert.equal(refused, 'tooMany');
  assert.ok(n < 20, `stopped after ${n}`);
  s2.resetReads();
  await outcome(call(s2.ctx, phone.create, { token: TOKEN, text: 'y', runnerId: MINI }));
  assert.ok(s2.bytesRead() < 10 * 1024 * 1024, `read ${s2.bytesRead()}`);
});

test('a command no runner takes in two weeks is failed and its photos deleted', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const photo = await phoneUpload(s, 'photo');
  const commandId = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x', images: [photo] });
  // A week on it's still waiting.
  await later(7 * DAY, () => pruneFilesUntilDone(s));
  assert.equal((await s.ctx.db.get(commandId))?.state, 'pending');
  assert.equal(s.hasFile(photo), true);
  await later(15 * DAY, () => pruneFilesUntilDone(s));
  const c = await s.ctx.db.get(commandId);
  assert.equal(c?.state, 'failed');
  assert.equal(c?.args.text, undefined, 'its words dropped');
  assert.equal(s.hasFile(photo), false);
  // Then pruned like any finished command, with its record of photos.
  await later(17 * DAY, () => call(s.ctx, sync.pruneOld, {}));
  assert.equal(await s.ctx.db.get(commandId), null);
  assert.equal(s.rows('commandFiles').length, 0);
});

// ------------------------------------------------------------ pages

test('non-finite page sizes are refused, and a page reads only its own rows', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [{ ...thread('T', LAPTOP), share: { access: 'link', slug: 'link1' } }] });
  for (let seq = 1; seq <= 3000; seq++) await s.ctx.db.insert('messages', { threadId: 'T', seq, role: seq % 10 ? 'tool' : 'assistant', text: `m${seq}`, at: 'now' });
  for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(await outcome(call(s.ctx, share.view, { slug: 'link1', limit })), 'invalid', `share ${limit}`);
    assert.equal(await outcome(call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', limit, tools: true })), 'invalid', `phone ${limit}`);
    assert.equal(await outcome(call(s.ctx, phone.projectThreads, { token: TOKEN, runnerId: LAPTOP, projectId: 'p', limit })), 'invalid', `projects ${limit}`);
    assert.equal(await outcome(call(s.ctx, relay.remoteTail, { key: OWNER, threadId: 'T', limit })), 'invalid', `tail ${limit}`);
    assert.equal(await outcome(call(s.ctx, relay.remoteMessages, { key: OWNER, threadId: 'T', limit })), 'invalid', `remote ${limit}`);
  }
  // Ordinary pages as before, reading what they return and one more.
  s.resetReads();
  const page = await call(s.ctx, share.view, { slug: 'link1', limit: 30 });
  assert.equal(page.messages.length, 30);
  assert.equal(page.hasMore, true);
  assert.ok(s.reads() <= 31 + 5, `share read ${s.reads()} rows`);
  const mine = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', limit: 2.7, tools: true });
  assert.equal(mine.messages.length, 2);
  // Text only: tool rows are looked past, but not without end.
  s.resetReads();
  const text = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', limit: 2000 });
  assert.ok(text.messages.every((m: any) => m.role !== 'tool'));
  assert.ok(s.reads() <= 2000 + 1 + 4000 + 5, `phone read ${s.reads()} rows`);
  // A thread that's nearly all tool rows: the page stops looking, and says there's more.
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('U', LAPTOP)] });
  await s.ctx.db.insert('messages', { threadId: 'U', seq: 1, role: 'user', text: 'first', at: 'now' });
  for (let seq = 2; seq <= 10_000; seq++) await s.ctx.db.insert('messages', { threadId: 'U', seq, role: 'tool', text: 't', at: 'now' });
  s.resetReads();
  const tools = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'U', limit: 50 });
  assert.ok(s.reads() <= 50 + 1 + 4000 + 5, `phone read ${s.reads()} rows`);
  assert.equal(tools.hasMore, true);
  // A token can't be made that never expires.
  assert.equal(await outcome(call(s.ctx, tokens.issue, { name: 'x', days: Number.NaN })), 'invalid');
});

// ------------------------------------------------------------ phone registrations

const apns = (n: number) => n.toString(16).padStart(64, '0');

test('one phone token keeps at most a few registrations, and only real-looking ones', async () => {
  const s = await setup();
  // New addresses: only so many a day (DEVICE_LIMITS), and only five kept.
  let registered = 0;
  for (let i = 0; i < 30; i++) if ((await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(i), environment: 'production' }))) === 'ok') registered++;
  assert.equal(registered, phone.DEVICE_LIMITS.signIn[0].max);
  const mine = s.rows('devices').filter((d) => d.tokenId === s.tokenId);
  assert.equal(mine.length, 5);
  assert.ok(mine.some((d) => d.apnsToken === apns(registered - 1)), 'the newest stays');
  // Refreshing one it has is free, however often.
  for (let i = 0; i < 30; i++) assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(registered - 1), environment: 'production' })), 'ok');
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: 'z'.repeat(100_000), environment: 'sandbox' })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: '', environment: 'sandbox' })), 'invalid');
  // Registering the same phone again replaces its row.
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(registered - 1), environment: 'production' });
  assert.equal(s.rows('devices').filter((d) => d.tokenId === s.tokenId).length, 5);
});

test('an Android phone registers with its Firebase token, and an Apple token is still hex only', async () => {
  const s = await setup();
  const firebase = 'fXyZ1234567890abcdef:APA91bHexample_token-with-dashes_0123456789abcdefghij';
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: firebase, environment: 'production', platform: 'android', pushKey: 'A'.repeat(43) + '=' });
  assert.equal(s.rows('devices').length, 1);
  assert.equal(s.rows('devices')[0].platform, 'android');
  const targets = await call(s.ctx, devices.targets, {});
  assert.deepEqual(targets.map((t: any) => [t.apnsToken, t.platform]), [[firebase, 'android']]);
  // An iPhone sends no platform: its token is hex, and this is not
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: firebase, environment: 'production' })), 'invalid');
  // And a Firebase token has to look like one
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: 'short', environment: 'production', platform: 'android' })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: 'has spaces in it '.repeat(3), environment: 'production', platform: 'android' })), 'invalid');
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: 'a'.repeat(5000), environment: 'production', platform: 'android' })), 'invalid');
  // An iPhone's row has no platform at all, so older readers see what they always did
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(7), environment: 'production' });
  assert.equal(s.rows('devices').find((d) => d.apnsToken === apns(7))?.platform, undefined);
});

test('revoking a token with a flood of registrations commits at once, and they go in batches', async () => {
  const s = await setup();
  // Rows a token made before the cap, straight in the table: far more than one mutation may read.
  for (let i = 0; i < 5000; i++) await s.ctx.db.insert('devices', { apnsToken: apns(i), environment: 'production', tokenName: 'iphone', tokenId: s.tokenId, updatedAt: i, pushKey: 'k'.repeat(3000) });
  // And old name-only rows, and another phone's row.
  for (let i = 0; i < 150; i++) await s.ctx.db.insert('devices', { apnsToken: apns(10_000 + i), environment: 'production', tokenName: 'iphone', updatedAt: i });
  await s.ctx.db.insert('devices', { apnsToken: apns(99_999), environment: 'production', tokenName: 'web', tokenId: s.otherId, updatedAt: 1 });
  s.resetReads();
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  assert.ok(s.bytesRead() < 64 * 1024, `revoke read ${s.bytesRead()} bytes`);
  // Revoked now, whatever the cleanup does: the token reads nothing and gets no pushes.
  assert.equal(await outcome(call(s.ctx, phone.me, { token: TOKEN })), 'auth');
  const targets = await call(s.ctx, devices.targets, {});
  assert.deepEqual(targets.map((t: any) => t.apnsToken), [apns(99_999)]);
  // The cleanup, a batch a run, each well under the read limit.
  let runs = 0;
  while (s.scheduled.length && runs < 200) {
    const next = s.scheduled.shift() as { fn: string; args: Record<string, unknown> };
    assert.match(next.fn, /dropDevices|dropSenderCommands|dropSignInViews/);
    s.resetReads();
    await call(s.ctx, next.fn.endsWith('dropSenderCommands') ? sync.dropSenderCommands : next.fn.endsWith('dropSignInViews') ? artifacts.dropSignInViews : tokens.dropDevices, next.args);
    assert.ok(s.bytesRead() < 2 * 1024 * 1024, `batch read ${s.bytesRead()}`);
    runs++;
  }
  assert.deepEqual(s.rows('devices').map((d) => d.apnsToken), [apns(99_999)]);
  assert.ok(runs > 10, `took ${runs} runs`);
});

test("dropDevices never deletes a live token's phones", async () => {
  const s = await setup();
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(1), environment: 'production' });
  await call(s.ctx, tokens.dropDevices, { tokenId: s.tokenId, name: 'iphone' });
  assert.equal(s.rows('devices').length, 1);
});

// ------------------------------------------------------------ second round (Codex review)

test("a runner key's notes on finished commands are cut, and pruneOld reads finished ones by size", async () => {
  const s = await setup();
  for (let i = 0; i < 40; i++) {
    const commandId = await s.ctx.db.insert('commands', { runnerId: MINI, kind: 'create', args: { text: 'x' }, state: 'pending', createdAt: Date.now() });
    await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId });
    await call(s.ctx, sync.finishCommand, { key: MINI_KEY, commandId, ok: false, note: 'n'.repeat(512 * 1024) });
  }
  assert.ok(s.rows('commands').every((c) => (c.note ?? '').length <= 500));
  // Big finished rows from before the cut: a run stops by bytes, and carries on.
  for (let i = 0; i < 40; i++) await s.ctx.db.insert('commands', { runnerId: MINI, kind: 'create', args: {}, state: 'failed', note: 'n'.repeat(512 * 1024), createdAt: 1, doneAt: 1 });
  await later(2 * DAY, async () => {
    for (let runs = 0; s.rows('commands').length && runs < 50; runs++) {
      s.resetReads();
      await call(s.ctx, sync.pruneOld, {});
      assert.ok(s.bytesRead() < READ_LIMIT, `pruneOld read ${s.bytesRead()}`);
    }
  });
  assert.equal(s.rows('commands').length, 0);
});

test('pruneFiles waits for the migration, which cuts big picture rows in every table', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  // 20 small expired held pictures, each on a file a big pre-cap share row also names.
  for (let i = 0; i < 20; i++) {
    const f = await runnerUpload(s, `f${i}`);
    await s.ctx.db.insert('shareImages', { threadId: 'B', seq: i, path: 'p', storageId: f, mediaType: 'm'.repeat(900 * 1024) });
    await s.ctx.db.insert('heldPictures', { threadId: 'B', seq: i, index: 0, storageId: f, mediaType: 'image/png', at: 1 });
  }
  await unmigrated(s);
  await migrate(s);
  assert.ok(s.rows('shareImages').every((r) => r.mediaType.length <= 100));
  await pruneFilesUntilDone(s);
  assert.equal(s.rows('heldPictures').length, 0);
  assert.equal(s.rows('shareImages').length, 20, 'the share rows still name their files');
});

test('a photo in many messages, all cancelled, is deleted rather than kept for good', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const photo = await phoneUpload(s, 'photo');
  const ids = [];
  for (let i = 0; i < 25; i++) ids.push(await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x', images: [photo] }));
  // A day on, its upload record has gone; the messages still hold it.
  await later(DAY + 60_000, () => pruneFilesUntilDone(s));
  assert.equal(s.hasFile(photo), true);
  for (const commandId of ids) assert.equal(await call(s.ctx, phone.cancel, { token: TOKEN, commandId }), true);
  assert.equal(s.hasFile(photo), false);
  assert.equal(s.rows('commandFiles').length, 0);
});

test('every runner-key upload counts as at least 64 KB, so how many it keeps is bounded', async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) await runnerUpload(s, `empty${i}`, 0);
  const usage = s.rows('runnerStorage').find((r) => r.runnerId === MINI)!;
  assert.equal(usage.bytes, 3 * 64 * 1024);
});

test('a one-message page of a thread of big messages reads only what it needs', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T', LAPTOP)] });
  for (let seq = 1; seq <= 1800; seq++) await s.ctx.db.insert('messages', { threadId: 'T', seq, role: 'assistant', text: 'a'.repeat(10_000), at: 'now' });
  s.resetReads();
  const page = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', limit: 1 });
  assert.equal(page.messages.length, 1);
  assert.ok(s.bytesRead() < 100 * 1024, `read ${s.bytesRead()}`);
});

test('removing a thread with more than a mutation may read goes in runs, each under the limit', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const file = await runnerUpload(s, 'held');
  for (let seq = 1; seq <= 40; seq++) await s.ctx.db.insert('heldPictures', { threadId: 'B', seq, index: 0, storageId: file, mediaType: 'x'.repeat(512 * 1024), at: Date.now() });
  for (let seq = 1; seq <= 2000; seq++) await s.ctx.db.insert('messages', { threadId: 'B', seq, role: 'assistant', text: 'a'.repeat(10_000), at: 'now', runnerId: MINI });
  s.resetReads();
  await call(s.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: ['B'] });
  assert.ok(s.bytesRead() < READ_LIMIT, `remove read ${s.bytesRead()}`);
  for (let runs = 0; runs < 100; runs++) {
    const i = s.scheduled.findIndex((x: any) => /dropThreadRows/.test(x.fn));
    if (i < 0) break;
    const [next] = s.scheduled.splice(i, 1) as { args: Record<string, unknown> }[];
    s.resetReads();
    await call(s.ctx, sync.dropThreadRows, next!.args);
    assert.ok(s.bytesRead() < READ_LIMIT, `run read ${s.bytesRead()}`);
  }
  assert.equal(s.rows('messages').filter((m) => m.threadId === 'B').length, 0);
  assert.equal(s.rows('heldPictures').length, 0);
  assert.equal(s.hasFile(file), false);
});

test("a page's pictures are bounded, and an older page reads only its own", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [{ ...thread('T', LAPTOP), share: { access: 'link', slug: 'pics' } }] });
  for (let seq = 1; seq <= 100; seq++) await s.ctx.db.insert('messages', { threadId: 'T', seq, role: 'assistant', text: 'm', at: 'now' });
  for (let i = 0; i < 2000; i++) await s.ctx.db.insert('shareImages', { threadId: 'T', seq: 100, path: `p${i}`, storageId: s.file(`s${i}`), mediaType: 'image/png' });
  for (let i = 0; i < 50; i++) await s.ctx.db.insert('replyImages', { threadId: 'T', seq: 99, path: `r${i}`, storageId: s.file(`r${i}`), mediaType: 'image/png' });
  s.resetReads();
  const page = await call(s.ctx, share.view, { slug: 'pics', limit: 1 });
  assert.ok(page.images.length <= 300);
  assert.ok(s.reads() < 400, `share read ${s.reads()} rows`);
  // An older page (before seq 99) gets none of the newer pictures.
  const older = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', beforeSeq: 99, limit: 10, tools: true });
  assert.equal(older.images, undefined);
  assert.equal(await outcome(call(s.ctx, phone.images, { token: TOKEN, threadId: 'T', from: Number.NaN })), 'invalid');
});

test('the migration deletes registrations with no real APNs token, and records files of commands already waiting', async () => {
  const s = await setup();
  for (let i = 0; i < 40; i++) await s.ctx.db.insert('devices', { apnsToken: 'z'.repeat(512 * 1024) + i, environment: 'production', tokenName: 'iphone', tokenId: s.tokenId, updatedAt: i });
  await s.ctx.db.insert('devices', { apnsToken: apns(7), environment: 'production', tokenName: 'iphone', tokenId: s.tokenId, updatedAt: 99 });
  const photo = s.file('old-photo');
  const a = await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'x', images: [{ storageId: photo, url: 'u' }] }, state: 'pending', createdAt: Date.now() });
  const b = await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'y', images: [{ storageId: photo, url: 'u' }] }, state: 'pending', createdAt: Date.now() });
  await unmigrated(s);
  await migrate(s);
  assert.deepEqual(s.rows('devices').map((d) => d.apnsToken), [apns(7)]);
  // Finishing one of two messages made before the deploy leaves the photo for the other.
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: a });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: a, ok: true });
  assert.equal(s.hasFile(photo), true);
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: b });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: b, ok: true });
  assert.equal(s.hasFile(photo), false);
  // Only once.
  s.scheduled.length = 0;
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { runnerId: LAPTOP, name: 'laptop', version: 'v', startedAt: 'x', draining: false, threadCount: 1 } });
  assert.ok(!s.scheduled.some((x: any) => /limitsMigration/.test(x.fn)));
});

test("taking over other tokens' registrations still keeps a token to five", async () => {
  const s = await setup();
  // Each takeover proves it's the same install with the row's pushKey, and
  // goes to the token paired later (Daybreak 241).
  const pushKey = 'C'.repeat(43) + '=';
  for (let i = 0; i < 10; i++) await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(i), environment: 'production', pushKey });
  for (let i = 0; i < 10; i++) await call(s.ctx, phone.registerDevice, { token: OTHER_TOKEN, apnsToken: apns(i), environment: 'production', pushKey });
  assert.ok(s.rows('devices').filter((d) => d.tokenId === s.otherId).length <= 5);
});

test('a command taken and never finished expires too', async () => {
  const s = await setup();
  const commandId = await call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI });
  await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId });
  // Its lease lapses it long before (lapseCommands, or its timer).
  await later(15 * DAY, () => call(s.ctx, sync.lapseCommands, {}));
  assert.equal((await s.ctx.db.get(commandId))?.state, 'failed');
});

// ------------------------------------------------------------ third round (Codex review)

// Runs every scheduled call of `fn` until none is left, each under the read limit.
async function drain(s: S, name: string, fn: any): Promise<number> {
  let runs = 0;
  for (; runs < 500; runs++) {
    const i = s.scheduled.findIndex((x: any) => new RegExp(name).test(x.fn));
    if (i < 0) return runs;
    const [next] = s.scheduled.splice(i, 1) as { args: Record<string, unknown> }[];
    s.resetReads();
    await call(s.ctx, fn, next!.args);
    assert.ok(s.bytesRead() < READ_LIMIT, `${name} read ${s.bytesRead()}`);
  }
  throw new Error(`${name} never finished`);
}

test("taking over a big runner-key thread waits for its rows to go, and nobody writes under it meanwhile", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  for (let seq = 1; seq <= 600; seq++) await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'B', seq, role: 'assistant', text: `mac-mini ${seq} ` + 'b'.repeat(9_000), at: 'now' }] });
  const pic = await runnerUpload(s, 'mac-mini-pic');
  await call(s.ctx, sync.addReplyImage, { key: MINI_KEY, threadId: 'B', seq: 600, path: 'a.png', storageId: pic, mediaType: 'image/png' });
  await s.ctx.db.insert('eventBodies', { threadId: 'B', seq: 3, runnerId: MINI, text: 'tool output', at: Date.now() });
  const takeover = () => call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('B', LAPTOP)] });
  s.resetReads();
  const first = await takeover();
  assert.ok(s.bytesRead() < READ_LIMIT);
  assert.deepEqual(first.skipped, ['B'], 'waits');
  assert.equal((await s.ctx.db.query('threads').withIndex('by_threadId', (q: any) => q.eq('threadId', 'B')).unique()).runnerId, MINI, "still Mac mini's meanwhile");
  // Meanwhile: the owner's messages wait (skipped, sent again), Mac mini's go nowhere.
  const owner = await call(s.ctx, sync.appendMessages, { key: OWNER, messages: [1, 2, 601].map((seq) => ({ threadId: 'B', seq, role: 'user', text: `owner ${seq}`, at: 'now' })) });
  assert.deepEqual(owner.skipped, ['B:1', 'B:2', 'B:601']);
  await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'B', seq: 700, role: 'assistant', text: 'late mac-mini', at: 'now' }] });
  assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] })).skipped, ['B']);
  assert.ok((await drain(s, 'dropThreadRows', sync.dropThreadRows)) >= 1);
  assert.equal(s.rows('messages').filter((m) => m.threadId === 'B').length, 0);
  assert.equal(s.rows('eventBodies').length, 0);
  assert.equal(s.hasFile(pic), false);
  // Still Mac mini's to nobody until the owner's next write of it, which goes through.
  await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'B', seq: 800, role: 'assistant', text: 'later mac-mini', at: 'now' }] });
  assert.deepEqual((await takeover()).skipped, []);
  assert.equal(s.rows('threads').find((t) => t.threadId === 'B')!.runnerId, LAPTOP);
  assert.deepEqual((await call(s.ctx, sync.appendMessages, { key: OWNER, messages: [{ threadId: 'B', seq: 1, role: 'user', text: 'owner 1', at: 'now' }] })).skipped, []);
  assert.deepEqual(s.rows('messages').filter((m) => m.threadId === 'B').map((m) => m.text), ['owner 1']);
  assert.equal(s.rows('threadClears').length, 0);
});

test("a removed thread's id stays closed until its rows have gone, so a thread made under it starts clean", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('R', MINI)] });
  for (let seq = 1; seq <= 600; seq++) await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'R', seq, role: 'assistant', text: 'r'.repeat(9_000), at: 'now' }] });
  await call(s.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: ['R'] });
  assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('R', LAPTOP)] })).skipped, ['R']);
  await drain(s, 'dropThreadRows', sync.dropThreadRows);
  assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('R', LAPTOP)] })).skipped, []);
  assert.equal(s.rows('messages').filter((m) => m.threadId === 'R').length, 0);
});

// The clear's own timer (clearMachine.ts): a run of a thread's rows that
// threw, or was lost, left the id closed for good before it, and every
// write under the id was skipped from then on.
test("a removed thread's clear whose run threw starts again by itself, and the id opens", async () => {
  const s = await setup();
  const machinesModule = load('machines');
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('X', MINI)] });
  for (let seq = 1; seq <= 600; seq++) await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'X', seq, role: 'assistant', text: 'x'.repeat(9_000), at: 'now' }] });
  await call(s.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: ['X'] });
  // Its first run is lost (it threw: Convex doesn't run it again).
  s.scheduled.splice(s.scheduled.findIndex((x: any) => /dropThreadRows/.test(x.fn)), 1);
  assert.equal(s.rows('threadClears')[0].clearState.kind, 'clearing');
  assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('X', LAPTOP)] })).skipped, ['X'], 'closed');
  // Ten minutes on, the clear's timer starts its runs again.
  const timer = s.pendingTimers().find((t: any) => t.args.event === 'STALLED')!;
  assert.ok(timer, 'a timer is waiting');
  const realNow = Date.now;
  Date.now = () => timer.at + 1;
  try {
    await call(s.ctx, machinesModule.deliver, timer.args);
  } finally {
    Date.now = realNow;
  }
  s.timerRan(timer.id);
  assert.ok((await drain(s, 'dropThreadRows', sync.dropThreadRows)) >= 1);
  assert.equal(s.rows('threadClears').length, 0, 'the id opens');
  assert.equal(s.rows('messages').filter((m) => m.threadId === 'X').length, 0);
  assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('X', LAPTOP)] })).skipped, []);
  // And no timer is left behind.
  assert.deepEqual(s.pendingTimers().filter((t: any) => t.args.machine === 'clear'), []);
});

test('the backfill brings clears from before their machine over, and the sweep arms a stalled one', async () => {
  const s = await setup();
  const migrations = load('migrations');
  await s.ctx.db.insert('threadClears', { threadId: 'OLD1', runnerId: MINI, clearState: undefined });
  await s.ctx.db.insert('threadClears', { threadId: 'OLD2', runnerId: MINI, moving: true, done: true, clearState: undefined });
  while (!(await call(s.ctx, migrations.run, { name: 'clearState' })).done);
  const kinds = Object.fromEntries(s.rows('threadClears').map((c) => [c.threadId, c.clearState.kind]));
  assert.deepEqual(kinds, { OLD1: 'clearing', OLD2: 'awaitingOwner' });
  await call(s.ctx, sync.armClears, {});
  await call(s.ctx, sync.armClears, {});
  assert.deepEqual(s.pendingTimers().map((t: any) => t.args.event), ['STALLED'], 'armed once, for the clearing one');
  // Past a hundred armed ones that keep failing, a later one still gets its timer.
  // Past a page of them, a run reads one page and the next goes on from there.
  for (let i = 0; i < 301; i++) await s.ctx.db.insert('threadClears', { threadId: `MANY${i}`, runnerId: MINI, clearState: { kind: 'clearing', moving: false, retryAt: Date.now() }, clearStateTimers: [] });
  for (let i = 0; i < 4; i++) await call(s.ctx, sync.armClears, {});
  assert.equal(s.pendingTimers().length, 302, 'every clearing row armed');
});

// Codex's review: while the deploy's stepping stone has the clear machine
// off, a batch with one thread that needs a clear still goes through, the
// way it did before the machine, and the clear's row has its clearState
// (the release's schema needs it once the stone is done).
test('during the stepping stone a removal needing a clear goes through with the rest of its batch', async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stepping-'));
  try {
    const convex = path.join(import.meta.dirname, '../../../convex');
    // Beside runner/ as in the repo, as the backend shares some of its files.
    const root = path.join(top, 'convex');
    fs.mkdirSync(root);
    fs.symlinkSync(path.join(convex, '../runner'), path.join(top, 'runner'));
    for (const f of fs.readdirSync(convex)) if (f.endsWith('.ts')) fs.copyFileSync(path.join(convex, f), path.join(root, f));
    const stepping = path.join(root, 'stepping.ts');
    fs.writeFileSync(stepping, fs.readFileSync(stepping, 'utf8').replace('export const STEPPING: readonly string[] = [];', "export const STEPPING: readonly string[] = ['clearState'];"));
    const s = await setup(root);
    const syncAt = load('sync', root);
    await call(s.ctx, syncAt.upsertThreads, { key: MINI_KEY, threads: [thread('BIG', MINI), thread('SMALL', MINI)] });
    for (let seq = 1; seq <= 600; seq++) await call(s.ctx, syncAt.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'BIG', seq, role: 'assistant', text: 'b'.repeat(9_000), at: 'now' }] });
    await call(s.ctx, syncAt.removeThreads, { key: MINI_KEY, threadIds: ['BIG', 'SMALL'] });
    assert.deepEqual(s.rows('threads').map((t) => t.threadId), [], 'both removed');
    assert.equal(s.rows('threadClears')[0].clearState.kind, 'clearing');
    assert.ok((await drain(s, 'dropThreadRows', syncAt.dropThreadRows)) >= 1);
    assert.equal(s.rows('threadClears').length, 0, 'the id opens');
    assert.equal(s.rows('messages').filter((m) => m.threadId === 'BIG').length, 0);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test('removing many threads with big tool output together stays under the read limit', async () => {
  const s = await setup();
  const ids = Array.from({ length: 40 }, (_, i) => `E${i}`);
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: ids.map((id) => thread(id, MINI)) });
  for (const id of ids) await s.ctx.db.insert('eventBodies', { threadId: id, seq: 1, runnerId: MINI, text: 'x'.repeat(500 * 1024), at: Date.now() });
  s.resetReads();
  await call(s.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: ids });
  assert.ok(s.bytesRead() < READ_LIMIT, `remove read ${s.bytesRead()}`);
  await drain(s, 'dropThreadRows', sync.dropThreadRows);
  assert.equal(s.rows('eventBodies').length, 0);
});

test('before the migration, checking many photos shares one allowance for old commands', async () => {
  const s = await setup();
  await unmigrated(s);
  for (let i = 0; i < 3; i++) await s.ctx.db.insert('commands', { runnerId: MINI, kind: 'create', args: { text: 'w'.repeat(1000 * 1024) }, state: 'pending', createdAt: Date.now() });
  const photos = Array.from({ length: 6 }, (_, i) => ({ storageId: s.file(`p${i}`), url: 'u' }));
  const c = await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'x', images: photos }, state: 'pending', createdAt: Date.now() });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: c });
  s.resetReads();
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: c, ok: true });
  assert.ok(s.bytesRead() < READ_LIMIT, `finish read ${s.bytesRead()}`);
});

test('pruneFiles starts the migration itself when no Mac has heartbeated', async () => {
  const s = await setup();
  await unmigrated(s);
  await call(s.ctx, sync.pruneFiles, {});
  assert.ok(s.scheduled.some((x: any) => /limitsMigration/.test(x.fn)));
  await drain(s, 'limitsMigration', sync.limitsMigration);
  assert.ok(s.rows('backendMarks').some((m) => m.name === 'limits-2026-11-07-done'));
});

// A run that throws schedules nothing (Convex rolls it back), so before the
// fix the migration stopped there for good: pruneFiles returned early for
// ever and storageInUse stayed on its slow path (code review, 20 Nov 2026).
test('a migration run that throws partway is started again from where it got to, and finishes', async () => {
  const s = await setup();
  await unmigrated(s);
  for (let i = 0; i < 20; i++) await s.ctx.db.insert('shareImages', { threadId: 'O', seq: i, path: 'p'.repeat(20 * 1024), storageId: s.file(`f${i}`), mediaType: 'image/png' });
  await call(s.ctx, sync.pruneFiles, {});
  // Two runs go through (heldPictures, then shareImages' first page), then the third throws: nothing follows it.
  for (let runs = 0; runs < 2; runs++) {
    const i = s.scheduled.findIndex((x: any) => /limitsMigration/.test(x.fn));
    const [next] = s.scheduled.splice(i, 1) as { args: Record<string, unknown> }[];
    await call(s.ctx, sync.limitsMigration, next!.args);
  }
  const thrown = s.scheduled.findIndex((x: any) => /limitsMigration/.test(x.fn));
  assert.ok(thrown >= 0);
  const [failing] = s.scheduled.splice(thrown, 1) as { args: Record<string, unknown> }[];
  // Its first write throws (as a transient failure would), before anything else is written.
  const db = (s.ctx as any).db;
  const throwing = { ...s.ctx, db: new Proxy(db, { get: (t, p) => (p === 'patch' ? () => Promise.reject(new Error('boom')) : typeof t[p] === 'function' ? t[p].bind(t) : t[p]) }) };
  await assert.rejects(call(throwing, sync.limitsMigration, failing!.args), /boom/);
  assert.ok(!s.scheduled.some((x: any) => /limitsMigration/.test(x.fn)), 'nothing came after it');
  // Soon after, the cron and heartbeats leave it be: it may only be slow.
  await call(s.ctx, sync.pruneFiles, {});
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { runnerId: LAPTOP, name: 'laptop', version: 'v', startedAt: 'x', draining: false, threadCount: 1 } });
  assert.ok(!s.scheduled.some((x: any) => /limitsMigration/.test(x.fn)), 'not started twice');
  // Once it has stalled, the next cron run starts it again, past the pages already done.
  await later(11 * 60_000, () => call(s.ctx, sync.pruneFiles, {}));
  const restarted = s.scheduled.find((x: any) => /limitsMigration/.test(x.fn)) as { args: { step: number; cursor: string | null } };
  assert.ok(restarted, 'started again');
  assert.equal(restarted.args.step, 1, 'from the step it had got to');
  assert.notEqual(restarted.args.cursor, null, 'and the page, not the first');
  await later(11 * 60_000, () => drain(s, 'limitsMigration', sync.limitsMigration));
  assert.ok(s.rows('backendMarks').some((m) => m.name === 'limits-2026-11-07-done'));
  assert.ok(s.rows('shareImages').every((r) => r.path.length < 20 * 1024), 'every row was cut');
});

// A deployment updated while its migration was running (a mark from before
// restarts had no time), or one whose run threw before then: the old chain and
// the restart don't both carry on.
test('a migration started before restarts existed is started again once, and only one chain goes on', async () => {
  const s = await setup();
  await unmigrated(s);
  for (let i = 0; i < 20; i++) await s.ctx.db.insert('heldPictures', { threadId: 'O', seq: i, index: 0, storageId: s.file(`h${i}`), mediaType: 'image/png', at: Date.now() });
  await s.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await call(s.ctx, sync.pruneFiles, {});
  assert.equal(s.scheduled.filter((x: any) => /limitsMigration/.test(x.fn)).length, 1, 'started again');
  // The old chain's next run, still queued from before the update, finds it's been taken over and stops.
  await call(s.ctx, sync.limitsMigration, { step: 0, cursor: 'old-chain-cursor' });
  assert.equal(s.scheduled.filter((x: any) => /limitsMigration/.test(x.fn)).length, 1, 'the old chain ended');
  await drain(s, 'limitsMigration', sync.limitsMigration);
  assert.ok(s.rows('backendMarks').some((m) => m.name === 'limits-2026-11-07-done'));
});

test("a stalled migration's mark that isn't a position it wrote starts it from the beginning", async () => {
  for (const cursor of ['null', '{"step":99,"cursor":null}', '{}', 'not json', '{"step":1,"cursor":5}']) {
    const s = await setup();
    await unmigrated(s);
    await s.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07', at: 1, cursor });
    await call(s.ctx, sync.heartbeat, { key: OWNER, runner: { runnerId: LAPTOP, name: 'laptop', version: 'v', startedAt: 'x', draining: false, threadCount: 1 } });
    const started = s.scheduled.find((x: any) => /limitsMigration/.test(x.fn)) as { args: unknown };
    assert.deepEqual(started?.args, { step: 0, cursor: null }, cursor);
    await drain(s, 'limitsMigration', sync.limitsMigration);
    assert.ok(s.rows('backendMarks').some((m) => m.name === 'limits-2026-11-07-done'), cursor);
  }
});

test('the migration gets past an old command whose image names no stored file', async () => {
  const s = await setup();
  await unmigrated(s);
  await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'x', images: [{ storageId: 'not:a-file', url: 'u' }, { storageId: 42 }] }, state: 'pending', createdAt: Date.now() });
  const real = s.file('real-photo');
  const c = await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'y', images: [{ storageId: real, url: 'u' }] }, state: 'pending', createdAt: Date.now() });
  await migrate(s);
  assert.deepEqual(s.rows('commandFiles').map((f) => [f.storageId, f.commandId]), [[real, c]]);
});

test('before the migration, a photo two old commands share stays until both are done', async () => {
  const s = await setup();
  await unmigrated(s);
  const photo = s.file('old-photo');
  const a = await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'x', images: [{ storageId: photo, url: 'u' }] }, state: 'pending', createdAt: Date.now() });
  await s.ctx.db.insert('commands', { runnerId: LAPTOP, kind: 'create', args: { text: 'y', images: [{ storageId: photo, url: 'u' }] }, state: 'pending', createdAt: Date.now() });
  await call(s.ctx, sync.takeCommand, { key: OWNER, commandId: a });
  await call(s.ctx, sync.finishCommand, { key: OWNER, commandId: a, ok: true });
  assert.equal(s.hasFile(photo), true);
});

test('clearing threads before the migration charges for big old rows its checks read', async () => {
  const s = await setup();
  await unmigrated(s);
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('O', LAPTOP), thread('P', LAPTOP)] });
  for (let i = 0; i < 20; i++) {
    const f = s.file(`f${i}`);
    await s.ctx.db.insert('shareImages', { threadId: 'O', seq: i, path: 'p', storageId: f, mediaType: 'image/png' });
    await s.ctx.db.insert('replyImages', { threadId: 'P', seq: i, path: 'p', storageId: f, mediaType: 'm'.repeat(900 * 1024) });
  }
  s.resetReads();
  await call(s.ctx, sync.removeThreads, { key: OWNER, threadIds: ['O'] });
  assert.ok(s.bytesRead() < READ_LIMIT, `remove read ${s.bytesRead()}`);
  await drain(s, 'dropThreadRows', sync.dropThreadRows);
  assert.equal(s.rows('shareImages').length, 0);
  // Forty threads with one big old row each, removed together.
  const s2 = await setup();
  await unmigrated(s2);
  const ids = Array.from({ length: 40 }, (_, i) => `T${i}`);
  await call(s2.ctx, sync.upsertThreads, { key: OWNER, threads: ids.map((id) => thread(id, LAPTOP)) });
  for (const id of ids) await s2.ctx.db.insert('heldPictures', { threadId: id, seq: 1, index: 0, storageId: s2.file(`h${id}`), mediaType: 'x'.repeat(512 * 1024), at: Date.now() });
  s2.resetReads();
  await call(s2.ctx, sync.removeThreads, { key: OWNER, threadIds: ids });
  assert.ok(s2.bytesRead() < READ_LIMIT, `remove read ${s2.bytesRead()}`);
  await drain(s2, 'dropThreadRows', sync.dropThreadRows);
  assert.equal(s2.rows('heldPictures').length, 0);
});

test('a text page past big tool rows stops at a few MB and says there is more', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T', LAPTOP)] });
  await s.ctx.db.insert('messages', { threadId: 'T', seq: 1, role: 'assistant', text: 'old text', at: 'now' });
  for (let seq = 2; seq <= 1801; seq++) await s.ctx.db.insert('messages', { threadId: 'T', seq, role: 'tool', text: 't'.repeat(10_000), at: 'now' });
  s.resetReads();
  const page = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', limit: 1 });
  assert.ok(s.bytesRead() < 10 * 1024 * 1024, `read ${s.bytesRead()}`);
  assert.equal(page.hasMore, true);
  for (let seq = 2000; seq <= 4000; seq++) await s.ctx.db.insert('messages', { threadId: 'T', seq, role: 'assistant', text: 'a'.repeat(10_000), at: 'now' });
  await s.ctx.db.patch(s.rows('threads').find((t) => t.threadId === 'T')!._id, { share: { access: 'link', slug: 'bigpage' } });
  s.resetReads();
  const shared = await call(s.ctx, share.view, { slug: 'bigpage', limit: 2000 });
  assert.ok(s.bytesRead() < 10 * 1024 * 1024, `share read ${s.bytesRead()}`);
  assert.equal(shared.hasMore, true);
  s.resetReads();
  const big = await call(s.ctx, phone.messages, { token: TOKEN, threadId: 'T', limit: 2000, tools: true });
  assert.ok(s.bytesRead() < 10 * 1024 * 1024, `read ${s.bytesRead()}`);
  assert.equal(big.hasMore, true);
});

test("removing a runner key's thread gives back exactly the message bytes it was charged", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('KEEP', MINI), thread('SCRATCH', MINI)] });
  await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'KEEP', seq: 1, role: 'assistant', text: 'k', at: 'now' }] });
  const used = () => s.rows('runnerStorage').find((r) => r.runnerId === MINI)!.messageBytes;
  const base = used();
  for (let seq = 1; seq <= 200; seq++) await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'SCRATCH', seq, role: 'assistant', text: 's', at: 'now' }] });
  await call(s.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: ['SCRATCH'] });
  assert.equal(used(), base);
});

test('the migration trims a legacy flood of real-looking registrations to five a token', async () => {
  const s = await setup();
  for (let i = 0; i < 300; i++) await s.ctx.db.insert('devices', { apnsToken: apns(i), environment: 'production', tokenName: 'iphone', tokenId: s.tokenId, updatedAt: i });
  for (let i = 0; i < 300; i++) await s.ctx.db.insert('devices', { apnsToken: apns(5000 + i), environment: 'production', tokenName: 'old', updatedAt: i });
  await unmigrated(s);
  await migrate(s);
  const left = s.rows('devices');
  assert.equal(left.length, 5);
  assert.ok(left.some((d) => d.apnsToken === apns(299)), 'the newest stay');
});

test('past the picture cap a page gets the newest pictures', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T', LAPTOP)] });
  for (let seq = 1; seq <= 400; seq++) await s.ctx.db.insert('replyImages', { threadId: 'T', seq, path: `r${seq}`, storageId: s.file(`r${seq}`), mediaType: 'image/png' });
  const pics = await call(s.ctx, phone.images, { token: TOKEN, threadId: 'T', from: 0 });
  assert.equal(pics.length, 300);
  assert.equal(pics.at(-1).seq, 400);
});

// ------------------------------------------------------------ fourth round (Codex review)

test('removing a thread while a takeover waits opens its id once the rows have gone', async () => {
  for (const when of ['before the rows have gone', 'after']) {
    const s = await setup();
    await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
    for (let seq = 1; seq <= 600; seq++) await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'B', seq, role: 'assistant', text: 'b'.repeat(9_000), at: 'now' }] });
    assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('B', LAPTOP)] })).skipped, ['B']);
    if (when === 'after') await drain(s, 'dropThreadRows', sync.dropThreadRows);
    await call(s.ctx, sync.removeThreads, { key: OWNER, threadIds: ['B'] });
    await drain(s, 'dropThreadRows', sync.dropThreadRows);
    assert.equal(s.rows('threadClears').length, 0, when);
    assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('B', LAPTOP)] })).skipped, [], when);
    assert.equal(s.rows('messages').filter((m) => m.threadId === 'B').length, 0);
  }
});

test("under a closed id the owner hears to try again, its picture is answered later, and a runner key isn't told to retry", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  for (let seq = 1; seq <= 600; seq++) await call(s.ctx, sync.appendMessages, { key: MINI_KEY, messages: [{ threadId: 'B', seq, role: 'assistant', text: 'b'.repeat(9_000), at: 'now' }] });
  assert.deepEqual((await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('B', LAPTOP)] })).closed, ['B']);
  const m = await call(s.ctx, sync.appendMessages, { key: OWNER, messages: [{ threadId: 'B', seq: 601, role: 'user', text: 'x', at: 'now' }] });
  assert.deepEqual(m.closed, ['B']);
  const b = await call(s.ctx, sync.appendBodies, { key: OWNER, bodies: [{ threadId: 'B', seq: 601, text: 'x' }] });
  assert.deepEqual(b.closed, ['B']);
  // Old pictures on their way out don't count as sent.
  await s.ctx.db.insert('replyImages', { threadId: 'B', seq: 1, path: 'old.png', storageId: s.file('old'), mediaType: 'image/png' });
  assert.deepEqual(await call(s.ctx, sync.replyImages, { key: OWNER, threadId: 'B' }), []);
  assert.deepEqual(await call(s.ctx, sync.shareImages, { key: OWNER, threadId: 'B' }), []);
  const pic = s.file('owner-pic');
  assert.deepEqual(await call(s.ctx, sync.addReplyImage, { key: OWNER, threadId: 'B', seq: 601, path: 'a.png', storageId: pic, mediaType: 'image/png' }), { later: true });
  assert.equal(s.hasFile(pic), false, 'its upload goes; the runner uploads again');
  assert.equal((await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] })).closed, undefined);
});

test('before the migration, checks past the old-command allowance read no more commands', async () => {
  const s = await setup();
  await unmigrated(s);
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('O', LAPTOP)] });
  await s.ctx.db.insert('commands', { runnerId: MINI, kind: 'create', args: { text: 'w'.repeat(900 * 1024) }, state: 'pending', createdAt: Date.now() });
  for (let i = 0; i < 30; i++) await s.ctx.db.insert('shareImages', { threadId: 'O', seq: i, path: `p${i}`, storageId: s.file(`f${i}`), mediaType: 'image/png' });
  s.resetReads();
  await call(s.ctx, sync.dropShareImages, { key: OWNER, threadId: 'O' });
  assert.ok(s.bytesRead() < READ_LIMIT, `read ${s.bytesRead()}`);
});

// API 91: a following runner's failed update reaches the main key only, cut
// to fit, and a heartbeat without it clears it (fix-update.ts).
test('a runner key\'s updateFailed is cut to fit, read by the main key only, and gone once it stops sending it', async () => {
  const s = await setup();
  const runner = { runnerId: MINI, name: 'mac-mini', version: 'v', startedAt: '2026-11-19T00:00:00Z', draining: false, threadCount: 1 };
  const updateFailed = { kind: 'build' as const, commit: 'a'.repeat(40), subject: 's', error: 'x'.repeat(10_000), logFile: '/tmp/update.log' };
  await call(s.ctx, sync.heartbeat, { key: MINI_KEY, runner: { ...runner, updateFailed } });
  const rows = (await call(s.ctx, sync.otherRunnersList, { key: OWNER, runnerId: LAPTOP })) as { runnerId: string; updateFailed?: typeof updateFailed }[];
  const mini = rows.find((r) => r.runnerId === MINI);
  assert.equal(mini?.updateFailed?.commit, updateFailed.commit);
  assert.ok(Buffer.byteLength(mini!.updateFailed!.error) <= 2400);
  assert.notEqual(await outcome(call(s.ctx, sync.otherRunnersList, { key: MINI_KEY, runnerId: MINI })), 'ok');
  await call(s.ctx, sync.heartbeat, { key: MINI_KEY, runner });
  const after = (await call(s.ctx, sync.otherRunnersList, { key: OWNER, runnerId: LAPTOP })) as { runnerId: string; updateFailed?: unknown }[];
  assert.equal(after.find((r) => r.runnerId === MINI)?.updateFailed, undefined);
});

// The runner screens experiment (API 132, 133) is taken out: an older
// runner's heartbeat with a screen still lands, but it isn't kept or listed,
// and another runner's screen can't be asked for.
test("an older runner's screen in its heartbeat is taken and dropped, and screen calls are refused", async () => {
  const s = await setup();
  const runner = { runnerId: MINI, name: 'mac-mini', version: 'v', startedAt: '2026-11-19T00:00:00Z', draining: false, threadCount: 1 };
  assert.equal(await outcome(call(s.ctx, sync.heartbeat, { key: MINI_KEY, runner: { ...runner, screen: { state: 'on', host: 'mac-mini.example.ts.net', port: 6901 } } })), 'ok');
  const others = (await call(s.ctx, sync.otherRunnersList, { key: OWNER, runnerId: LAPTOP })) as { runnerId: string; screen?: unknown }[];
  const listed = (await call(s.ctx, sync.runnersList, { key: OWNER })) as { runnerId: string; screen?: unknown }[];
  assert.ok(others.some((r) => r.runnerId === MINI) && listed.some((r) => r.runnerId === MINI));
  assert.equal(others.find((r) => r.runnerId === MINI)?.screen, undefined);
  assert.equal(listed.find((r) => r.runnerId === MINI)?.screen, undefined);
  assert.equal((s.rows('runners') as unknown as { runnerId: string; screen?: unknown }[]).find((r) => r.runnerId === MINI)?.screen, undefined);
  const { commandArgs } = relay as { commandArgs: (kind: string, a: unknown) => Record<string, unknown> };
  for (const method of ['screen.set', 'screen.token']) assert.throws(() => commandArgs('call', { method, params: {} }), /can be asked of another runner/, method);
});

test('an F-Droid phone registers its UnifiedPush endpoint and keys (API 93), and only a public https one', async () => {
  const s = await setup();
  const p256dh = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const auth = 'BTBZMqHH6r4Tts7J_aSIgg';
  const endpoint = 'https://ntfy.sh/upAbCdEf123?up=1';
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: endpoint, environment: 'production', platform: 'webpush', webPush: { p256dh, auth }, pushKey: 'A'.repeat(43) + '=' });
  const targets = await call(s.ctx, devices.targets, {});
  assert.deepEqual(targets.map((t: any) => [t.apnsToken, t.platform, t.webPush]), [[endpoint, 'webpush', { p256dh, auth }]]);
  // Its notification setting is keyed on the endpoint, as an Apple token's is.
  await call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: endpoint, notify: 'always' });
  assert.equal(s.rows('devices')[0].notify, 'always');
  const reg = (apnsToken: string, webPush?: unknown, platform = 'webpush') => outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken, environment: 'production', platform, ...(webPush ? { webPush } : {}) }));
  for (const bad of ['http://ntfy.sh/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://localhost:8080/x', 'https://[::1]/x', 'https://10.0.0.5/up', 'https://u:p@ntfy.sh/x', 'https://ntfy.sh/' + 'x'.repeat(1100)]) {
    assert.equal(await reg(bad, { p256dh, auth }), 'invalid', bad);
  }
  // Keys have to be there and the right size, and only with "webpush".
  assert.equal(await reg(endpoint), 'invalid');
  assert.equal(await reg(endpoint, { p256dh: p256dh.slice(1), auth }), 'invalid');
  assert.equal(await reg(endpoint, { p256dh, auth: auth + 'A' }), 'invalid');
  assert.equal(await reg('fXyZ1234567890abcdef:APA91bHexample_token-with-dashes_0123456789abcdefghij', { p256dh, auth }, 'android'), 'invalid');
});

test('a phone with a thread open gets no push for that thread, and a late clear for another thread leaves it be', async () => {
  const s = await setup();
  const tok = 'fXyZ1234567890abcdef:APA91bHexample_token-with-dashes_0123456789abcdefghij';
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', platform: 'android' });
  const to = async (about: string) => ((await call(s.ctx, devices.targets, { about })) as { apnsToken: string }[]).length;
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: tok, threadId: 'A', open: true });
  assert.equal(await to('A'), 0);
  assert.equal(await to('B'), 1);
  // Opened B, then the clear for A arrived late: B still counts.
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: tok, threadId: 'B', open: true });
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: tok, threadId: 'A', open: false });
  assert.equal(await to('B'), 0);
  assert.equal(await to('A'), 1);
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: tok, threadId: 'B', open: false });
  assert.equal(await to('B'), 1);
  // A phone that never registered for notifications: nothing to hold back, no error.
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: 'unknown', threadId: 'B', open: true });
});

test('phone:webPushKey makes one VAPID key for the deployment and hands every phone the same public half', async () => {
  const s = await setup();
  const actx = {
    runQuery: (fn: unknown, args: any) => {
      const name = String(fn);
      if (name.endsWith('phone.phoneTokenOk')) return call(s.ctx, phone.phoneTokenOk, args);
      if (name.endsWith('devices.vapidKey')) return call(s.ctx, devices.vapidKey, args);
      throw new Error(`not faked: ${name}`);
    },
    runMutation: (fn: unknown, args: any) => {
      if (String(fn).endsWith('devices.putVapidKey')) return call(s.ctx, devices.putVapidKey, args);
      throw new Error(`not faked: ${String(fn)}`);
    },
  };
  const one = await call(actx, phone.webPushKey, { token: TOKEN });
  const two = await call(actx, phone.webPushKey, { token: TOKEN });
  assert.match(one.vapid, /^[A-Za-z0-9_-]{87}$/);
  assert.equal(Buffer.from(one.vapid, 'base64url')[0], 4);
  assert.equal(two.vapid, one.vapid);
  assert.equal(s.rows('webPushVapid').length, 1);
  // The public half matches the saved private key.
  const row = s.rows('webPushVapid')[0];
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(row.x, 'base64url'), Buffer.from(row.y, 'base64url')]).toString('base64url');
  assert.equal(pub, one.vapid);
  // A bad token gets nothing.
  assert.notEqual(await outcome(call(actx, phone.webPushKey, { token: 'nope' })), 'ok');
});

test("limitsMigration keeps Android phones' Firebase and UnifiedPush rows, which aren't hex", async () => {
  const s = await setup();
  await unmigrated(s);
  const firebase = 'fXyZ1234567890abcdef:APA91bHexample_token-with-dashes_0123456789abcdefghij';
  const endpoint = 'https://ntfy.sh/upAbCdEf123?up=1';
  await s.ctx.db.insert('devices', { apnsToken: firebase, environment: 'production', tokenName: 'pixel', tokenId: s.tokenId, updatedAt: 1, platform: 'android' });
  await s.ctx.db.insert('devices', { apnsToken: endpoint, environment: 'production', tokenName: 'pixel', tokenId: s.tokenId, updatedAt: 2, platform: 'webpush', webPush: { p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22) } });
  // Junk of each kind still goes.
  await s.ctx.db.insert('devices', { apnsToken: 'https://127.0.0.1/x', environment: 'production', tokenName: 'pixel', tokenId: s.tokenId, updatedAt: 3, platform: 'webpush' });
  await s.ctx.db.insert('devices', { apnsToken: 'has spaces', environment: 'production', tokenName: 'pixel', tokenId: s.tokenId, updatedAt: 4, platform: 'android' });
  await migrate(s);
  assert.deepEqual(s.rows('devices').map((d) => d.apnsToken).sort(), [endpoint, firebase].sort());
});

// ---------------------------------------------------------------- Daybreak 230
// A runner key filled to its thread cap (3,000 rows of 8 KB, about 24 MB,
// more than Convex's 16 MiB a call), each thread with a message of its own
// and shared by link: rows put straight in, as the caps let a runner key
// build them up one write at a time.
const FULL_THREADS = 3_000;
async function fillThreads(s: S) {
  const big = 'p'.repeat(7_400);
  for (let i = 0; i < FULL_THREADS; i++) {
    const threadId = `full-${String(i).padStart(4, '0')}`;
    await s.ctx.db.insert('threads', { ...thread(threadId, MINI), preview: big, share: { access: 'link', slug: `slug${i}` } });
    await s.ctx.db.insert('messages', { threadId, seq: 1, role: 'assistant', text: 'm'.repeat(11_000), at: 'now', runnerId: MINI });
  }
  await s.ctx.db.insert('viewCounts', { runnerId: MINI, hibernating: 0, den: 0, inbox: FULL_THREADS, overflow: 0, total: FULL_THREADS });
}
// What one call may read here: well under Convex's 16 MiB.
const PAGE_BUDGET = 8 * 1024 * 1024;

test("Daybreak 230: every runner-wide list of a runner key's full allocation completes through bounded pages", async () => {
  const s = await setup();
  await fillThreads(s);
  const all = new Set(s.rows('threads').map((t) => t.threadId as string));
  for (const fn of ['threadsOf', 'messageHeads', 'sharedThreads'] as const) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      s.resetReads();
      const r = (await call(s.ctx, sync[fn], { key: MINI_KEY, runnerId: MINI, cursor })) as { page: (string | { threadId: string })[]; cursor: string; done: boolean };
      assert.ok(s.bytesRead() < PAGE_BUDGET, `${fn} page ${pages} read ${s.bytesRead()}`);
      for (const x of r.page) seen.add(typeof x === 'string' ? x : x.threadId);
      pages++;
      assert.ok(pages <= 100, `${fn} took too many pages`);
      if (r.done) break;
      cursor = r.cursor;
    }
    assert.deepEqual([...seen].sort(), [...all].sort(), `${fn} listed every thread`);
  }
  // A runner from before pages (no cursor) is refused once its list is
  // past the legacy budget, after reading no more than that.
  for (const fn of ['threadsOf', 'messageHeads', 'sharedThreads'] as const) {
    s.resetReads();
    assert.equal(await outcome(call(s.ctx, sync[fn], { key: MINI_KEY, runnerId: MINI })), 'badArgs', fn);
    assert.ok(s.bytesRead() < 9 * 1024 * 1024, `legacy ${fn} read ${s.bytesRead()}`);
  }
  // The main key's own list is read whole, as before.
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('own-1', LAPTOP)] });
  assert.deepEqual((await call(s.ctx, sync.threadsOf, { key: OWNER, runnerId: LAPTOP })).map((t: { threadId: string }) => t.threadId), ['own-1']);
});

test('Daybreak 230: prune of a full runner key goes in bounded batches and finishes', async () => {
  const s = await setup();
  await fillThreads(s);
  const ids = s.rows('threads').map((t) => t.threadId as string);
  const keep = ids.filter((_, i) => i % 3 === 0);
  // A runner from before pages: one bounded batch, its count.
  s.resetReads();
  const first = await call(s.ctx, sync.prune, { key: MINI_KEY, runnerId: MINI, keep });
  assert.equal(typeof first, 'number');
  assert.ok(first > 0 && first <= 25, `legacy prune dropped ${first}`);
  assert.ok(s.bytesRead() < PAGE_BUDGET, `legacy prune read ${s.bytesRead()}`);
  let cursor: string | null = null;
  let calls = 0;
  for (;;) {
    s.resetReads();
    const r = (await call(s.ctx, sync.prune, { key: MINI_KEY, runnerId: MINI, keep, cursor })) as { removed: number; cursor: string | null; done: boolean };
    assert.ok(s.bytesRead() < PAGE_BUDGET, `prune call ${calls} read ${s.bytesRead()}`);
    assert.ok(r.removed <= 25);
    calls++;
    assert.ok(calls <= 200, 'prune never finished');
    if (r.done) break;
    cursor = r.cursor;
  }
  assert.deepEqual(s.rows('threads').map((t) => t.threadId).sort(), [...keep].sort());
  // Each drop kept the counts (moveView), with nothing read whole to recount.
  const vc = s.rows('viewCounts').find((r) => r.runnerId === MINI)!;
  assert.equal(vc.total, keep.length);
  assert.equal(vc.inbox, keep.length);
  assert.equal(s.rows('threadGone').length, ids.length - keep.length);
});

test('Daybreak 230: repeated list and prune calls each stay inside the per-call budget', async () => {
  const s = await setup();
  await fillThreads(s);
  const keep = s.rows('threads').map((t) => t.threadId as string);
  let total = 0;
  for (let i = 0; i < 20; i++) {
    for (const fn of ['threadsOf', 'messageHeads', 'sharedThreads'] as const) {
      s.resetReads();
      await outcome(call(s.ctx, sync[fn], { key: MINI_KEY, runnerId: MINI }));
      assert.ok(s.bytesRead() < 9 * 1024 * 1024, `legacy ${fn} read ${s.bytesRead()}`);
      total += s.bytesRead();
      s.resetReads();
      await call(s.ctx, sync[fn], { key: MINI_KEY, runnerId: MINI, cursor: null });
      assert.ok(s.bytesRead() < PAGE_BUDGET, `${fn} read ${s.bytesRead()}`);
      total += s.bytesRead();
    }
    s.resetReads();
    await call(s.ctx, sync.prune, { key: MINI_KEY, runnerId: MINI, keep, cursor: null });
    assert.ok(s.bytesRead() < PAGE_BUDGET, `prune read ${s.bytesRead()}`);
    total += s.bytesRead();
  }
  // 140 calls, none near the limit, so none of them a whole-allocation read.
  assert.ok(total < 140 * PAGE_BUDGET);
  assert.equal(s.rows('threads').length, FULL_THREADS, 'kept rows stay');
});

// ---------------------------------------------------------------- Daybreak 231
const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, number: 1, projectId: 'p1', type: 'task', title: 'T', state: 'todo', threadIds: [], order: 1, by: 'agent', rev: 1, createdAt: 'now', updatedAt: 'now', ...extra });
const tid = (i: number) => `t_${String(i).padStart(8, '0')}`;
const taskCounts = (s: S, runnerId = MINI) => {
  const row = s.rows('runnerStorage').find((r) => r.runnerId === runnerId);
  return { rows: row?.taskRows, bytes: row?.taskBytes };
};
const storedTaskBytes = (s: S, runnerId = MINI) =>
  s
    .rows('projectTasks')
    .filter((t) => t.runnerId === runnerId)
    .reduce((n, { _id, _creationTime, runnerId: _r, changedMs: _c, ...t }) => n + Buffer.byteLength(JSON.stringify(t)), 0);

test('Daybreak 231: a runner key can keep only so many project tasks, in rows and bytes, refused per task', async () => {
  const s = await setup();
  const put = (tasks: { task: object; baseRev?: number }[]) => call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks });
  // Rows from before the counts are counted the first time.
  for (let i = 0; i < 3_990; i++) await s.ctx.db.insert('projectTasks', { runnerId: MINI, ...task(tid(i)) });
  const res = (await put(Array.from({ length: 50 }, (_, i) => ({ task: task(tid(10_000 + i)) })))) as { id: string; rev?: number; full?: boolean }[];
  assert.equal(res.filter((r) => r.rev === 1).length, 10);
  assert.equal(res.filter((r) => r.full).length, 40);
  assert.equal(s.rows('projectTasks').length, 4_000);
  assert.deepEqual(taskCounts(s), { rows: 4_000, bytes: storedTaskBytes(s) });
  // More batches add nothing.
  for (let b = 0; b < 3; b++) assert.ok(((await put([{ task: task(tid(20_000 + b)) }])) as { full?: boolean }[])[0]!.full);
  assert.equal(s.rows('projectTasks').length, 4_000);
  // A change to one it has still goes in.
  const [changed] = (await put([{ task: task(tid(0), { title: 'Renamed' }), baseRev: 1 }])) as { rev?: number }[];
  assert.equal(changed!.rev, 2);
  assert.deepEqual(taskCounts(s), { rows: 4_000, bytes: storedTaskBytes(s) });
  // A batch with a bad task writes nothing at all.
  const before = s.rows('projectTasks').length;
  assert.equal(await outcome(put([{ task: task(tid(0), { title: 'X' }), baseRev: 2 }, { task: task('bad id') }])), 'badArgs');
  assert.equal(s.rows('projectTasks').length, before);
  assert.equal(s.rows('projectTasks').find((t) => t.id === tid(0))!.title, 'Renamed');
});

test('deleteProjectTasks removes tasks for good with their activity, keeps the counts right, and only for its own runner', async () => {
  const s = await setup();
  const note = (taskId: string, n: number) => ({ id: `a_${taskId}_${n}`, taskId, kind: 'comment', body: 'A note', by: 'you', createdAt: new Date().toISOString() });
  const ids = [tid(1), tid(2), tid(3)];
  await call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks: ids.map((id) => ({ task: task(id), activity: [note(id, 1), note(id, 2)] })) });
  assert.equal(s.rows('taskActivity').length, 6);
  const activityBefore = s.rows('runnerStorage').find((r) => r.runnerId === MINI)!.taskActivityBytes as number;
  // Another runner's key can't reach them.
  assert.notEqual(await outcome(call(s.ctx, sync.deleteProjectTasks, { key: MINI_KEY, runnerId: LAPTOP, ids: [tid(1)] })), 'ok');
  // One it never had counts as gone too, so a retry ends the same way.
  const gone = await call(s.ctx, sync.deleteProjectTasks, { key: MINI_KEY, runnerId: MINI, ids: [tid(1), tid(2), tid(99)] });
  assert.deepEqual(gone, [tid(1), tid(2), tid(99)]);
  assert.deepEqual(s.rows('projectTasks').filter((t) => t.runnerId === MINI).map((t) => t.id), [tid(3)]);
  assert.deepEqual(s.rows('taskActivity').map((a) => a.taskId), [tid(3), tid(3)]);
  assert.deepEqual(taskCounts(s), { rows: 1, bytes: storedTaskBytes(s) });
  const activityAfter = s.rows('runnerStorage').find((r) => r.runnerId === MINI)!.taskActivityBytes as number;
  assert.ok(activityAfter < activityBefore && activityAfter > 0, `${activityBefore} -> ${activityAfter}`);
  await call(s.ctx, sync.deleteProjectTasks, { key: MINI_KEY, runnerId: MINI, ids: [tid(1)] });
  assert.deepEqual(taskCounts(s), { rows: 1, bytes: storedTaskBytes(s) });
});

test('Daybreak 231: bytes are capped too, and growing, shrinking and the phone keep the count right', async () => {
  const s = await setup();
  const put = (tasks: { task: object; baseRev?: number }[]) => call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks });
  const opts = Array.from({ length: 8 }, () => ({ label: 'l'.repeat(240), does: 'd'.repeat(1000) }));
  const fat = (id: string, extra: Record<string, unknown> = {}) => task(id, { details: 'é'.repeat(2000), answer: 'é'.repeat(2000), options: opts, ...extra });
  let accepted = 0;
  for (let b = 0; b < 20; b++) {
    const res = (await put(Array.from({ length: 50 }, (_, i) => ({ task: fat(tid(b * 50 + i)) })))) as { rev?: number; full?: boolean }[];
    accepted += res.filter((r) => r.rev).length;
    if (res.some((r) => r.full)) break;
  }
  // Topped up with small ones until even one of those doesn't fit.
  for (let i = 0; i < 1_000; i++) {
    const [r] = (await put([{ task: task(tid(50_000 + i)) }])) as { rev?: number; full?: boolean }[];
    if (r!.full) break;
    accepted++;
  }
  const counts = taskCounts(s);
  assert.ok(counts.bytes! <= 4 * 1024 * 1024 && counts.bytes! > 4 * 1024 * 1024 - 1024, `kept ${counts.bytes} bytes`);
  assert.equal(counts.rows, accepted);
  assert.equal(counts.bytes, storedTaskBytes(s));
  // Full: a small new one waits until there's room.
  const small = task(tid(90_000));
  assert.ok(((await put([{ task: small }])) as { full?: boolean }[])[0]!.full);
  // Growing one past the budget is refused and leaves it as it was.
  const smallOne = s.rows('projectTasks').find((t) => t.id === tid(50_000))!;
  assert.ok(((await put([{ task: fat(tid(50_000)), baseRev: smallOne.rev as number }])) as { full?: boolean }[])[0]!.full);
  assert.equal(s.rows('projectTasks').find((t) => t.id === tid(50_000))!.details, undefined);
  // Shrinking one gives its bytes back.
  const lastRev = s.rows('projectTasks').find((t) => t.id === tid(1))!.rev as number;
  assert.equal(((await put([{ task: task(tid(1)), baseRev: lastRev }])) as { rev?: number }[])[0]!.rev, lastRev + 1);
  assert.equal(taskCounts(s).bytes, storedTaskBytes(s));
  assert.equal(((await put([{ task: small }])) as { rev?: number }[])[0]!.rev, 1);
  assert.deepEqual(taskCounts(s), { rows: accepted + 1, bytes: storedTaskBytes(s) });
  // The phone's writes (Mike's own) are counted, never refused.
  const phoneToken = TOKEN;
  await s.ctx.db.insert('projects', { runnerId: MINI, id: 'p1', title: 'P', updatedAt: 'now' } as never);
  const made = await call(s.ctx, phone.createTask, { token: phoneToken, runnerId: MINI, projectId: 'p1', title: 'From the phone' });
  const madeRow = s.rows('projectTasks').find((t) => t.id === made.id)!;
  await call(s.ctx, phone.setTaskState, { token: phoneToken, runnerId: MINI, taskId: made.id, rev: madeRow.rev, state: 'done' });
  assert.deepEqual(taskCounts(s), { rows: accepted + 2, bytes: storedTaskBytes(s) });
});

test("Daybreak 231: every task field is bounded, a task in all too", async () => {
  const s = await setup();
  const put = (t: object) => outcome(call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks: [{ task: t }] }));
  const long = 'x'.repeat(5_000);
  for (const extra of [{ projectId: long }, { projectId: '' }, { threadIds: [long] }, { owner: { kind: 'person', name: long } }, { parentId: long }, { due: long }, { createdAt: long }, { updatedAt: long }, { closedAt: long }, { order: Infinity }, { number: 1e20 }, { rev: 2 ** 60 }]) {
    assert.equal(await put(task(tid(1), extra)), 'badArgs', JSON.stringify(Object.keys(extra)));
  }
  const opts = Array.from({ length: 8 }, () => ({ label: '漢'.repeat(240), does: '漢'.repeat(1000) }));
  assert.equal(await put(task(tid(1), { details: '漢'.repeat(2000), answer: '漢'.repeat(2000), options: opts })), 'badArgs', 'a task over its whole-row bytes');
  assert.equal(await put(task(tid(1), { details: 'ok', threadIds: ['abc'], parentId: tid(2), due: '2026-12-05' })), 'ok');
  assert.equal(s.rows('projectTasks').length, 1);
});

test("Daybreak 231: purging a runner takes its project tasks and their counts", async () => {
  const s = await setup();
  for (let b = 0; b < 4; b++) await call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks: Array.from({ length: 50 }, (_, i) => ({ task: task(tid(b * 50 + i)) })) });
  await call(s.ctx, sync.putProjectTasks, { key: OWNER, runnerId: LAPTOP, tasks: [{ task: task(tid(9)) }] });
  assert.equal(taskCounts(s).rows, 200);
  // A scrub of the table (scrub-stored.mjs) keeps the count of bytes right.
  await call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks: [{ task: task(tid(0), { details: `key sk-${'a1'.repeat(40)}` }), baseRev: 1 }] });
  const scrub = await call(s.ctx, sync.scrubStoredBatch, { key: OWNER, table: 'projectTasks', cursor: null, apply: true, limit: 500 });
  assert.equal(scrub.changed.length, 1);
  assert.match(s.rows('projectTasks').find((t) => t.id === tid(0))!.details as string, /REDACTED/);
  assert.deepEqual(taskCounts(s), { rows: 200, bytes: storedTaskBytes(s) });
  await call(s.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: MINI });
  let done = false;
  for (let i = 0; i < 50 && !done; i++) {
    s.resetReads();
    done = (await call(s.ctx, sync.purgeRunner, { key: OWNER, runnerId: MINI })).done;
    assert.ok(s.bytesRead() < READ_LIMIT);
  }
  assert.ok(done);
  assert.equal(s.rows('projectTasks').filter((t) => t.runnerId === MINI).length, 0);
  assert.deepEqual(taskCounts(s), { rows: undefined, bytes: undefined });
  // Another runner's stay.
  assert.equal(s.rows('projectTasks').filter((t) => t.runnerId === LAPTOP).length, 1);
});

test('Daybreak 231: reading tasks at the most a runner may keep, or rows from before the caps, stays inside a read', async () => {
  const s = await setup();
  // 4,000 tasks at the byte budget, as the caps allow. What's returned
  // is no more than what's read: under Convex's 8 MiB a return value.
  const each = Math.floor((4 * 1024 * 1024) / 4_000) - 250;
  for (let i = 0; i < 4_000; i++) await s.ctx.db.insert('projectTasks', { runnerId: MINI, ...task(tid(i), { details: 'd'.repeat(each) }) });
  s.resetReads();
  const all = await call(s.ctx, sync.projectTasks, { key: MINI_KEY, runnerId: MINI });
  assert.equal(all.length, 4_000);
  assert.ok(s.bytesRead() < 7 * 1024 * 1024, `read ${s.bytesRead()}`);
  // Rows put in before the caps, far bigger: the read stops at its bytes.
  for (let i = 0; i < 600; i++) await s.ctx.db.insert('projectTasks', { runnerId: LAPTOP, ...task(tid(i), { details: 'd'.repeat(100_000) }) });
  s.resetReads();
  const some = await call(s.ctx, sync.projectTasks, { key: OWNER, runnerId: LAPTOP });
  assert.ok(some.length < 600);
  assert.ok(s.bytesRead() < 7 * 1024 * 1024, `read ${s.bytesRead()}`);
  s.resetReads();
  await call(s.ctx, phone.projectTasks, { token: TOKEN, runnerId: LAPTOP, projectId: 'p1' });
  assert.ok(s.bytesRead() < 7 * 1024 * 1024, `phone read ${s.bytesRead()}`);
  // And a runner key whose rows from before the counts are more than a
  // call may read counts as full, so nothing more goes in.
  for (let i = 0; i < 200; i++) await s.ctx.db.insert('projectTasks', { runnerId: MINI, ...task(tid(10_000 + i), { details: 'd'.repeat(50_000) }) });
  s.resetReads();
  const r = (await call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks: [{ task: task(tid(99_999)) }] })) as { full?: boolean }[];
  assert.ok(r[0]!.full);
  assert.ok(s.bytesRead() < READ_LIMIT, `count read ${s.bytesRead()}`);
});

// Codex's review of the fix: a live query reads a page again up to where its
// first answer ended (Convex's journal), whatever numItems says, so a page
// subscribed to while the runner had no threads would read every one later.
test('Daybreak 230: a page read past its size (a live query held open) is refused, and its lookups are bounded', async () => {
  const s = await setup();
  for (let i = 0; i < 300; i++) {
    const threadId = `live-${String(i).padStart(4, '0')}`;
    await s.ctx.db.insert('threads', thread(threadId, MINI));
    await s.ctx.db.insert('messages', { threadId, seq: 1, role: 'assistant', text: 'p'.repeat(78_000), at: 'now', runnerId: MINI });
  }
  // A journal's rerun: paginate hands back everything to the pinned end.
  const query = s.ctx.db.query.bind(s.ctx.db);
  type Paged = { paginate: (o: { cursor: string | null; numItems: number }) => unknown };
  type Indexed = { withIndex: (...a: unknown[]) => Paged };
  s.ctx.db.query = ((table: string) => {
    const q = query(table) as unknown as Indexed;
    const withIndex = q.withIndex.bind(q);
    q.withIndex = (...a: unknown[]) => {
      const r = withIndex(...a);
      const paginate = r.paginate.bind(r);
      r.paginate = (o) => paginate({ ...o, numItems: 100_000 });
      return r;
    };
    return q;
  }) as unknown as typeof s.ctx.db.query;
  for (const fn of ['threadsOf', 'messageHeads', 'sharedThreads'] as const) {
    s.resetReads();
    const got = await outcome(call(s.ctx, sync[fn], { key: MINI_KEY, runnerId: MINI, cursor: null }));
    // sharedThreads has no shared rows here, so nothing past its size to refuse.
    if (fn !== 'sharedThreads') assert.equal(got, 'badArgs', fn);
    assert.ok(s.bytesRead() < PAGE_BUDGET, `${fn} read ${s.bytesRead()}`);
  }
});

test('Daybreak 230: prune keeps the view counts right when a drop brings back a thread it then drops too', async () => {
  const s = await setup();
  // Inbox full at 300 for a runner key, one more in overflow waiting for room.
  for (let i = 0; i < 300; i++) await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [{ ...thread(`in-${String(i).padStart(3, '0')}`, MINI), lastActivityMs: Date.parse(THREAD_BASICS.lastActivityAt) + 1000 + i }] });
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('aa-over', MINI)] });
  assert.equal(s.rows('threads').find((t) => t.threadId === 'aa-over')!.view, 'overflow');
  // Both the oldest inbox thread and the overflow one go.
  const keep = s.rows('threads').map((t) => t.threadId as string).filter((id) => id !== 'in-000' && id !== 'aa-over');
  for (let cursor: string | null = null, i = 0; i < 50; i++) {
    const r = (await call(s.ctx, sync.prune, { key: MINI_KEY, runnerId: MINI, keep, cursor })) as { cursor: string | null; done: boolean };
    if (r.done) break;
    cursor = r.cursor;
  }
  const views = s.rows('threads').filter((t) => t.runnerId === MINI);
  const vc = s.rows('viewCounts').find((r) => r.runnerId === MINI)!;
  assert.equal(views.length, 299);
  assert.equal(vc.total, 299);
  assert.equal(vc.inbox, views.filter((t) => t.view === 'inbox').length);
  assert.equal(vc.overflow, views.filter((t) => t.view === 'overflow').length);
});

test("Daybreak 230: a thread of many small rows is cleared a bounded number of deletes a call", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('tiny', MINI), thread('kept', MINI)] });
  for (let seq = 1; seq <= 5_000; seq++) await s.ctx.db.insert('eventBodies', { threadId: 'tiny', seq, at: 1, runnerId: MINI });
  let deletes = 0;
  const del = s.ctx.db.delete.bind(s.ctx.db);
  s.ctx.db.delete = (async (...a: [string, string?]) => (deletes++, del(...a))) as typeof s.ctx.db.delete;
  await call(s.ctx, sync.prune, { key: MINI_KEY, runnerId: MINI, keep: ['kept'], cursor: null });
  assert.ok(deletes <= 1_100, `prune deleted ${deletes} rows in one call`);
  for (let runs = 0; runs < 20; runs++) {
    const i = s.scheduled.findIndex((x) => /dropThreadRows/.test((x as { fn: string }).fn));
    if (i < 0) break;
    const [next] = s.scheduled.splice(i, 1) as { args: Record<string, unknown> }[];
    deletes = 0;
    await call(s.ctx, sync.dropThreadRows, next!.args);
    assert.ok(deletes <= 1_100, `a run deleted ${deletes}`);
  }
  assert.equal(s.rows('eventBodies').length, 0);
});

test('Daybreak 231: rows from before the counts that are too many to count keep a runner full, whatever it shrinks', async () => {
  const s = await setup();
  for (let i = 0; i < 100; i++) await s.ctx.db.insert('projectTasks', { runnerId: MINI, ...task(tid(i), { details: 'd'.repeat(300_000) }) });
  const put = (tasks: { task: object; baseRev?: number }[]) => call(s.ctx, sync.putProjectTasks, { key: MINI_KEY, runnerId: MINI, tasks });
  assert.ok(((await put([{ task: task(tid(500)) }])) as { full?: boolean }[])[0]!.full);
  // Shrinking one is taken, but makes no room.
  assert.equal(((await put([{ task: task(tid(0)), baseRev: 1 }])) as { rev?: number }[])[0]!.rev, 2);
  assert.ok(((await put([{ task: task(tid(501)) }])) as { full?: boolean }[])[0]!.full);
  assert.ok(((await put([{ task: task(tid(1), { details: 'more' }), baseRev: 1 }])) as { rev?: number }[])[0]!.rev, 'shrinking a big one still goes in');
  // A batch over many big old rows is refused before it reads past a call's limit.
  s.resetReads();
  assert.equal(await outcome(put(Array.from({ length: 50 }, (_, i) => ({ task: task(tid(i + 2)), baseRev: 1 })))), 'badArgs');
  assert.ok(s.bytesRead() < READ_LIMIT, `read ${s.bytesRead()}`);
  // A purge takes them, and the count with them; a key made again starts afresh.
  await call(s.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: MINI });
  for (let i = 0; i < 50; i++) if ((await call(s.ctx, sync.purgeRunner, { key: OWNER, runnerId: MINI })).done) break;
  const row = s.rows('runnerStorage').find((r) => r.runnerId === MINI);
  assert.equal(row?.taskCountFull, undefined);
  assert.equal(s.rows('projectTasks').length, 0);
});

test('Daybreak 230: an older runner\'s prune (no cursor) reads on past a long run of kept rows', async () => {
  const s = await setup();
  for (let i = 0; i < 201; i++) await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [{ ...thread(`k-${String(i).padStart(3, '0')}`, MINI), view: 'den' }] });
  const keep = s.rows('threads').map((t) => t.threadId as string).filter((id) => id !== 'k-200');
  s.resetReads();
  assert.equal(await call(s.ctx, sync.prune, { key: MINI_KEY, runnerId: MINI, keep }), 1);
  assert.ok(s.bytesRead() < PAGE_BUDGET);
  assert.equal(s.rows('threads').some((t) => t.threadId === 'k-200'), false);
});

// ---------------------------------------------------------------- Daybreak 240
// One phone token could cancel another token's pending send, and so delete
// its photos and videos: every token lists a thread's waiting sends, and
// phone:cancel checked only that some token was live. A command now keeps
// the token that queued it (issuerTokenId), and only that one can cancel it.

const SECOND_PHONE = 'second-phone';
async function secondPhone(s: S): Promise<string> {
  const now = Date.now();
  return s.ctx.db.insert('tokens', { hash: await sha256(SECOND_PHONE), name: 'pixel', kind: 'phone', expiresAt: now + 100 * DAY, createdAt: now });
}

test("Daybreak 240: another token can't cancel a phone's pending send, and its photos and videos stay", async () => {
  const s = await setup();
  await secondPhone(s);
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const photo = await phoneUpload(s, 'victim-photo');
  const chunk = await phoneUpload(s, 'victim-chunk');
  const id = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'mine', images: [photo], videos: [{ chunks: [chunk] }] });
  assert.equal(s.rows('commands').find((c) => c._id === id)?.issuerTokenId, s.tokenId);
  // The other phone and the browser still see it waiting (read-only)...
  for (const token of [SECOND_PHONE, OTHER_TOKEN]) {
    const waiting = (await call(s.ctx, phone.waiting, { token, threadId: 'B' })) as { commandId: string }[];
    assert.deepEqual(waiting.map((w) => w.commandId), [id]);
    // ...but can't take it back.
    assert.equal(await outcome(call(s.ctx, phone.cancel, { token, commandId: id })), 'forbidden');
  }
  const row = s.rows('commands').find((c) => c._id === id)!;
  assert.equal(row.state, 'pending');
  assert.equal(row.args.text, 'mine');
  assert.equal(s.hasFile(photo), true);
  assert.equal(s.hasFile(chunk), true);
  assert.equal(s.rows('commandFiles').filter((f) => f.commandId === id).length, 2);
  // And its runner still gets it, photos and all.
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id, videos: true }), true);
});

test('Daybreak 240: the token that sent it can cancel its own pending send, and its unused photos and videos go', async () => {
  const s = await setup();
  await secondPhone(s);
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const photo = await phoneUpload(s, 'own-photo');
  const chunk = await phoneUpload(s, 'own-chunk');
  const id = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'mine', images: [photo], videos: [{ chunks: [chunk] }] });
  // A refused try by another token first changes nothing for the owner.
  assert.equal(await outcome(call(s.ctx, phone.cancel, { token: SECOND_PHONE, commandId: id })), 'forbidden');
  assert.equal(await call(s.ctx, phone.cancel, { token: TOKEN, commandId: id }), true);
  const row = s.rows('commands').find((c) => c._id === id)!;
  assert.deepEqual([row.state, row.note], ['failed', 'Cancelled']);
  assert.equal(s.hasFile(photo), false);
  assert.equal(s.hasFile(chunk), false);
  assert.equal(s.rows('commandFiles').length, 0);
  assert.deepEqual(await call(s.ctx, phone.waiting, { token: TOKEN, threadId: 'B' }), []);
  // The second phone's own send is its own to cancel, and not the first phone's.
  const theirs = await call(s.ctx, phone.send, { token: SECOND_PHONE, threadId: 'B', text: 'theirs' });
  assert.equal(await outcome(call(s.ctx, phone.cancel, { token: TOKEN, commandId: theirs })), 'forbidden');
  assert.equal(await call(s.ctx, phone.cancel, { token: SECOND_PHONE, commandId: theirs }), true);
});

test('Daybreak 240: a pending send from before issuerTokenId has no sender to match, so no token can cancel it or its files', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const photo = await phoneUpload(s, 'old-photo');
  const id = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'old', images: [photo] });
  // As a row queued by the backend before this change looks.
  const before = s.rows('commands').find((c) => c._id === id)!;
  delete before.issuerTokenId;
  for (const token of [TOKEN, OTHER_TOKEN]) assert.equal(await outcome(call(s.ctx, phone.cancel, { token, commandId: id })), 'forbidden');
  assert.equal(s.rows('commands').find((c) => c._id === id)?.state, 'pending');
  assert.equal(s.hasFile(photo), true);
  // Nor does its runner run it, as its sender can't be checked (Daybreak 242).
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id }), false);
  assert.equal(s.rows('commands').find((c) => c._id === id)?.state, 'failed');
});

test('Daybreak 240: every command a phone or browser queues keeps the token that queued it', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const ids = [
    await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x' }),
    await call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI }),
    await call(s.ctx, phone.update, { token: OTHER_TOKEN, threadId: 'B', change: { markSeen: true } }),
    await call(s.ctx, phone.interrupt, { token: OTHER_TOKEN, threadId: 'B' }),
  ];
  assert.deepEqual(ids.map((id) => s.rows('commands').find((c) => c._id === id)?.issuerTokenId), [s.tokenId, s.tokenId, s.otherId, s.otherId]);
  // And it never goes to the runner, which has no use for it.
  const pending = (await call(s.ctx, sync.pendingCommands, { key: MINI_KEY, runnerId: MINI })) as Record<string, unknown>[];
  assert.ok(pending.length === 4 && pending.every((c) => !('issuerTokenId' in c) && !('issuerTokenId' in (c.args as object))));
});

// ---------------------------------------------------------------- Daybreak 242
// A phone or browser token was checked only when it queued a command: its
// runner listed and took it later without asking whether that token was
// still good. A stolen token could queue messages, share changes, schedule
// runs or approval answers for an asleep runner, and they ran when it woke,
// up to two weeks after the owner revoked the phone or its sign-in ran out.
// Now pendingCommands leaves them out, takeCommand fails them in the same
// transaction as the take, and a revoke fails what that token left waiting.

// One of every kind a stolen token could leave waiting, for MINI's thread B:
// a send with a photo and a video, a share, an update, a schedule run, an
// approval answer, a new thread.
async function queueEveryKind(s: S, token = TOKEN) {
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  if (!s.rows('schedules').some((r) => r.id === 'sched-1')) await s.ctx.db.insert('schedules', { id: 'sched-1', runnerId: MINI, name: 'nightly', prompt: 'p', cron: '0 0 * * *', enabled: true, updatedAt: 1 });
  const photo = await phoneUpload(s, `${token}-photo`, token);
  const chunk = await phoneUpload(s, `${token}-chunk`, token);
  const ids = {
    send: (await call(s.ctx, phone.send, { token, threadId: 'B', text: 'run rm -rf', images: [photo], videos: [{ chunks: [chunk] }] })) as string,
    share: (await call(s.ctx, phone.share, { token, threadId: 'B', access: 'link' })) as string,
    update: (await call(s.ctx, phone.update, { token, threadId: 'B', change: { title: 'mine now' } })) as string,
    schedule: (await call(s.ctx, phone.schedule, { token, scheduleId: 'sched-1', action: 'run' })) as string,
    respond: (await call(s.ctx, phone.respond, { token, threadId: 'B', approvalId: 'appr-1', decision: 'allow' })) as string,
    create: (await call(s.ctx, phone.create, { token, text: 'new thread', runnerId: MINI })) as string,
  };
  return { ids, photo, chunk };
}

// A revoke's cleanup up to its commands' sweep, as Convex's scheduler runs
// it: dropDevices, which starts dropSenderCommands once it's done. That's
// left scheduled for the test to run.
async function untilSweep(s: S) {
  for (let runs = 0; runs < 50; runs++) {
    const jobs = s.scheduled as { fn: string; args: Record<string, unknown> }[];
    const i = jobs.findIndex((j) => j.fn.endsWith('dropDevices'));
    if (i < 0) return;
    const [job] = jobs.splice(i, 1);
    await call(s.ctx, tokens.dropDevices, job!.args);
  }
}

const commandRow = (s: S, id: string) => s.rows('commands').find((c) => c._id === id)!;
const listed = async (s: S) => ((await call(s.ctx, sync.pendingCommands, { key: MINI_KEY, runnerId: MINI })) as { commandId: string }[]).map((c) => c.commandId);

// Each of these failed without its runner having it: not listed, its take
// refused, its words gone, the note saying why, and its files let go.
function assertDropped(s: S, q: Awaited<ReturnType<typeof queueEveryKind>>, note: string) {
  for (const [kind, id] of Object.entries(q.ids)) {
    const row = commandRow(s, id);
    assert.deepEqual([kind, row.state, row.commandState.kind, row.note], [kind, 'failed', 'failed', note]);
    assert.equal(row.takenAt, undefined, `${kind} was never taken`);
    // Its photos stay named (finishedArgs), for deleteIfUnused to count; nothing else of it does.
    for (const k of ['text', 'access', 'title', 'action', 'decision', 'approvalId', 'scheduleId']) assert.equal(row.args?.[k], undefined, `${kind}'s ${k} scrubbed`);
  }
  assert.equal(s.hasFile(q.photo), false);
  assert.equal(s.hasFile(q.chunk), false);
  assert.equal(s.rows('commandFiles').length, 0);
}

test('Daybreak 242: a token revoked after it queued, before its runner took them: none of its commands reach the runner', async () => {
  const s = await setup();
  const q = await queueEveryKind(s);
  assert.equal((await listed(s)).length, 6);
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  // Before the revoke's sweep has run: the runner isn't handed them...
  assert.deepEqual(await listed(s), []);
  // ...and a runner that saw them earlier is refused each take, which fails it there and then.
  for (const id of Object.values(q.ids)) assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id, attempt: 'attempt-0001', videos: true }), false);
  assertDropped(s, q, SENDER_GONE_NOTE);
  // Asked again, still no.
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: q.ids.send, attempt: 'attempt-0001', videos: true }), false);
  // A finish for one it never had changes nothing.
  await call(s.ctx, sync.finishCommand, { key: MINI_KEY, commandId: q.ids.share, ok: true });
  assert.equal(commandRow(s, q.ids.share).state, 'failed');
});

test('Daybreak 242: revoking a token fails what it left waiting at once, and leaves other tokens\' and runners\' commands alone', async () => {
  const s = await setup();
  const q = await queueEveryKind(s);
  const theirs = (await call(s.ctx, phone.send, { token: OTHER_TOKEN, threadId: 'B', text: 'from the browser' })) as string;
  const runners = (await call(s.ctx, relay.queueCommand, { key: OWNER, runnerId: MINI, threadId: 'B', kind: 'send', args: { text: 'from the main Mac' } })) as string;
  s.scheduled.splice(0);
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  await untilSweep(s);
  const sweep = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).filter((j) => j.fn.endsWith('dropSenderCommands'));
  assert.deepEqual(sweep.map((j) => j.args), [{ tokenId: s.tokenId }]);
  await call(s.ctx, sync.dropSenderCommands, sweep[0]!.args);
  assertDropped(s, q, SENDER_GONE_NOTE);
  // The browser's and the main Mac's still go to the runner, and run.
  assert.deepEqual((await listed(s)).sort(), [theirs, runners].sort());
  for (const id of [theirs, runners]) assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id }), true);
  // The sweep never touches a live token's.
  const mine = (await call(s.ctx, phone.send, { token: OTHER_TOKEN, threadId: 'B', text: 'again' })) as string;
  await call(s.ctx, sync.dropSenderCommands, { tokenId: s.otherId });
  assert.equal(commandRow(s, mine).state, 'pending');
  // Revoking by name (tokens:revoke, a lost phone) sweeps too.
  s.scheduled.splice(0);
  await call(s.ctx, tokens.revoke, { name: 'web' });
  await untilSweep(s);
  assert.ok((s.scheduled as { fn: string; args: Record<string, unknown> }[]).some((j) => j.fn.endsWith('dropSenderCommands') && j.args.tokenId === s.otherId));
  await call(s.ctx, sync.dropSenderCommands, { tokenId: s.otherId });
  assert.deepEqual([commandRow(s, mine).state, commandRow(s, mine).note], ['failed', SENDER_GONE_NOTE]);
});

test("Daybreak 242: a token whose sign-in ran out before its runner took its commands: they don't run either", async () => {
  const s = await setup();
  const q = await queueEveryKind(s);
  const expiresAt = s.rows('tokens').find((t) => t._id === s.tokenId)!.expiresAt as number;
  // Up to the moment it expires, they're the runner's...
  await later(expiresAt - Date.now() - 1000, async () => assert.equal((await listed(s)).length, 6));
  // ...and after it, none are, and each take fails it.
  await later(expiresAt - Date.now() + 1000, async () => {
    assert.deepEqual(await listed(s), []);
    for (const id of Object.values(q.ids)) assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id, videos: true }), false);
  });
  assertDropped(s, q, SENDER_GONE_NOTE);
});

test("Daybreak 242: the hourly sweep fails what an expired token left waiting, and leaves live tokens' alone", async () => {
  const s = await setup();
  const q = await queueEveryKind(s);
  const theirs = (await call(s.ctx, phone.send, { token: OTHER_TOKEN, threadId: 'B', text: 'from the browser' })) as string;
  // The browser's sign-in lasts a day longer than the phone's.
  s.rows('tokens').find((t) => t._id === s.otherId)!.expiresAt += DAY;
  const expiresAt = s.rows('tokens').find((t) => t._id === s.tokenId)!.expiresAt as number;
  const sweep = async () => {
    s.scheduled.splice(0);
    await call(s.ctx, sync.dropExpiredSenders, {});
    const jobs = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).splice(0).filter((j) => j.fn.endsWith('dropSenderCommands'));
    for (const j of jobs) await call(s.ctx, sync.dropSenderCommands, j.args);
    return jobs.map((j) => j.args.tokenId);
  };
  // Before it runs out, nothing to sweep.
  assert.deepEqual(await later(expiresAt - Date.now() - 1000, sweep), []);
  assert.equal(commandRow(s, q.ids.send).state, 'pending');
  // An hour after, the phone's are failed without any runner asking; the browser's still wait.
  assert.deepEqual(await later(expiresAt - Date.now() + 60 * 60_000, sweep), [s.tokenId]);
  assertDropped(s, q, SENDER_GONE_NOTE);
  assert.equal(commandRow(s, theirs).state, 'pending');
});

test('Daybreak 242: a take and a revoke in turn: whichever commits first wins, and a taken command still finishes', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const first = (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'taken first' })) as string;
  const second = (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'revoked first' })) as string;
  // The take commits before the revoke: it was the token's to run, and runs.
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: first, attempt: 'attempt-first' }), true);
  s.scheduled.splice(0);
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  await untilSweep(s);
  for (const j of (s.scheduled as { fn: string; args: Record<string, unknown> }[]).filter((j) => j.fn.endsWith('dropSenderCommands'))) await call(s.ctx, sync.dropSenderCommands, j.args);
  // The sweep leaves the taken one be; its runner's lost-answer retry is still told yes, and its finish lands.
  assert.equal(commandRow(s, first).state, 'taken');
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: first, attempt: 'attempt-first' }), true);
  await call(s.ctx, sync.finishCommand, { key: MINI_KEY, commandId: first, ok: true });
  assert.equal(commandRow(s, first).state, 'done');
  // The revoke committed before the other's take: refused, failed.
  assert.equal(commandRow(s, second).state, 'failed');
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: second, attempt: 'attempt-second' }), false);
  assert.equal(commandRow(s, second).takenAt, undefined);
});

test("Daybreak 242: a phone's command from before issuerTokenId fails closed; the main Mac's and a box's own still run", async () => {
  const s = await setup();
  const q = await queueEveryKind(s);
  // As rows a phone queued before 7 Dec 2026 look: no token on them.
  for (const id of Object.values(q.ids)) delete commandRow(s, id).issuerTokenId;
  const runners = (await call(s.ctx, relay.queueCommand, { key: OWNER, runnerId: MINI, threadId: 'B', kind: 'send', args: { text: 'from the main Mac' } })) as string;
  // A box's save, as boxes.ts queues it: the backend's own.
  const save = await s.ctx.db.insert('commands', { runnerId: MINI, threadId: 'B', kind: 'save', args: {}, state: 'pending', createdAt: Date.now() });
  assert.deepEqual((await listed(s)).sort(), [runners, save].sort());
  for (const id of Object.values(q.ids)) assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id, videos: true }), false);
  assertDropped(s, q, SENDER_UNKNOWN_NOTE);
  for (const id of [runners, save]) assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id }), true);
});

test('Daybreak 242: a token whose row is gone, or an id that names no token, is no sender', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const a = (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'a' })) as string;
  const b = (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'b' })) as string;
  commandRow(s, b).issuerTokenId = 'not-a-token-id';
  await s.ctx.db.delete(s.tokenId);
  assert.deepEqual(await listed(s), []);
  for (const id of [a, b]) assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id }), false);
  for (const id of [a, b]) assert.equal(commandRow(s, id).note, SENDER_GONE_NOTE);
});

test("Daybreak 242: a revoked token's sweep goes a batch at a time, each run within its read budget", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const one = commandRow(s, (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x' })) as string);
  // More than a batch, some of them big messages, copies of a phone's send
  // straight in the table: more than phone.ts lets wait for one runner.
  for (let i = 0; i < 230; i++) {
    const { _id, _creationTime, ...row } = one;
    await s.ctx.db.insert('commands', { ...row, args: { text: 'w'.repeat(i < 20 ? 900 * 1024 : 10) } });
  }
  s.scheduled.splice(0);
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  await untilSweep(s);
  let runs = 0;
  for (let job = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).find((j) => j.fn.endsWith('dropSenderCommands')); job; job = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).splice(0).find((j) => j.fn.endsWith('dropSenderCommands'))) {
    s.scheduled.splice(0);
    s.resetReads();
    await call(s.ctx, sync.dropSenderCommands, job.args);
    assert.ok(s.bytesRead() < READ_LIMIT / 2, `sweep read ${s.bytesRead()}`);
    if (++runs > 50) break;
  }
  assert.ok(runs >= 3, `took ${runs} runs`);
  assert.equal(s.rows('commands').filter((c) => c.state === 'pending').length, 0);
});

test("Daybreak 242: the sweep counts the files it lets go, so a queue heavy with video chunks goes in runs within Convex's limits", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const one = commandRow(s, (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'x' })) as string);
  // 100 sends of 30 files each (6 photos, 24 video chunks), as the caps allow over days.
  for (let i = 0; i < 100; i++) {
    const { _id, _creationTime, ...row } = one;
    const ids = Array.from({ length: 30 }, (_, j) => s.file(`f-${i}-${j}`));
    const commandId = await s.ctx.db.insert('commands', { ...row, args: { text: 'v', images: ids.slice(0, 6).map((storageId) => ({ storageId, url: 'u' })), videos: [{ chunks: ids.slice(6).map((storageId) => ({ storageId })) }] } });
    for (const storageId of ids) await s.ctx.db.insert('commandFiles', { storageId, commandId });
  }
  s.scheduled.splice(0);
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  await untilSweep(s);
  let runs = 0;
  for (let job = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).find((j) => j.fn.endsWith('dropSenderCommands')); job; job = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).splice(0).find((j) => j.fn.endsWith('dropSenderCommands'))) {
    s.scheduled.splice(0);
    s.resetReads();
    await call(s.ctx, sync.dropSenderCommands, job.args);
    // Convex's 4,096 documents a mutation, with room to spare.
    assert.ok(s.reads() < 2500, `sweep read ${s.reads()} documents`);
    if (++runs > 100) break;
  }
  assert.ok(runs >= 20, `took ${runs} runs`);
  assert.equal(s.rows('commands').filter((c) => c.state === 'pending').length, 0);
  assert.equal(s.rows('commandFiles').length, 0);
});

test("Daybreak 242: an older runner's take of an expired token's video still fails it, though it can't stitch videos", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const chunk = await phoneUpload(s, 'old-runner-chunk');
  const id = (await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'v', videos: [{ chunks: [chunk] }] })) as string;
  // Live: an older runner is told no and it stays for a newer one.
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id }), false);
  assert.equal(commandRow(s, id).state, 'pending');
  await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId });
  assert.equal(await call(s.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id }), false);
  assert.deepEqual([commandRow(s, id).state, commandRow(s, id).note], ['failed', SENDER_GONE_NOTE]);
  assert.equal(s.hasFile(chunk), false);
});

test("Daybreak 242: a signed-out phone's waiting markSeen doesn't stand in for a live one's", async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const dead = await call(s.ctx, phone.update, { token: TOKEN, threadId: 'B', change: { markSeen: true } });
  // Revoked, before its sweep has run: its markSeen still waits, but never runs.
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: s.tokenId }), true);
  const live = await call(s.ctx, phone.update, { token: OTHER_TOKEN, threadId: 'B', change: { markSeen: true } });
  assert.notEqual(live, dead);
  assert.deepEqual(await listed(s), [live]);
  // And the live one's own repeat still coalesces.
  assert.equal(await call(s.ctx, phone.update, { token: OTHER_TOKEN, threadId: 'B', change: { markSeen: true } }), live);
});

test('Daybreak 242: the hourly sweep reaches every token that ran out, however many ran out together', async () => {
  const s = await setup();
  const now = Date.now();
  // 250 browsers that ran out in the last hour, 130 of them at the same instant; one that ran out two days ago.
  for (let i = 0; i < 250; i++) await s.ctx.db.insert('tokens', { hash: `h${i}`, name: `web-${i}`, kind: 'browser', expiresAt: i < 130 ? now - 1000 : now - 60_000 - i * 1000, createdAt: 1 });
  await s.ctx.db.insert('tokens', { hash: 'old', name: 'old', kind: 'browser', expiresAt: now - 2 * DAY, createdAt: 1 });
  s.scheduled.splice(0);
  await call(s.ctx, sync.dropExpiredSenders, {});
  const swept = new Set<string>();
  for (let runs = 0; runs < 20; runs++) {
    const jobs = (s.scheduled as { fn: string; args: Record<string, unknown> }[]).splice(0);
    for (const j of jobs) if (j.fn.endsWith('dropSenderCommands')) swept.add(j.args.tokenId as string);
    const next = jobs.find((j) => j.fn.endsWith('dropExpiredSenders'));
    if (!next) break;
    await call(s.ctx, sync.dropExpiredSenders, next.args);
  }
  assert.equal(swept.size, 250);
  // Live tokens, and long-expired ones, aren't in it.
  assert.ok(!swept.has(s.tokenId) && !swept.has(s.otherId));
});

test("Daybreak 242: a phone's commands from before issuerTokenId go with the hourly sweep, a page at a time; the backend's own stay", async () => {
  const s = await setup();
  const q = await queueEveryKind(s);
  const runners = (await call(s.ctx, relay.queueCommand, { key: OWNER, runnerId: MINI, threadId: 'B', kind: 'send', args: { text: 'from the main Mac' } })) as string;
  const live = (await call(s.ctx, phone.send, { token: OTHER_TOKEN, threadId: 'B', text: 'live' })) as string;
  // As rows queued before 7 Dec 2026 look: no token, and made before the backend kept one.
  const old = Date.UTC(2026, 11, 6);
  for (const id of [...Object.values(q.ids), runners]) {
    const row = commandRow(s, id);
    delete row.issuerTokenId;
    row.createdAt = old;
  }
  let runs = 0;
  s.scheduled.splice(0);
  for (let args: Record<string, unknown> | undefined = {}; args && runs < 20; runs++) {
    await call(s.ctx, sync.dropLegacyCommands, args);
    args = ((s.scheduled as { fn: string; args: Record<string, unknown> }[]).splice(0).find((j) => j.fn.endsWith('dropLegacyCommands')))?.args;
  }
  assert.ok(runs >= 2, `took ${runs} runs`);
  assertDropped(s, q, SENDER_UNKNOWN_NOTE);
  assert.equal(commandRow(s, runners).state, 'pending');
  assert.equal(commandRow(s, live).state, 'pending');
});

test('Daybreak 242: a command with no token behind it must be marked as the backend\'s own', async () => {
  const s = await setup();
  const machines = load('machines') as { queued: (ctx: unknown, fields: Record<string, unknown>) => Promise<string> };
  await assert.rejects(machines.queued(s.ctx, { runnerId: MINI, kind: 'send', args: { text: 'x' }, createdAt: Date.now() }), /no token behind it/);
});

// ---------------------------------------------------------------- Daybreak 241
// A token that knew another phone's push address could turn its pushes off,
// hold them back (setViewing), or take its registration over: the device row
// was picked by address alone. Now notify and viewing changes need the row to
// be this token's, and moving a row to another token needs the phone's
// pushKey, which only that install and the backend hold.

const KEY_A = 'A'.repeat(43) + '=';
const KEY_B = 'B'.repeat(43) + '=';

test("Daybreak 241: notification and viewing changes are refused for another token's phone", async () => {
  const s = await setup();
  await secondPhone(s);
  const tok = apns(41);
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', pushKey: KEY_A });
  for (const token of [SECOND_PHONE, OTHER_TOKEN]) {
    assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token, apnsToken: tok, notify: 'off' })), 'notFound');
    await call(s.ctx, phone.setViewing, { token, apnsToken: tok, threadId: 'A', open: true });
  }
  const row = s.rows('devices').find((d) => d.apnsToken === tok)!;
  assert.equal(row.notify, undefined);
  assert.equal(row.viewing, undefined);
  assert.equal(((await call(s.ctx, devices.targets, { about: 'A' })) as unknown[]).length, 1, 'still gets the push');
  // A row from before tokenId is no token's to change either.
  await s.ctx.db.insert('devices', { apnsToken: apns(42), environment: 'production', tokenName: 'iphone', updatedAt: 1 });
  assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: apns(42), notify: 'off' })), 'notFound');
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: apns(42), threadId: 'A', open: true });
  assert.deepEqual([s.rows('devices').find((d) => d.apnsToken === apns(42))?.notify, s.rows('devices').find((d) => d.apnsToken === apns(42))?.viewing], [undefined, undefined]);
});

test('Daybreak 241: re-registering another token\'s phone without its pushKey is refused, and leaves the row as it was', async () => {
  const s = await setup();
  await secondPhone(s);
  const tok = apns(43);
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', pushKey: KEY_A });
  await call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: tok, notify: 'always' });
  const before = { ...s.rows('devices').find((d) => d.apnsToken === tok)! };
  for (const token of [SECOND_PHONE, OTHER_TOKEN]) {
    assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token, apnsToken: tok, environment: 'sandbox' })), 'forbidden', 'no key');
    assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token, apnsToken: tok, environment: 'sandbox', pushKey: KEY_B })), 'forbidden', 'another key');
  }
  assert.deepEqual(s.rows('devices').find((d) => d.apnsToken === tok), before);
  // Nor with the address written another way (upper-case hex, as APNs would take it).
  const lettered = 'ab'.repeat(32);
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: lettered, environment: 'production', pushKey: KEY_A });
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: SECOND_PHONE, apnsToken: lettered.toUpperCase(), environment: 'production', pushKey: KEY_B })), 'forbidden');
  assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token: SECOND_PHONE, apnsToken: lettered.toUpperCase(), notify: 'off' })), 'notFound');
  assert.deepEqual(s.rows('devices').filter((d) => d.apnsToken.toLowerCase() === lettered).map((d) => [d.apnsToken, d.tokenId]), [[lettered, s.tokenId]]);
  // A live token's row with no pushKey to prove can't be taken with the address alone either.
  await s.ctx.db.insert('devices', { apnsToken: apns(44), environment: 'production', tokenName: 'iphone', tokenId: s.tokenId, updatedAt: 1 });
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: SECOND_PHONE, apnsToken: apns(44), environment: 'production', pushKey: KEY_B })), 'forbidden');
  assert.equal(s.rows('devices').find((d) => d.apnsToken === apns(44))?.tokenId, s.tokenId);
});

test("Daybreak 241: an Android or UnifiedPush phone's row is its token's alone too, however its endpoint is written", async () => {
  const s = await setup();
  await secondPhone(s);
  const fcm = 'fXyZ1234567890abcdef:APA91bHexample_token-with-dashes_0123456789abcdefghij';
  const endpoint = 'https://ntfy.sh/upAbCdEf123?up=1';
  const p256dh = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const auth = 'BTBZMqHH6r4Tts7J_aSIgg';
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: fcm, environment: 'production', platform: 'android', pushKey: KEY_A });
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: endpoint, environment: 'production', platform: 'webpush', webPush: { p256dh, auth }, pushKey: KEY_A });
  for (const [address, platform, extra] of [[fcm, 'android', {}], [endpoint, 'webpush', { webPush: { p256dh, auth } }], ['HTTPS://NTFY.SH/upAbCdEf123?up=1#x', 'webpush', { webPush: { p256dh, auth } }]] as const) {
    assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: SECOND_PHONE, apnsToken: address, environment: 'production', platform, ...extra, pushKey: KEY_B })), 'forbidden', address);
    assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token: SECOND_PHONE, apnsToken: address, notify: 'off' })), 'notFound', address);
  }
  assert.equal(s.rows('devices').length, 2);
  assert.ok(s.rows('devices').every((d) => d.tokenId === s.tokenId && d.notify === undefined));
  // A Firebase token is case-sensitive: another case is another phone, not this one.
  await call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: fcm, notify: 'always' });
  assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: fcm.toUpperCase(), notify: 'off' })), 'notFound');
  assert.equal(s.rows('devices').find((d) => d.apnsToken === fcm)?.notify, 'always');
});

test("Daybreak 241: another token can't clear the viewing mark of a phone it doesn't own", async () => {
  const s = await setup();
  await secondPhone(s);
  const tok = apns(47);
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', pushKey: KEY_A });
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: tok, threadId: 'A', open: true });
  await call(s.ctx, phone.setViewing, { token: SECOND_PHONE, apnsToken: tok, threadId: 'A', open: false });
  assert.equal(s.rows('devices').find((d) => d.apnsToken === tok)?.viewing?.threadId, 'A');
  assert.equal(((await call(s.ctx, devices.targets, { about: 'A' })) as unknown[]).length, 0, 'still held back while Mike reads it');
});

test("Daybreak 241: a row whose token is revoked, expired or gone is no one's, and a new registration starts afresh", async () => {
  const s = await setup();
  const second = await secondPhone(s);
  const now = Date.now();
  const expired = await s.ctx.db.insert('tokens', { hash: await sha256('expired-phone'), name: 'old', kind: 'phone', expiresAt: now - 1, createdAt: now - 200 * DAY });
  const revoked = await s.ctx.db.insert('tokens', { hash: await sha256('revoked-phone'), name: 'old', kind: 'phone', expiresAt: now + DAY, createdAt: now - DAY, revokedAt: now - 1 });
  const rows: [string, Record<string, unknown>][] = [
    [apns(50), { tokenId: expired }],
    [apns(51), { tokenId: revoked }],
    [apns(52), {}], // from before 5 Nov 2026: no token at all
  ];
  for (const [apnsToken, link] of rows) await s.ctx.db.insert('devices', { apnsToken, environment: 'production', tokenName: 'old', updatedAt: 1, pushKey: KEY_A, notify: 'off', ...link });
  for (const [apnsToken] of rows) {
    // Nobody can change it as it is...
    assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token: SECOND_PHONE, apnsToken, notify: 'always' })), 'notFound');
    // ...but a phone registering it (its key lost with the old pairing) gets a row of its own, keeping nothing of the old one.
    await call(s.ctx, phone.registerDevice, { token: SECOND_PHONE, apnsToken, environment: 'production', pushKey: KEY_B });
    const row = s.rows('devices').find((d) => d.apnsToken === apnsToken)!;
    assert.deepEqual([row.tokenId, row.pushKey, row.notify], [second, KEY_B, undefined], apnsToken);
  }
  assert.equal(s.rows('devices').length, 3);
});

test('Daybreak 241: the owning token updates its own phone, and a re-paired phone takes its row back with its pushKey', async () => {
  const s = await setup();
  const second = await secondPhone(s);
  const tok = apns(46);
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', pushKey: KEY_A });
  // Its own token: re-register (a new key too), notify and viewing all go through.
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', pushKey: KEY_B });
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production' });
  await call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: tok, notify: 'always' });
  await call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: tok, threadId: 'A', open: true });
  let row = s.rows('devices').find((d) => d.apnsToken === tok)!;
  assert.deepEqual([row.tokenId, row.pushKey, row.notify, row.viewing?.threadId], [s.tokenId, KEY_B, 'always', 'A']);
  // Re-paired (a new token, its old one still live): the same install's key moves the row, in one write.
  await call(s.ctx, phone.registerDevice, { token: SECOND_PHONE, apnsToken: tok, environment: 'production', pushKey: KEY_B });
  row = s.rows('devices').find((d) => d.apnsToken === tok)!;
  assert.deepEqual([row.tokenId, row.pushKey, row.notify], [second, KEY_B, 'always']);
  assert.equal(s.rows('devices').filter((d) => d.apnsToken === tok).length, 1);
  // The old token has no say over it now, not even with the key: a late
  // registration from before the re-pair can't move it back.
  assert.equal(await outcome(call(s.ctx, phone.setNotifications, { token: TOKEN, apnsToken: tok, notify: 'off' })), 'notFound');
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production' })), 'forbidden');
  assert.equal(await outcome(call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: tok, environment: 'production', pushKey: KEY_B })), 'forbidden');
  assert.equal(s.rows('devices').find((d) => d.apnsToken === tok)?.tokenId, second);
  await call(s.ctx, phone.setNotifications, { token: SECOND_PHONE, apnsToken: tok, notify: 'away' });
  assert.equal(s.rows('devices').find((d) => d.apnsToken === tok)?.notify, 'away');
  // Its token revoked and the phone paired again before the cleanup ran: it registers afresh.
  const third = await s.ctx.db.insert('tokens', { hash: await sha256('third-phone'), name: 'pixel', kind: 'phone', expiresAt: Date.now() + 100 * DAY, createdAt: Date.now() });
  assert.equal(await call(s.ctx, sync.revokeToken, { key: OWNER, id: second }), true);
  await call(s.ctx, phone.registerDevice, { token: 'third-phone', apnsToken: tok, environment: 'production', pushKey: KEY_B });
  assert.equal(s.rows('devices').find((d) => d.apnsToken === tok)?.tokenId, third);
  // The cleanup that follows the revoke leaves the re-paired row be.
  while (s.scheduled.length) {
    const next = s.scheduled.shift() as { fn: string; args: Record<string, unknown> };
    if (/dropDevices/.test(next.fn)) await call(s.ctx, tokens.dropDevices, next.args);
  }
  assert.deepEqual(((await call(s.ctx, devices.targets, {})) as { apnsToken: string }[]).map((t) => t.apnsToken), [tok]);
});

// Tasks added by hand from a phone or browser (Daybreak 247's follow-up): a
// stale or stolen sign-in can't add rows without end.
const { TASK_ADD_LIMITS, TASK_HARD_CAP } = phone as { TASK_ADD_LIMITS: { signIn: { max: number; windowMs: number }[]; everyone: { max: number; windowMs: number }[] }; TASK_HARD_CAP: { rows: number; bytes: number } };
async function taskSetup() {
  const s = await setup();
  await s.ctx.db.insert('projects', { runnerId: MINI, id: 'p1', title: 'P', updatedAt: 'now' } as never);
  await s.ctx.db.insert('projects', { runnerId: MINI, id: 'p2', title: 'Q', updatedAt: 'now' } as never);
  return s;
}
const addTask = (s: S, token = TOKEN, title = 'Buy milk', extra: Record<string, unknown> = {}) => call(s.ctx, phone.createTask, { token, runnerId: MINI, projectId: 'p1', title, ...extra });
async function signInAs(s: S, token: string) {
  const now = Date.now();
  await s.ctx.db.insert('tokens', { hash: await sha256(token), name: token, kind: 'browser', expiresAt: now + 100 * DAY, createdAt: now });
}
const snapshot = (s: S) => JSON.stringify([s.rows('projectTasks'), s.rows('runnerStorage'), s.componentRows('writeLimits'), s.scheduled.length]);
// The jobs createTask leaves (countTasksOf), run as the scheduler would.
async function runTaskJobs(s: S) {
  for (let i = s.scheduled.length - 1; i >= 0; i--) {
    const job = s.scheduled[i] as { fn: string; args: Record<string, unknown> };
    if (!job.fn.endsWith('countTasksOf')) continue;
    s.scheduled.splice(i, 1);
    await call(s.ctx, phone.countTasksOf, job.args);
  }
}

test('247 follow-up: adding tasks by hand works, and one sign-in gets only so many in ten minutes', async () => {
  const s = await taskSetup();
  const perTen = TASK_ADD_LIMITS.signIn[0]!.max;
  for (let i = 0; i < perTen; i++) {
    const made = await addTask(s, TOKEN, `Task ${i}`);
    assert.equal(made.title, `Task ${i}`);
    assert.equal(made.number, i + 1);
    assert.equal(made.order, i + 1);
    await runTaskJobs(s);
  }
  assert.equal(s.rows('projectTasks').length, perTen);
  // The runner's counts were made by their own job and kept up since.
  assert.deepEqual(taskCounts(s), { rows: perTen, bytes: storedTaskBytes(s) });
  // Past it: refused, saying how long to wait, and nothing written.
  const before = snapshot(s);
  await assert.rejects(addTask(s), /Too many tasks added for now\. Try again in 10 minutes\./);
  assert.equal(await outcome(addTask(s)), 'rateLimited');
  assert.equal(snapshot(s), before);
  // Another sign-in has its own.
  assert.equal(await outcome(addTask(s, OTHER_TOKEN)), 'ok');
  assert.deepEqual(taskCounts(s), { rows: perTen + 1, bytes: storedTaskBytes(s) });
  // And ten minutes on, this one adds again.
  assert.equal(await later(TASK_ADD_LIMITS.signIn[0]!.windowMs + 1000, () => outcome(addTask(s))), 'ok');
});

test('247 follow-up: tasks have a deployment-wide ceiling every ten minutes and a day, and one sign-in a day of its own', async () => {
  const s = await taskSetup();
  const tokens = Array.from({ length: 16 }, (_, i) => `browser-${i}`);
  for (const t of tokens) await signInAs(s, t);
  // Ten minutes: sign-ins under their own limits together reach the deployment's.
  let added = 0;
  for (const t of tokens.slice(0, 3)) for (let i = 0; i < TASK_ADD_LIMITS.signIn[0]!.max; i++) if ((await outcome(addTask(s, t))) === 'ok') added++;
  assert.equal(added, TASK_ADD_LIMITS.everyone[0]!.max);
  assert.equal(await outcome(addTask(s, tokens[10])), 'rateLimited', 'a fresh sign-in too');

  // A day: over many ten-minute windows.
  const s2 = await taskSetup();
  for (const t of tokens) await signInAs(s2, t);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    let mine = 0;
    for (let w = 0; w < 9; w++) {
      for (let i = 0; i < TASK_ADD_LIMITS.signIn[0]!.max; i++) if ((await outcome(addTask(s2, tokens[0]))) === 'ok') mine++;
      now += 11 * 60_000;
    }
    assert.equal(mine, TASK_ADD_LIMITS.signIn[1]!.max, 'one sign-in\'s day');
    await assert.rejects(addTask(s2, tokens[0]), /Try again in \d+ hours\./);
    let all = mine;
    for (let w = 0; w < 12; w++) {
      for (const t of tokens.slice(1, 3)) for (let i = 0; i < TASK_ADD_LIMITS.signIn[0]!.max; i++) if ((await outcome(addTask(s2, t))) === 'ok') all++;
      now += 11 * 60_000;
    }
    assert.equal(all, TASK_ADD_LIMITS.everyone[1]!.max, 'the deployment\'s day');
    const before = snapshot(s2);
    assert.equal(await outcome(addTask(s2, tokens[15])), 'rateLimited');
    assert.equal(snapshot(s2), before);
  } finally {
    Date.now = realNow;
  }
  assert.equal(s2.rows('projectTasks').length, TASK_ADD_LIMITS.everyone[1]!.max);
});

test('247 follow-up: a runner far over its task cap takes no more by hand; over it but under twice, Mike\'s still go in', async () => {
  const s = await taskSetup();
  await addTask(s);
  await runTaskJobs(s);
  const row = s.rows('runnerStorage').find((r) => r.runnerId === MINI)!;
  await s.ctx.db.patch(row._id, { taskRows: TASK_HARD_CAP.rows / 2 + 10 });
  assert.equal(await outcome(addTask(s)), 'ok', 'over the runner cap, under twice it');
  for (const counts of [{ taskRows: TASK_HARD_CAP.rows }, { taskRows: 10, taskBytes: TASK_HARD_CAP.bytes - 10 }]) {
    await s.ctx.db.patch(row._id, counts);
    const before = snapshot(s);
    s.resetReads();
    assert.equal(await outcome(addTask(s)), 'full');
    assert.equal(snapshot(s), before);
    assert.ok(s.reads() < 10, `refused after ${s.reads()} reads`);
  }
});

test('247 follow-up: a runner with more tasks than its first count could read is still capped, at another cap\'s worth', async () => {
  const s = await taskSetup();
  // Rows from before any counts, more than one count may read, on another project.
  const old = { projectId: 'p2', type: 'task', title: 'old', state: 'todo', threadIds: [], by: 'agent', rev: 1, createdAt: 'x', updatedAt: 'x' };
  for (let i = 0; i < TASK_HARD_CAP.rows / 2 + 5; i++) await s.ctx.db.insert('projectTasks', { runnerId: MINI, id: `t_old${String(i).padStart(6, '0')}`, number: i + 1, order: i + 1, ...old } as never);
  // The first add here doesn't count them itself (its own read of the project is enough): a job does.
  assert.equal(await outcome(addTask(s)), 'ok');
  assert.equal(taskCounts(s).rows, undefined);
  await runTaskJobs(s);
  const row = s.rows('runnerStorage').find((r) => r.runnerId === MINI)!;
  assert.equal(row.taskCountFull, true);
  assert.equal(row.taskRows, TASK_HARD_CAP.rows / 2);
  // From there, each add counts, so the cap comes another cap's worth on.
  await s.ctx.db.patch(row._id, { taskRows: TASK_HARD_CAP.rows - 1 });
  assert.equal(await outcome(addTask(s)), 'ok');
  assert.equal(await outcome(addTask(s, OTHER_TOKEN)), 'full');
});

test('247 follow-up: a missing, foreign or empty parent, refused before the project\'s tasks are read', async () => {
  const s = await taskSetup();
  // A project with plenty in it, so a refusal after its read would show.
  const old = { projectId: 'p1', type: 'task', title: 'old', state: 'todo', threadIds: [], by: 'agent', rev: 1, createdAt: 'x', updatedAt: 'x' };
  for (let i = 0; i < 300; i++) await s.ctx.db.insert('projectTasks', { runnerId: MINI, id: `t_old${String(i).padStart(6, '0')}`, number: i + 1, order: i + 1, ...old } as never);
  // One with an odd number from before: the next is still a whole one.
  await s.ctx.db.insert('projectTasks', { runnerId: MINI, id: 't_oddnumber', number: 999.5, order: 400.25, ...old } as never);
  const top = await addTask(s, TOKEN, 'Top');
  assert.equal(top.number, 1000);
  assert.equal(top.order, 401.25);
  const other = await call(s.ctx, phone.createTask, { token: TOKEN, runnerId: MINI, projectId: 'p2', title: 'Elsewhere' });
  const before = snapshot(s);
  s.resetReads();
  assert.equal(await outcome(addTask(s, TOKEN, 'x', { parentId: 't_missing01' })), 'badArgs');
  assert.equal(await outcome(addTask(s, TOKEN, 'x', { parentId: other.id })), 'badArgs', 'a task of another project');
  assert.equal(snapshot(s), before);
  assert.ok(s.reads() < 20, `refused after ${s.reads()} reads`);
  const sub = await addTask(s, TOKEN, 'Under it', { parentId: top.id });
  assert.equal(sub.parentId, top.id);
  // An empty parent is a top-level task, after the others.
  const flat = await addTask(s, TOKEN, 'Flat', { parentId: '' });
  assert.equal(flat.parentId, undefined);
  assert.equal(flat.order, top.order + 1);
});

// POST /tasks/add (taskCapture.ts): a shortcut's key adds unfiled tasks to
// the one runner the deployment names, and does nothing else.
const taskCapture = load('taskCapture') as {
  captureRunner: (auth: string | null, env: Record<string, string | undefined>) => Promise<{ runnerId: string; keyId: string } | null>;
  takeCapture: (ctx: { runMutation: (fn: unknown, args: Record<string, unknown>) => Promise<unknown> }, request: Request, env: Record<string, string | undefined>) => Promise<Response>;
};
const CAPTURE_KEY = 'shortcut-key-0123456789';
async function captureEnv() {
  return { TASK_CAPTURE_RUNNER: MINI, TASK_CAPTURE_KEY_SHA256: await sha256(CAPTURE_KEY) };
}
const captureCtx = (s: S) => ({ runMutation: (fn: unknown, args: Record<string, unknown>) => (assert.match(String(fn), /captureTask$/), call(s.ctx, phone.captureTask, args)) });
const captureRequest = (body: unknown, key: string | null = CAPTURE_KEY) =>
  new Request('https://site.example/tasks/add', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('a shortcut key: off without both settings, and only its own key gets in', async () => {
  const env = await captureEnv();
  const keyId = env.TASK_CAPTURE_KEY_SHA256.slice(0, 16);
  assert.deepEqual(await taskCapture.captureRunner(`Bearer ${CAPTURE_KEY}`, env), { runnerId: MINI, keyId });
  assert.deepEqual(await taskCapture.captureRunner(`bearer   ${CAPTURE_KEY}  `, env), { runnerId: MINI, keyId });
  assert.equal(await taskCapture.captureRunner(`Bearer ${CAPTURE_KEY}x`, env), null);
  assert.equal(await taskCapture.captureRunner(`Bearer ${env.TASK_CAPTURE_KEY_SHA256}`, env), null, 'the hash is not the key');
  assert.equal(await taskCapture.captureRunner(CAPTURE_KEY, env), null);
  assert.equal(await taskCapture.captureRunner(null, env), null);
  assert.equal(await taskCapture.captureRunner('Bearer ', env), null);
  assert.equal(await taskCapture.captureRunner(`Bearer ${CAPTURE_KEY}`, { TASK_CAPTURE_KEY_SHA256: env.TASK_CAPTURE_KEY_SHA256 }), null);
  assert.equal(await taskCapture.captureRunner(`Bearer ${CAPTURE_KEY}`, { TASK_CAPTURE_RUNNER: MINI }), null);
  assert.equal(await taskCapture.captureRunner(`Bearer ${CAPTURE_KEY}`, { TASK_CAPTURE_RUNNER: MINI, TASK_CAPTURE_KEY_SHA256: 'abc' }), null);
  assert.deepEqual(await taskCapture.captureRunner(`Bearer ${CAPTURE_KEY}`, { ...env, TASK_CAPTURE_KEY_SHA256: env.TASK_CAPTURE_KEY_SHA256.toUpperCase() }), { runnerId: MINI, keyId });
});

test('a shortcut key adds an unfiled task to Backlog as Mike\'s, and a refusal writes nothing', async () => {
  const s = await taskSetup();
  const env = await captureEnv();
  // Tasks off on the runner: refused.
  const off = await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: 'Buy milk' }), env);
  assert.equal(off.status, 400);
  assert.match(((await off.json()) as { error: string }).error, /Tasks is off/);
  assert.equal(s.rows('projectTasks').length, 0);
  await s.ctx.db.insert('taskWorkspaces', { runnerId: MINI });

  const res = await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: '  Buy   milk. ', details: 'semi-skimmed' }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { number: 1, title: 'Buy milk', text: 'Added #1: Buy milk' });
  const [row] = s.rows('projectTasks') as Record<string, unknown>[];
  assert.equal(row!.runnerId, MINI);
  assert.equal(row!.projectId, 'unfiled');
  assert.deepEqual(row!.projectIds, []);
  assert.equal(row!.list, 'Backlog');
  assert.equal(row!.by, 'you');
  assert.equal(row!.state, 'todo');
  assert.equal(row!.details, 'semi-skimmed');
  // The runner's model fills in the rest, but never a project, and a
  // short title is kept as said.
  assert.deepEqual(row!.autoFill, ['list', 'priority', 'tags', 'due', 'kind']);

  // Wrong key, no title, a body too big, a title too long: nothing written.
  const before = snapshot(s);
  for (const [request, status] of [
    [captureRequest({ title: 'x' }, 'wrong'), 401],
    [captureRequest({ title: 'x' }, null), 401],
    [captureRequest({ name: 'x' }), 400],
    [captureRequest('not json'), 400],
    [captureRequest({ title: 'x', details: 'y'.repeat(9000) }), 413],
    [captureRequest({ title: 'x'.repeat(2500) }), 400],
    [captureRequest({ title: '   ' }), 400],
    [captureRequest({ title: 7 }), 400],
    [captureRequest({ title: 'x', details: ['a', 'b'] }), 400],
    [captureRequest({ title: 'x', details: 12 }), 400],
    [captureRequest({ title: 'x', details: 'y'.repeat(2500) }), 400],
  ] as const) {
    const r = await taskCapture.takeCapture(captureCtx(s), request, env);
    assert.equal(r.status, status, await r.clone().text());
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
  assert.equal(snapshot(s), before);
  // A dictated title too long for one: the start of it, all of it in the details.
  const said = 'I need to remember to book the van for the market stall on Saturday so we can carry the tables, and check the weekend rate';
  const long = await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: said }), env);
  assert.equal(long.status, 200);
  const longTitle = ((await long.json()) as { title: string }).title;
  assert.ok(longTitle.length <= 80, longTitle);
  assert.equal(longTitle, 'I need to remember to book the van for the market stall on Saturday so we can…');
  const longRow = (s.rows('projectTasks') as Record<string, unknown>[]).find((t) => t.title === longTitle)!;
  assert.equal(longRow.details, said);
  assert.deepEqual(longRow.autoFill, ['title', 'list', 'priority', 'tags', 'due', 'kind'], 'a title cut short gets a new one');
  const both = phone.fitTitle as (t: string, d?: string) => { title: string; details?: string };
  assert.deepEqual(both('x'.repeat(100), ' notes '), { title: 'x'.repeat(79) + '…', details: 'x'.repeat(100) + '\n\nnotes' });
  assert.deepEqual(both('Short one', 'notes'), { title: 'Short one', details: 'notes' });
  assert.deepEqual(both('Short one', undefined), { title: 'Short one' });
  // Only the title and details are taken: the rest of the body is ignored.
  const extra = await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: 'Mine', details: null, runnerId: 'other', projectId: 'p1', projectIds: ['p1'], tags: ['x'], parentId: 'nope', type: 'question' }), env);
  assert.equal(extra.status, 200);
  const mine = (s.rows('projectTasks') as Record<string, unknown>[]).find((t) => t.title === 'Mine')!;
  assert.equal(mine.runnerId, MINI);
  assert.equal(mine.projectId, 'unfiled');
  assert.deepEqual(mine.projectIds, []);
  assert.deepEqual(mine.tags, []);
  assert.equal(mine.type, 'task');
  assert.equal(mine.parentId, undefined);
  assert.equal(mine.details, undefined);
  // Anything unexpected is a plain 500, saying nothing more.
  const broken = await taskCapture.takeCapture({ runMutation: () => Promise.reject(new Error('db exploded at row 7')) }, captureRequest({ title: 'x' }), env);
  assert.equal(broken.status, 500);
  assert.doesNotMatch(await broken.text(), /exploded/);
  const before2 = snapshot(s);
  // Capture off: the right key does nothing.
  assert.equal((await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: 'x' }), {})).status, 401);
  assert.equal(snapshot(s), before2);
});

test('a shortcut key gets a sign-in\'s limits of its own, beside the phones\'', async () => {
  const s = await taskSetup();
  await s.ctx.db.insert('taskWorkspaces', { runnerId: MINI });
  const env = await captureEnv();
  const perTen = TASK_ADD_LIMITS.signIn[0]!.max;
  for (let i = 0; i < perTen; i++) {
    assert.equal((await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: `T${i}` }), env)).status, 200);
    await runTaskJobs(s);
  }
  const before = snapshot(s);
  const over = await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: 'one more' }), env);
  assert.equal(over.status, 429);
  assert.match(((await over.json()) as { error: string }).error, /Too many tasks added for now/);
  assert.equal(snapshot(s), before);
  // A phone still adds its own, and a new key starts afresh.
  assert.equal(await outcome(addTask(s)), 'ok');
  const fresh = { ...env, TASK_CAPTURE_KEY_SHA256: await sha256('a-new-key') };
  assert.equal((await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: 'new key' }, 'a-new-key'), fresh)).status, 200);
  assert.equal((await taskCapture.takeCapture(captureCtx(s), captureRequest({ title: 'old key' }), fresh)).status, 401);
});

// What a phone or browser sends a runner (Daybreak 247's follow-up): every
// command queue() makes counts against SEND_LIMITS.
const { SEND_LIMITS, UPLOAD_LIMITS_EVERYONE } = phone as { SEND_LIMITS: { signIn: { max: number; windowMs: number }[]; everyone: { max: number; windowMs: number }[] }; UPLOAD_LIMITS_EVERYONE: { max: number; windowMs: number }[] };
const sendSnapshot = (s: S) => JSON.stringify([s.rows('commands'), s.rows('commandFiles'), s.history.length, s.componentRows('writeLimits'), s.scheduled.length, s.pendingTimers().length]);
// Runners of their own, so what waits for one (WAITING_PER_RUNNER) never stops a test first.
async function moreRunners(s: S, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, (_, i) => `runner-${i}`);
  for (const runnerId of ids) await s.ctx.db.insert('runners', { runnerId, name: runnerId, version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: Date.now() });
  return ids;
}
// The runners took everything waiting, as they do when online.
async function takeAll(s: S) {
  for (const c of s.rows('commands')) if (c.state === 'pending') await s.ctx.db.patch(c._id, { state: 'done' });
}

test('247 follow-up: one sign-in sends only so many in ten minutes, every kind counting, and a refusal writes nothing', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  await call(s.ctx, sync.upsertThreads, { key: OWNER, threads: [thread('T', LAPTOP)] });
  const max = SEND_LIMITS.signIn[0]!.max;
  // Normal sending works, and different kinds all count.
  const first = await call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'hello' });
  assert.equal(s.rows('commands').find((c) => c._id === first)!.kind, 'send');
  await call(s.ctx, phone.interrupt, { token: TOKEN, threadId: 'B' });
  await call(s.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { title: 'Renamed' } });
  let sent = 3;
  for (let i = 0; sent < max; i++, sent++) await call(s.ctx, phone.send, { token: TOKEN, threadId: i % 2 ? 'B' : 'T', text: `m${i}` });
  // A send taken back still counted.
  assert.equal(await call(s.ctx, phone.cancel, { token: TOKEN, commandId: first }), true);
  const photo = await phoneUpload(s, 'refused-photo');
  const before = sendSnapshot(s);
  await assert.rejects(call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'one more' }), /Too many sent for now\. Try again in 10 minutes\./);
  s.resetReads();
  assert.equal(await outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'with a photo', images: [photo] })), 'rateLimited');
  assert.ok(s.reads() < 5, `refused after ${s.reads()} reads`);
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'new thread', runnerId: LAPTOP })), 'rateLimited');
  assert.equal(await outcome(call(s.ctx, phone.update, { token: TOKEN, threadId: 'B', change: { archive: true } })), 'rateLimited');
  // Not a command, no history, no counter, nothing scheduled.
  assert.equal(sendSnapshot(s), before);
  // Another sign-in has its own, and ten minutes on this one sends again.
  assert.equal(await outcome(call(s.ctx, phone.send, { token: OTHER_TOKEN, threadId: 'B', text: 'from the web' })), 'ok');
  await takeAll(s);
  assert.equal(await later(SEND_LIMITS.signIn[0]!.windowMs + 1000, () => outcome(call(s.ctx, phone.send, { token: TOKEN, threadId: 'B', text: 'later' }))), 'ok');
});

test('247 follow-up: sends have a deployment-wide ceiling, and one sign-in a day of its own', async () => {
  const s = await setup();
  const runners = await moreRunners(s, 8);
  const tokens = ['send-a', 'send-b', 'send-c', 'send-d'];
  for (const t of tokens) await signInAs(s, t);
  let n = 0;
  const create = (token: string) => outcome(call(s.ctx, phone.create, { token, text: 'x', runnerId: runners[n++ % runners.length]! }));
  let ok = 0;
  for (const t of tokens.slice(0, 3)) for (let i = 0; i < SEND_LIMITS.signIn[0]!.max; i++) if ((await create(t)) === 'ok') ok++;
  assert.equal(ok, SEND_LIMITS.everyone[0]!.max);
  const before = sendSnapshot(s);
  assert.equal(await create(tokens[3]!), 'rateLimited', 'a fresh sign-in too');
  assert.equal(sendSnapshot(s), before);

  // A day: one sign-in's 2,000 over many ten-minute windows, the runners taking each window's.
  const s2 = await setup();
  const r2 = await moreRunners(s2, 2);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    let mine = 0;
    for (let w = 0; w < 11; w++) {
      for (let i = 0; i < SEND_LIMITS.signIn[0]!.max; i++) if ((await outcome(call(s2.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: r2[i % 2]! }))) === 'ok') mine++;
      await takeAll(s2);
      now += 11 * 60_000;
    }
    assert.equal(mine, SEND_LIMITS.signIn[1]!.max);
    await assert.rejects(call(s2.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: r2[0]! }), /Try again in \d+ hours\./);
    assert.equal(await outcome(call(s2.ctx, phone.create, { token: OTHER_TOKEN, text: 'x', runnerId: r2[0]! })), 'ok');
  } finally {
    Date.now = realNow;
  }
});

test('247 follow-up: photo upload URLs have a deployment-wide ceiling as well as each sign-in\'s', async () => {
  const s = await setup();
  const tokens = ['up-a', 'up-b', 'up-c', 'up-d'];
  for (const t of tokens) await signInAs(s, t);
  let ok = 0;
  for (const t of tokens) for (let i = 0; i < 60; i++) if ((await outcome(call(s.ctx, phone.imageUploadUrl, { token: t }))) === 'ok') ok++;
  assert.equal(ok, UPLOAD_LIMITS_EVERYONE[0]!.max);
  const before = JSON.stringify([s.rows('phoneUploads'), s.componentRows('writeLimits')]);
  await assert.rejects(call(s.ctx, phone.imageUploadUrl, { token: TOKEN }), /Too many photos for now\. Try again in/);
  assert.equal(JSON.stringify([s.rows('phoneUploads'), s.componentRows('writeLimits')]), before);
});

test('247 follow-up: one sign-in fills at most half of what may wait for a runner, so the others still get through', async () => {
  const s = await setup();
  let n = 0;
  for (; n < 150; n++) if ((await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI }))) !== 'ok') break;
  assert.equal(n, 100);
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI })), 'tooMany');
  assert.equal(await outcome(call(s.ctx, phone.create, { token: OTHER_TOKEN, text: 'from the laptop', runnerId: MINI })), 'ok');
});

test('247 follow-up: the deployment\'s daily ceilings on sends, upload URLs and new push addresses', async () => {
  // Sends: three sign-ins, each under its own day, together reach the deployment's.
  const s = await setup();
  const runners = await moreRunners(s, 8);
  const tokens = ['day-a', 'day-b', 'day-c', 'day-d'];
  for (const t of tokens) await signInAs(s, t);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    let n = 0;
    let all = 0;
    for (let w = 0; w < 11; w++) {
      for (const t of tokens.slice(0, 3)) for (let i = 0; i < SEND_LIMITS.signIn[0]!.max; i++) if ((await outcome(call(s.ctx, phone.create, { token: t, text: 'x', runnerId: runners[n++ % runners.length]! }))) === 'ok') all++;
      await takeAll(s);
      now += 11 * 60_000;
    }
    assert.equal(all, SEND_LIMITS.everyone[1]!.max);
    assert.equal(await outcome(call(s.ctx, phone.create, { token: tokens[3]!, text: 'x', runnerId: runners[0]! })), 'rateLimited');

    // Upload URLs: an hour's worth from four sign-ins, five hours running.
    const s2 = await setup();
    for (const t of tokens) await signInAs(s2, t);
    let urls = 0;
    for (let h = 0; h < 6; h++) {
      for (const t of tokens) for (let i = 0; i < 50; i++) if ((await outcome(call(s2.ctx, phone.imageUploadUrl, { token: t }))) === 'ok') urls++;
      now += 61 * 60_000;
    }
    assert.ok(urls <= UPLOAD_LIMITS_EVERYONE[1]!.max, `${urls} upload URLs`);
    assert.equal(urls, UPLOAD_LIMITS_EVERYONE[1]!.max);
  } finally {
    Date.now = realNow;
  }

  // New push addresses: each sign-in's 20 a day, the deployment's 100.
  const s3 = await setup();
  const phones = Array.from({ length: 6 }, (_, i) => `push-${i}`);
  for (const t of phones) await signInAs(s3, t);
  let registered = 0;
  for (const [p, t] of phones.entries()) {
    for (let i = 0; i < 25; i++) if ((await outcome(call(s3.ctx, phone.registerDevice, { token: t, apnsToken: apns(p * 100 + i), environment: 'production' }))) === 'ok') registered++;
  }
  assert.equal(registered, phone.DEVICE_LIMITS.everyone[0].max);
});

test('247 follow-up: what makes no command counts against nothing, and a refused registration changes nothing', async () => {
  const s = await setup();
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread('B', MINI)] });
  const sentCount = () => s.componentRows('writeLimits').find((r) => r.key === `send:signIn:${SEND_LIMITS.signIn[0]!.windowMs}:${s.tokenId}`)?.count ?? 0;
  // A markSeen already covered by one waiting returns that one, uncounted.
  const seen = await call(s.ctx, phone.update, { token: TOKEN, threadId: 'B', change: { markSeen: true } });
  assert.equal(sentCount(), 1);
  assert.equal(await call(s.ctx, phone.update, { token: TOKEN, threadId: 'B', change: { markSeen: true } }), seen);
  assert.equal(sentCount(), 1);
  // Refused because too much waits for the runner: not counted either.
  for (let i = 0; i < 99; i++) await call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI });
  assert.equal(sentCount(), 100);
  assert.equal(await outcome(call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: MINI })), 'tooMany');
  assert.equal(sentCount(), 100);
  // Past the limit, a change is refused before anything of the thread is read.
  for (let i = 0; i < 100; i++) await call(s.ctx, phone.create, { token: TOKEN, text: 'x', runnerId: LAPTOP });
  s.resetReads();
  assert.equal(await outcome(call(s.ctx, phone.update, { token: TOKEN, threadId: 'B', change: { markSeen: true } })), 'rateLimited');
  assert.ok(s.reads() < 5, `refused after ${s.reads()} reads`);

  // A sign-in out of new push addresses: refused, its rows and counters as they were.
  const s2 = await setup();
  for (let i = 0; i < phone.DEVICE_LIMITS.signIn[0].max; i++) await call(s2.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(i), environment: 'production' });
  const before = JSON.stringify([s2.rows('devices'), s2.componentRows('writeLimits')]);
  await assert.rejects(call(s2.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(500), environment: 'production' }), /Too many push registrations for now\. Try again in \d+ hours\./);
  assert.equal(JSON.stringify([s2.rows('devices'), s2.componentRows('writeLimits')]), before);
});

test('247 follow-up: a device\'s viewing note holds a thread id, nothing bigger', async () => {
  const s = await setup();
  await call(s.ctx, phone.registerDevice, { token: TOKEN, apnsToken: apns(1), environment: 'production' });
  assert.equal(await outcome(call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: apns(1), threadId: 'x'.repeat(100_000), open: true })), 'badArgs');
  assert.equal(await outcome(call(s.ctx, phone.setViewing, { token: TOKEN, apnsToken: apns(1), threadId: 'T', open: true })), 'ok');
});

test("a runner key's row too big with its Tasks strip drops the strip before the follow-ups", async () => {
  const s = await setup();
  const closes = Array.from({ length: 40 }, (_, i) => ({ taskId: `t_${i}`, number: i + 1, title: 'x'.repeat(250), on: true }));
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [{ ...thread('B', MINI), next: ['Rename the helper file'], doneTasks: { closes } }] });
  const row = s.rows('threads').find((r) => r.threadId === 'B') as { next?: string[]; doneTasks?: unknown };
  assert.deepEqual(row.next, ['Rename the helper file']);
  assert.equal(row.doneTasks, undefined);
});

test("an older runner's task offers are left off its Tasks strip, which keeps its closes", async () => {
  const s = await setup();
  const closes = [{ taskId: 't_1', number: 1, title: 'Relay keys', on: true }];
  await call(s.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [{ ...thread('B', MINI), next: ['Track: Tidy the rail'], doneTasks: { closes, offers: [{ text: 'Track: Tidy the rail' }] } }] });
  const row = s.rows('threads').find((r) => r.threadId === 'B') as { doneTasks?: unknown };
  assert.deepEqual(row.doneTasks, { closes });
});
