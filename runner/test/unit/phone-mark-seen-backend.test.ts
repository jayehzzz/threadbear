// markSeen from the phone (convex/phone.ts update): coalesced so a client
// re-sending markSeen on a thread that keeps needsYou (such as a pending
// design review) can never flood the runner's per-thread command queue and
// stall later review or reply commands behind it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend, THREAD_BASICS } from '../helpers/convex-memory.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const MINI = 'cb921b2447ea';
const OTHER_KEY = 'tbr_mac-other';
const OTHER = 'deadbeef1234';
const TOKEN = 'phone-token';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const phone = load('phone');

async function setup(threadPatch: Record<string, unknown> = {}) {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  await b.ctx.db.insert('runners', { runnerId: MINI, name: 'mac-mini', version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: Date.now() });
  await b.ctx.db.insert('runnerKeys', { runnerId: OTHER, keyHash: await sha256(OTHER_KEY), name: 'mac-other', createdAt: 1 });
  await b.ctx.db.insert('runners', { runnerId: OTHER, name: 'mac-other', version: 'v', startedAt: 'x', draining: false, threadCount: 0, lastSeenAt: Date.now() });
  await b.ctx.db.insert('tokens', { hash: await sha256(TOKEN), name: 'iphone', kind: 'phone', expiresAt: Date.now() + 1e9, createdAt: Date.now() });
  await call(b.ctx, sync.upsertThreads, {
    key: MINI_KEY,
    threads: [{ ...THREAD_BASICS, threadId: 'T', runnerId: MINI, title: 'T', view: 'inbox', needsYou: true, unread: false, pendingReviews: 1, status: 'idle', ...threadPatch }],
  });
  return b;
}

test('duplicate pending markSeen commands for the same thread coalesce into one command', async () => {
  const b = await setup({ unread: true });
  const id1 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  const id2 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  const id3 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.equal(id2, id1);
  assert.equal(id3, id1);
  assert.equal(b.rows('commands').length, 1);

  // Other updates and review answers are never coalesced with markSeen.
  const starId = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { star: true } });
  const revId = await call(b.ctx, phone.respondReview, { token: TOKEN, threadId: 'T', reviewId: 'r1', revision: 0, draft: { notes: [], pickedIds: ['B'] } });
  assert.notEqual(starId, id1);
  assert.notEqual(revId, id1);
  assert.equal(b.rows('commands').length, 3);
});

test('taken markSeen coalesces until the thread row updates after takenAt', async () => {
  const b = await setup({ unread: false });
  const id1 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id1 });

  // Thread hasn't updated since take: repeat markSeen reuses id1.
  const id2 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.equal(id2, id1);
  assert.equal(b.rows('commands').length, 1);

  // Thread updates after takenAt (e.g. a new message arrived): must queue a fresh markSeen.
  const row = b.rows('threads').find((r) => r.threadId === 'T')!;
  const cmd1 = b.rows('commands').find((r) => r._id === id1)!;
  await b.ctx.db.patch(row._id, { updatedMs: (cmd1.takenAt ?? cmd1.createdAt) + 50, unread: true });

  const id3 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.notEqual(id3, id1);
  assert.equal(b.rows('commands').length, 2);
});

test('done markSeen suppresses repeat no-op markSeen while thread stays read and unchanged, but allows fresh markSeen after update or failure', async () => {
  const b = await setup({ unread: false, needsYou: true, pendingReviews: 1 });
  const id1 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id1 });
  await call(b.ctx, sync.finishCommand, { key: MINI_KEY, commandId: id1, ok: true });

  // Thread is still !unread && !woke and updatedMs <= doneAt: repeat markSeen reuses id1 with no new command.
  const id2 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.equal(id2, id1);
  assert.equal(b.rows('commands').length, 1);

  // Even after another kind of command completes on the thread, markSeen stays coalesced.
  const revId = await call(b.ctx, phone.respondReview, { token: TOKEN, threadId: 'T', reviewId: 'r1', revision: 0, draft: { notes: [], pickedIds: ['B'] } });
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: revId });
  await call(b.ctx, sync.finishCommand, { key: MINI_KEY, commandId: revId, ok: true });
  const id3 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.equal(id3, id1);
  assert.equal(b.rows('commands').length, 2);

  // If the thread row updates after doneAt (e.g. marked unread on Mac), a fresh markSeen is queued.
  const row = b.rows('threads').find((r) => r.threadId === 'T')!;
  const cmd1 = b.rows('commands').find((r) => r._id === id1)!;
  await b.ctx.db.patch(row._id, { updatedMs: (cmd1.doneAt ?? cmd1._creationTime) + 100 });
  const id4 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.notEqual(id4, id1);
  assert.equal(b.rows('commands').length, 3);

  // A failed markSeen never suppresses a retry.
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id4 });
  await call(b.ctx, sync.finishCommand, { key: MINI_KEY, commandId: id4, ok: false, note: 'busy' });
  const id5 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.notEqual(id5, id4);
  assert.equal(b.rows('commands').length, 4);

  // If woke is set on the thread, a fresh markSeen is queued even if unread is false.
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id5 });
  await call(b.ctx, sync.finishCommand, { key: MINI_KEY, commandId: id5, ok: true });
  await b.ctx.db.patch(row._id, { woke: { at: '2026-11-30T07:00:00.000Z' } });
  const id6 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.notEqual(id6, id5);
  assert.equal(b.rows('commands').length, 5);
});

test('a thread moved to another runner does not reuse the old runner\'s markSeen command', async () => {
  const b = await setup({ unread: false });
  const id1 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id1 });
  await call(b.ctx, sync.finishCommand, { key: MINI_KEY, commandId: id1, ok: true });

  const row = b.rows('threads').find((r) => r.threadId === 'T')!;
  await b.ctx.db.patch(row._id, { runnerId: OTHER });
  const id2 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.notEqual(id2, id1);
  assert.equal(b.rows('commands').length, 2);
});

test('a late finishCommand after forceUnread bumped updatedMs between takenAt and doneAt does not suppress markSeen', async () => {
  const b = await setup({ unread: false, needsYou: true });
  const id1 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  await call(b.ctx, sync.takeCommand, { key: MINI_KEY, commandId: id1 });
  const cmd1 = b.rows('commands').find((r) => r._id === id1)!;
  const takenAt = cmd1.takenAt ?? cmd1.createdAt;

  // Thread row updates (e.g. forceUnread set, unread stays false) after takeCommand but before finishCommand commits.
  const row = b.rows('threads').find((r) => r.threadId === 'T')!;
  await b.ctx.db.patch(row._id, { updatedMs: takenAt + 50, needsYou: true, unread: false });

  // Late finishCommand commits with doneAt > updatedMs, while takenAt < updatedMs.
  await call(b.ctx, sync.finishCommand, { key: MINI_KEY, commandId: id1, ok: true });
  await b.ctx.db.patch(id1, { doneAt: takenAt + 100 });

  // Next markSeen must NOT be dropped as covered by id1.
  const id2 = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { markSeen: true } });
  assert.notEqual(id2, id1);
  assert.equal(b.rows('commands').length, 2);
});

// API 156: a note's "Should've shown me" on the website or a phone.
test("an unarchive from the phone carries Quiet inbox's shouldHaveShown verdict to the runner, and no other", async () => {
  const b = await setup({ view: 'den' });
  const id = await call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { unarchive: true, verdict: 'shouldHaveShown' } });
  const cmd = b.rows('commands').find((c) => c._id === id) as { kind: string; args: unknown } | undefined;
  assert.equal(cmd?.kind, 'update');
  assert.deepEqual(cmd?.args, { unarchive: true, verdict: 'shouldHaveShown' });
  await assert.rejects(call(b.ctx, phone.update, { token: TOKEN, threadId: 'T', change: { unarchive: true, verdict: 'worked' } }));
});
