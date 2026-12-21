// The archive's text in Convex (convex/archive.ts, archiveFiles.ts; API
// 151, docs/archive-search-plan.md stage 2), against the backend's own
// functions in the in-memory database (test/helpers/convex-memory.ts):
// uploads through their own route for every key, counted at their real size
// in an allowance of their own, never the pictures'; a runner's own threads
// only; marks; clearing, rewinding and moving; and nothing left behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, claimAndFinish, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';
import { ARCHIVE_FORMAT, MAX_PARTS } from '../../src/archive-format.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const CLOUD_KEY = 'tbr_cloud';
const LAPTOP = 'laptop000001';
const MINI = 'cb921b2447ea';
const CLOUD = 'befe8df8975c';
const DAY = 24 * 60 * 60_000;
const SEAL = 'A'.repeat(43) + '=';
const SHA = (c: string) => c.repeat(64);
// Thread ids of a thread id's shape (runnerAccess.ts isThreadId).
const T = '11111111-aaaa-4000-8000-000000000001';
const M = '22222222-bbbb-4000-8000-000000000002';
const C = '33333333-cccc-4000-8000-000000000003';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const moves = load('moves');
const archive = load('archive');
const { takeUpload } = load('uploads');
const access = load('runnerAccess');
const { countArchive } = load('archiveFiles') as { countArchive: (ctx: unknown, runnerId: string, kind: 'text' | 'index', bytes: number, files: number) => Promise<void> };
const { DEFAULT_TEXT_LIMIT: ARCHIVE_CAP_BYTES, MIN_TEXT_LIMIT, MAX_TEXT_LIMIT, RESEND_BYTES, RUNNER_ARCHIVE_FILES, MIN_TEXT_CHARGE: MIN, withHole } = load('archiveFiles') as { DEFAULT_TEXT_LIMIT: number; MIN_TEXT_LIMIT: number; MAX_TEXT_LIMIT: number; RESEND_BYTES: number; RUNNER_ARCHIVE_FILES: number; MIN_TEXT_CHARGE: number; withHole: (h: Hole[] | undefined, from: number, to: number) => Hole[] };
type Hole = { from: number; to: number; mixed?: boolean };

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  process.env.CONVEX_SITE_URL = 'https://site.example';
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  await b.ctx.db.insert('runnerKeys', { runnerId: CLOUD, keyHash: await sha256(CLOUD_KEY), name: 'cloud', createdAt: 1 });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07' });
  await b.ctx.db.insert('backendMarks', { name: 'limits-2026-11-07-done' });
  for (const runnerId of [LAPTOP, MINI, CLOUD]) {
    await b.ctx.db.insert('runners', { runnerId, name: runnerId, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  }
  return b;
}
type B = Awaited<ReturnType<typeof setup>>;

const thread = (threadId: string, runnerId: string) => ({ threadId, runnerId, ...THREAD_BASICS, title: 'T', view: 'inbox', needsYou: false });
const upsert = (b: B, key: string, threadId: string, runnerId: string) => call(b.ctx, sync.upsertThreads, { key, threads: [thread(threadId, runnerId)] });

// One file through the archive's route, as the runner sends it: a ticket, then the claim and finish the route makes.
async function upload(b: B, key: string, runnerId: string, id: string, bytes: number): Promise<unknown> {
  const url = await call(b.ctx, archive.textUploadUrl, { key, runnerId });
  assert.match(url, /^https:\/\/site\.example\/archive\/upload\?ticket=[0-9a-f]{48}$/);
  const ticket = new URL(url).searchParams.get('ticket');
  return claimAndFinish(b.ctx, archive.claimTextUpload, archive.finishTextUpload, { ticket, storageId: b.file(id, bytes), bytes });
}

const add = (b: B, key: string, runnerId: string, threadId: string, fromSeq: number, toSeq: number, files: { storageId: string; sha256: string }[]) =>
  call(b.ctx, archive.addText, { key, runnerId, threadId, fromSeq, toSeq, rules: 1, format: ARCHIVE_FORMAT, events: toSeq - fromSeq + 1, files });

const usage = (b: B, runnerId: string) => b.rows('archiveUsage').find((u) => u.runnerId === runnerId) ?? { bytes: 0, files: 0 };
const mark = (b: B, threadId: string) => b.rows('archiveMarks').find((m) => m.threadId === threadId);

test('the main Mac uploads through the archive route too: recorded, counted at its real size, never against the pictures', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await upload(b, OWNER, LAPTOP, 'f1', 1000), true);
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, LAPTOP).files], [MIN, 1], 'at least 4 KiB, not the pictures\' 64 KiB');
  assert.equal(await upload(b, OWNER, LAPTOP, 'big', 50_000), true);
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, LAPTOP).files], [MIN + 50_000, 2], 'its real size past that');
  const a = await add(b, OWNER, LAPTOP, T, 0, 9, [{ storageId: 'f1', sha256: SHA('a') }]);
  assert.equal(a.ok, true);
  assert.equal(a.throughSeq, 9);
  assert.deepEqual([a.usage.total, a.usage.cap], [MIN + 50_000, ARCHIVE_CAP_BYTES]);
  assert.equal(mark(b, T)!.throughSeq, 9);
  assert.equal(b.rows('archiveText').length, 1);
  assert.equal(b.rows('runnerStorage').length, 0, 'the pictures allowance untouched');
  assert.equal(b.rows('storageOwners').length, 0);
  // The file is in use: nothing deletes it from under its row.
  assert.equal(await call(b.ctx, { handler: (ctx: unknown) => sync.storageInUse(ctx, 'f1') }, {}), true);
  // A stretch with nothing in it moves the mark alone; the next must start past it.
  assert.equal((await add(b, OWNER, LAPTOP, T, 10, 12, [])).throughSeq, 12);
  assert.equal(b.rows('archiveText').length, 1);
  // Its marks, a page at a time, with the deployment's count. `high` is
  // where stored files reach: the empty stretch didn't raise it.
  const m = await call(b.ctx, archive.textMarks, { key: OWNER, runnerId: LAPTOP });
  assert.deepEqual(m.marks, [{ threadId: T, throughSeq: 12, rules: 1, high: 9, holes: [], rev: 2, num: 1 }]);
  assert.equal(m.usage.total, MIN + 50_000);
  // An empty upload is no file at all.
  assert.equal(await upload(b, OWNER, LAPTOP, 'empty', 0), false);
});

test('an upload never named is deleted after a day and given back, the main Mac\'s too, by pruneFiles', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await upload(b, OWNER, LAPTOP, 'orphan', 2000), true);
  assert.equal(await upload(b, OWNER, LAPTOP, 'kept', 3000), true);
  await add(b, OWNER, LAPTOP, T, 0, 3, [{ storageId: 'kept', sha256: SHA('b') }]);
  assert.equal(usage(b, LAPTOP).bytes, 2 * MIN);
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * DAY;
  try {
    await call(b.ctx, sync.pruneFiles, {});
  } finally {
    Date.now = realNow;
  }
  assert.equal(b.hasFile('orphan'), false);
  assert.equal(b.hasFile('kept'), true, 'a named one stays');
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, LAPTOP).files], [MIN, 1]);
  assert.equal(b.rows('archiveUploads').length, 0, 'their tickets a day old go too');
});

test("a runner key uploads only once the owner allows it, a box key never, and each only its own runner's threads", async () => {
  const b = await setup();
  await upsert(b, MINI_KEY, M, MINI);
  await upsert(b, CLOUD_KEY, C, CLOUD);
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: MINI_KEY, runnerId: MINI })), 'forbidden');
  assert.equal(await outcome(call(b.ctx, archive.allowTextUploads, { key: MINI_KEY, runnerId: MINI, allowed: true })), 'forbidden', 'the owner\'s call');
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  assert.equal(await upload(b, MINI_KEY, MINI, 'm1', 1000), true);
  // Not for another runner, nor its thread: refused, and the file goes.
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: MINI_KEY, runnerId: CLOUD })), 'forbidden');
  const r = await add(b, MINI_KEY, MINI, C, 0, 1, [{ storageId: 'm1', sha256: SHA('c') }]);
  assert.deepEqual(r, { refused: "not this runner's thread" });
  assert.equal(b.hasFile('m1'), false);
  assert.equal(usage(b, MINI).bytes, 0);
  // The owner key is fenced off a runner key's thread, as for its messages.
  assert.equal(await upload(b, OWNER, LAPTOP, 'o1', 1000), true);
  assert.deepEqual(await add(b, OWNER, LAPTOP, M, 0, 1, [{ storageId: 'o1', sha256: SHA('d') }]), { refused: "not this runner's thread" });
  // Nor may one runner name another's upload.
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: CLOUD, allowed: true });
  assert.equal(await upload(b, CLOUD_KEY, CLOUD, 'c1', 1000), true);
  assert.equal(await outcome(add(b, MINI_KEY, MINI, M, 0, 1, [{ storageId: 'c1', sha256: SHA('e') }])), 'forbidden');
  assert.equal(b.hasFile('c1'), true);
  // A box's key calls none of it.
  const box = { owner: false, runnerId: 'box1', box: { id: 'b', threadId: T, keyHash: 'h' } };
  for (const fn of ['textUploadUrl', 'addText', 'dropText', 'textMarks', 'textThread', 'discardText', 'allowTextUploads']) assert.equal(access.mayCall(box, fn), false, fn);
});

test('a stretch must start past the mark; the same one again is answered ok and its new files deleted; a closed thread takes nothing', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  await upload(b, OWNER, LAPTOP, 'a', 100);
  await add(b, OWNER, LAPTOP, T, 0, 5, [{ storageId: 'a', sha256: SHA('a') }]);
  // An answer lost: the same stretch again.
  await upload(b, OWNER, LAPTOP, 'a2', 100);
  const again = await add(b, OWNER, LAPTOP, T, 0, 5, [{ storageId: 'a2', sha256: SHA('a') }]);
  assert.deepEqual([again.ok, again.throughSeq], [true, 5]);
  assert.equal(b.hasFile('a2'), false);
  // Overlapping, and not the same: stale, with the backend's mark.
  await upload(b, OWNER, LAPTOP, 'a3', 100);
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 3, 8, [{ storageId: 'a3', sha256: SHA('f') }]), { stale: true, throughSeq: 5, high: 5, holes: [], rev: 1, num: 1 }, 'about its own mark: rev and holes say so');
  assert.equal(b.hasFile('a3'), false);
  assert.equal(usage(b, LAPTOP).bytes, MIN);
  // Nothing after it claimed where a file still runs on (3..5 is in 0..5): stale, not ok.
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 3, 10, []), { stale: true, throughSeq: 5, high: 5, holes: [], rev: 1, num: 1 });
  assert.equal(mark(b, T)!.throughSeq, 5);
  // Past the mark only by saying so (a gap before a move-in note), and then it's a hole.
  await upload(b, OWNER, LAPTOP, 'a4', 100);
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 9, 9, [{ storageId: 'a4', sha256: SHA('9') }]), { stale: true, throughSeq: 5, high: 5, holes: [], rev: 1, num: 1 });
  assert.equal(b.hasFile('a4'), false);
  await upload(b, OWNER, LAPTOP, 'a6', 100);
  const gap = await call(b.ctx, archive.addText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 9, toSeq: 9, rules: 1, format: ARCHIVE_FORMAT, events: 1, files: [{ storageId: 'a6', sha256: SHA('9') }], gap: true });
  assert.equal(gap.throughSeq, 9);
  assert.deepEqual(mark(b, T)!.holes, [{ from: 6, to: 8 }]);
  // Out of bounds, a format it doesn't know, too many parts, or no thread's id: refused, and its files go.
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 12, 11, []), { refused: 'a stretch of archive text out of bounds' });
  assert.match((await call(b.ctx, archive.addText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 20, toSeq: 21, rules: 1, format: 99, events: 1, files: [] })).refused, /format 99/);
  const many = [];
  for (let i = 0; i < 17; i++) {
    await upload(b, OWNER, LAPTOP, `p${i}`, 100);
    many.push({ storageId: `p${i}`, sha256: SHA('b') });
  }
  assert.equal(many.length, MAX_PARTS + 1);
  assert.ok('refused' in (await add(b, OWNER, LAPTOP, T, 10, 10, many)));
  assert.equal(many.some((f) => b.hasFile(f.storageId)), false, 'the files of a refused stretch go');
  // As many as the runner's packFiles ever makes: taken.
  const most = [];
  for (let i = 0; i < MAX_PARTS; i++) {
    await upload(b, OWNER, LAPTOP, `q${i}`, 100);
    most.push({ storageId: `q${i}`, sha256: SHA('d') });
  }
  assert.deepEqual([(await add(b, OWNER, LAPTOP, T, 10, 10, most)).throughSeq, b.rows('archiveText').filter((r) => r.fromSeq === 10).length], [10, MAX_PARTS]);
  await upload(b, OWNER, LAPTOP, 'nt', 100);
  assert.ok('refused' in (await add(b, OWNER, LAPTOP, 'not a thread!', 0, 0, [{ storageId: 'nt', sha256: SHA('c') }])));
  assert.equal(b.hasFile('nt'), false);
  assert.equal(await outcome(call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: 'not a thread!', fromSeq: 0 })), 'badArgs');
  // The owner key too: no text for an id with no thread.
  await upload(b, OWNER, LAPTOP, 'nothread', 100);
  assert.deepEqual(await add(b, OWNER, LAPTOP, M, 0, 0, [{ storageId: 'nothread', sha256: SHA('a') }]), { refused: "not this runner's thread" });
  assert.equal(b.hasFile('nothread'), false);
  // Its rows going (a takeover's clear): nothing goes in meanwhile.
  await b.ctx.db.insert('threadClears', { threadId: T, runnerId: LAPTOP, clearState: { kind: 'clearing', moving: false, retryAt: Date.now() + 60_000 }, clearStateTimers: [] });
  await upload(b, OWNER, LAPTOP, 'a5', 100);
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 11, 12, [{ storageId: 'a5', sha256: SHA('5') }]), { closed: true });
  assert.equal(b.hasFile('a5'), false);
});

test('the cap and the allowance: past them the URL and the route say later (429), and nothing is charged', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  // Most of the cap in use already (another runner's).
  await b.ctx.db.insert('archiveUsage', { runnerId: MINI, bytes: ARCHIVE_CAP_BYTES - 10_000, files: 1, allowed: true });
  assert.equal(await upload(b, OWNER, LAPTOP, 'fits', 1500), true);
  // Past the cap with this one: refused at the finish, as the route stores first.
  const url = await call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP });
  const ctx = {
    runMutation: (ref: unknown, args: Record<string, unknown>) => call(b.ctx, archive[String(ref).split('.')[2]!], args),
    storage: { store: (blob: Blob) => b.ctx.storage.store(blob), delete: (id: string) => b.ctx.storage.delete(id) },
  };
  const req = { url, method: 'POST', body: new Blob([new Uint8Array(30_000)]).stream(), headers: new Headers({ 'Content-Type': 'application/octet-stream' }) } as unknown as Request;
  const res = (await takeUpload(ctx, req, { maxBytes: 10 * 1024 * 1024, claim: 'internal.archive.claimTextUpload', finish: 'internal.archive.finishTextUpload', refused: 'refused' })) as Response;
  assert.equal(res.status, 429);
  assert.equal(usage(b, LAPTOP).bytes, MIN, 'nothing charged for it');
  assert.equal(b.rows('archiveUploads').filter((u) => u.storageId).length, 1, 'and nothing kept');
  // At the cap: no URL at all, said as "later" for the runner's pause.
  await b.ctx.db.patch(b.rows('archiveUsage').find((u) => u.runnerId === MINI)!._id, { bytes: ARCHIVE_CAP_BYTES });
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP })), 'retryLater');
  // A runner key past its own allowance, the deployment well under its cap.
  await b.ctx.db.patch(b.rows('archiveUsage').find((u) => u.runnerId === MINI)!._id, { bytes: 300 * 1024 * 1024 });
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: MINI_KEY, runnerId: MINI })), 'retryLater');
});

test('dropText takes out every file reaching a seq, gives their bytes back and lowers the mark; from 0 nothing of the thread stays', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  for (const [i, [from, to]] of [
    [0, 4],
    [5, 9],
    [10, 14],
  ].entries()) {
    await upload(b, OWNER, LAPTOP, `t${i}`, 1000);
    await add(b, OWNER, LAPTOP, T, from!, to!, [{ storageId: `t${i}`, sha256: SHA(String(i)) }]);
  }
  // A rewind from seq 7: the file holding 5-9 and the one after go.
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 7 }), { throughSeq: 4, more: false, high: 14, holes: [], rev: 3, num: 1 });
  assert.deepEqual([b.hasFile('t0'), b.hasFile('t1'), b.hasFile('t2')], [true, false, false]);
  assert.equal(usage(b, LAPTOP).bytes, MIN);
  assert.equal(mark(b, T)!.throughSeq, 4);
  // A rewind to the start (`keep`): everything, the mark kept at -1 with how far it had been (API 152).
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true }), { throughSeq: -1, more: false, high: 14, holes: [], rev: 3, num: 1 });
  assert.deepEqual([mark(b, T)!.throughSeq, mark(b, T)!.high, mark(b, T)!.holes], [-1, 14, undefined]);
  // Private now (no `keep`, as an older runner's drop too): the mark goes.
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0 }), { throughSeq: -1, more: false });
  assert.equal(mark(b, T), undefined);
  assert.equal(b.rows('archiveText').length, 0);
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, LAPTOP).files], [0, 0]);
});

test('a thread removed takes its files, their bytes and its mark with it', async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upsert(b, MINI_KEY, M, MINI);
  await upload(b, MINI_KEY, MINI, 'x1', 4000);
  await upload(b, MINI_KEY, MINI, 'x2', 2000);
  await add(b, MINI_KEY, MINI, M, 0, 3, [
    { storageId: 'x1', sha256: SHA('1') },
    { storageId: 'x2', sha256: SHA('2') },
  ]);
  assert.deepEqual(b.rows('archiveText').map((r) => [r.part, r.parts]), [[0, 2], [1, 2]]);
  assert.equal(b.rows('archiveNums').length, 1);
  await call(b.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: [M], runnerId: MINI });
  assert.equal(b.rows('archiveNums').length, 0, 'its number goes with its rows');
  assert.deepEqual([b.hasFile('x1'), b.hasFile('x2')], [false, false]);
  assert.equal(b.rows('archiveText').length, 0);
  assert.equal(mark(b, M), undefined);
  assert.deepEqual([usage(b, MINI).bytes, usage(b, MINI).files], [0, 0]);
  assert.equal(b.rows('runnerStorage').find((u) => u.runnerId === MINI)?.bytes ?? 0, 0);
});

// A whole move, S's and T's steps by their keys (as move-quota-backend.test.ts), its pages run.
async function move(b: B, threadId: string, to: string, fromKey: string, toKey: string): Promise<void> {
  const fn = (f: unknown, args: Record<string, unknown>) => call(b.ctx, f as never, args);
  const { moveId } = await fn(moves.startMove, { key: OWNER, threadId, to });
  await fn(moves.moveInfo, { key: fromKey, moveId, info: { cwd: '/x' } });
  await fn(moves.moveReady, { key: toKey, moveId, plan: { cwd: '/x' }, sealKey: SEAL });
  await fn(moves.moveFrozen, { key: fromKey, moveId });
  const ticket = new URL(await fn(moves.moveChunkUrl, { key: fromKey, moveId })).searchParams.get('ticket');
  const id = b.file(`chunk-${moveId}`);
  if (ticket) assert.equal(await claimAndFinish(b.ctx, sync.claimUpload, sync.finishUpload, { ticket, storageId: id, bytes: 1000 }), true);
  await fn(moves.movePacked, { key: fromKey, moveId, chunks: [id], sha256: 'a'.repeat(64), bytes: 1000 });
  await fn(moves.moveClaim, { key: toKey, moveId });
  await fn(moves.moveDone, { key: toKey, moveId });
  for (let round = 0; round < 100; round++) {
    const next = (b.scheduled as { fn: string; args: Record<string, unknown> }[]).filter((j) => j.fn.endsWith('rehomeRows'));
    b.scheduled.splice(0, b.scheduled.length, ...b.scheduled.filter((j) => !next.includes(j as never)));
    if (!next.length) return;
    for (const j of next) await fn(moves.rehomeRows, j.args);
  }
}

test("a moved thread's files go with it, charged to the new runner, the mark too; one with no room for them drops them and keeps the mark", async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upsert(b, MINI_KEY, M, MINI);
  await upload(b, MINI_KEY, MINI, 'y1', 3000);
  await add(b, MINI_KEY, MINI, M, 0, 7, [{ storageId: 'y1', sha256: SHA('1') }]);
  // To the main Mac (the owner key: no allowance of its own to fit in).
  await move(b, M, LAPTOP, MINI_KEY, OWNER);
  assert.deepEqual(b.rows('archiveText').map((r) => r.runnerId), [LAPTOP]);
  assert.equal(b.hasFile('y1'), true);
  assert.deepEqual([usage(b, MINI).bytes, usage(b, LAPTOP).bytes], [0, MIN]);
  assert.deepEqual([mark(b, M)!.runnerId, mark(b, M)!.throughSeq], [LAPTOP, 7]);
  // The new runner goes on past the mark, and finds it in its marks; not
  // the other's `high`: none of the other's text is a re-send of its own.
  assert.deepEqual((await call(b.ctx, archive.textMarks, { key: OWNER, runnerId: LAPTOP })).marks, [{ threadId: M, throughSeq: 7, rules: 1, holes: [], rev: 1, num: 1 }], 'the num and rev stay with the thread');
  // On to a runner key the owner hasn't allowed: no room, so the file goes,
  // and the mark stays (nothing re-uploads it) saying that stretch is a hole.
  await move(b, M, CLOUD, OWNER, CLOUD_KEY);
  assert.equal(b.rows('archiveText').length, 0);
  assert.equal(b.hasFile('y1'), false);
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, CLOUD).bytes], [0, 0]);
  assert.deepEqual([mark(b, M)!.runnerId, mark(b, M)!.throughSeq], [CLOUD, 7]);
  assert.deepEqual(mark(b, M)!.holes, [{ from: 0, to: 7 }]);
});

test('with the experiment off nothing calls it: a thread cleared or moved, and a file checked, find empty tables and write nothing', async () => {
  const b = await setup();
  await upsert(b, MINI_KEY, M, MINI);
  await move(b, M, LAPTOP, MINI_KEY, OWNER);
  await call(b.ctx, sync.removeThreads, { key: OWNER, threadIds: [M], runnerId: LAPTOP });
  for (const t of ['archiveUploads', 'archiveText', 'archiveMarks', 'archiveUsage']) assert.equal(b.rows(t).length, 0, t);
});

test("dropText takes out a page a call, a stretch's parts never split, and says there is more until there is none", async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  // Stretches of two parts at seqs 0 to 9, then 199 of one: the page's end falls inside seq 9's two.
  const now = Date.now();
  const rows: [number, number, number][] = [];
  for (let seq = 0; seq < 10; seq++) rows.push([seq, 0, 2], [seq, 1, 2]);
  for (let seq = 10; seq < 209; seq++) rows.push([seq, 0, 1]);
  for (const [i, [seq, part, parts]] of rows.entries()) {
    await b.ctx.db.insert('archiveText', { threadId: T, runnerId: LAPTOP, fromSeq: seq, toSeq: seq, part, parts, storageId: b.file(`d${i}`, 100), bytes: 100, events: 1, sha256: SHA('d'), rules: 1, format: ARCHIVE_FORMAT, at: now });
  }
  await b.ctx.db.insert('archiveUsage', { runnerId: LAPTOP, bytes: rows.length * MIN, files: rows.length });
  await b.ctx.db.insert('archiveMarks', { threadId: T, runnerId: LAPTOP, throughSeq: 208, rules: 1, updatedAt: now });
  const first = await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0 });
  assert.deepEqual(first, { throughSeq: 8, more: true, high: 208, holes: [], rev: 0 }, 'the mark kept below what went');
  // Never half a stretch: seq 9 went whole, past the page's 200.
  const left = b.rows('archiveText');
  assert.equal(left.length, 18);
  assert.ok(left.every((r) => r.fromSeq <= 8));
  const second = await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0 });
  assert.deepEqual(second, { throughSeq: -1, more: false });
  assert.equal(b.rows('archiveText').length, 0);
  assert.equal(mark(b, T), undefined, 'without keep (a private thread, an older runner) the mark goes, as in 151');
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, LAPTOP).files], [0, 0]);
});

test("mid-move, the new runner's drop takes out the files and mark still the old runner's; another runner's is refused", async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upsert(b, MINI_KEY, M, MINI);
  await upload(b, MINI_KEY, MINI, 'mm', 1000);
  assert.equal((await add(b, MINI_KEY, MINI, M, 0, 4, [{ storageId: 'mm', sha256: SHA('a') }])).ok, true);
  // switchThread has made it the main Mac's; rehomeRows hasn't run yet.
  const row = b.rows('threads').find((t) => t.threadId === M)!;
  await b.ctx.db.patch(row._id, { runnerId: LAPTOP });
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: MINI_KEY, runnerId: MINI, threadId: M, fromSeq: 0 }), { refused: "not this runner's thread" });
  assert.equal(b.hasFile('mm'), true);
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: M, fromSeq: 0 }), { throughSeq: -1, more: false });
  assert.equal(b.hasFile('mm'), false);
  assert.equal(mark(b, M), undefined);
  assert.equal(usage(b, MINI).bytes, 0, 'given back to the runner it was charged to');
});

test('a stretch never goes over a file still there: no second row at the same place', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  await upload(b, OWNER, LAPTOP, 'k1', 100);
  await add(b, OWNER, LAPTOP, T, 0, 4, [{ storageId: 'k1', sha256: SHA('1') }]);
  // A mark gone with its file still there (a drop part done).
  await b.ctx.db.delete(mark(b, T)!._id);
  await upload(b, OWNER, LAPTOP, 'k2', 100);
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 0, 4, [{ storageId: 'k2', sha256: SHA('2') }]), { stale: true, throughSeq: -1 });
  assert.equal(b.rows('archiveText').length, 1);
  assert.equal(b.hasFile('k2'), false);
});

test('the cap is looked at again when a stretch is named: an upload made before it filled is given back', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await upload(b, OWNER, LAPTOP, 'early', 1000), true);
  // Meanwhile the deployment went past its cap (another runner's moves in).
  await b.ctx.db.insert('archiveUsage', { runnerId: MINI, bytes: ARCHIVE_CAP_BYTES, files: 1, allowed: true });
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 0, 1, [{ storageId: 'early', sha256: SHA('e') }]), { over: true });
  assert.equal(b.hasFile('early'), false);
  assert.equal(usage(b, LAPTOP).bytes, 0);
  assert.equal(b.rows('archiveText').length, 0);
});

test('a runner key not allowed can write no mark, and is shown no deployment total; files count against a limit of their own', async () => {
  const b = await setup();
  await upsert(b, MINI_KEY, M, MINI);
  assert.deepEqual(await add(b, MINI_KEY, MINI, M, 0, 50, []), { notAllowed: true });
  assert.equal(mark(b, M), undefined);
  await b.ctx.db.insert('archiveUsage', { runnerId: LAPTOP, bytes: 12345, files: 1 });
  const m = await call(b.ctx, archive.textMarks, { key: MINI_KEY, runnerId: MINI });
  assert.equal(m.usage.total, undefined);
  assert.equal(m.usage.allowance, 0);
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  assert.equal((await call(b.ctx, archive.textMarks, { key: MINI_KEY, runnerId: MINI })).usage.total, 12345);
  // At its count of files, however few bytes: no more.
  await b.ctx.db.patch(b.rows('archiveUsage').find((u) => u.runnerId === MINI)!._id, { files: RUNNER_ARCHIVE_FILES });
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: MINI_KEY, runnerId: MINI })), 'retryLater');
});

test('a replaced, revoked or audited-away key loses its archive upload switch', async () => {
  const b = await setup();
  const allowed = () => b.rows('archiveUsage').find((u) => u.runnerId === MINI)?.allowed;
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  const made = await call(b.ctx, sync.addRunnerKey, { key: OWNER, runnerId: MINI, name: 'mac-mini', ownerRunnerId: 'm5m5m5m5m5m5', replace: true });
  assert.equal(allowed(), undefined, 'replaced');
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: made.key, runnerId: MINI })), 'forbidden');
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await call(b.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: MINI });
  assert.equal(allowed(), undefined, 'revoked');
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: CLOUD, allowed: true });
  const listed = (await call(b.ctx, sync.audit, { key: OWNER, section: 'runnerKeys' })).rows as { kind: string; id: string; version: string; runnerId: string }[];
  const row = listed.find((r) => r.runnerId === CLOUD)!;
  assert.equal(await call(b.ctx, sync.auditRemove, { key: OWNER, rows: [{ kind: row.kind, id: row.id, version: row.version }] }), 1);
  assert.equal(b.rows('archiveUsage').find((u) => u.runnerId === CLOUD)?.allowed, undefined, 'audited away');
});

test('throwing away an upload gives back its bytes, never its place in the hourly count of URLs', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  await upload(b, OWNER, LAPTOP, 'r0', 100);
  await add(b, OWNER, LAPTOP, T, 0, 0, [{ storageId: 'r0', sha256: SHA('0') }]);
  await upload(b, OWNER, LAPTOP, 'r1', 100);
  // A repeat (discarded), then a drop: both files go, both tickets stay.
  await add(b, OWNER, LAPTOP, T, 0, 0, [{ storageId: 'r1', sha256: SHA('1') }]);
  await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0 });
  assert.deepEqual([b.hasFile('r0'), b.hasFile('r1')], [false, false]);
  assert.equal(b.rows('archiveUploads').length, 2);
  assert.equal(usage(b, LAPTOP).bytes, 0);
  // 598 more in the hour: the 601st URL is refused.
  for (let i = 0; i < 598; i++) await b.ctx.db.insert('archiveUploads', { ticketHash: `h${i}`, runnerId: LAPTOP, issuedAt: Date.now() });
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP })), 'rateLimited');
});

test("a runner purged takes its archive with it: files of threads already gone, marks, tickets, counts; and a thread id with text left is no other runner's to claim", async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: CLOUD, allowed: true });
  await upsert(b, CLOUD_KEY, C, CLOUD);
  await upload(b, CLOUD_KEY, CLOUD, 'c1', 1000);
  await add(b, CLOUD_KEY, CLOUD, C, 0, 2, [{ storageId: 'c1', sha256: SHA('c') }]);
  await upload(b, CLOUD_KEY, CLOUD, 'c2', 1000);
  // Another of its threads now the mini's, a move stuck before its text reached the mark: the number is the thread's, and stays.
  const D = '55555555-eeee-4000-8000-000000000001';
  await upsert(b, CLOUD_KEY, D, CLOUD);
  await upload(b, CLOUD_KEY, CLOUD, 'd1', 1000);
  await add(b, CLOUD_KEY, CLOUD, D, 0, 1, [{ storageId: 'd1', sha256: SHA('d') }]);
  await b.ctx.db.patch(b.rows('threads').find((t) => t.threadId === D)!._id, { runnerId: MINI });
  const dNum = b.rows('archiveNums').find((r) => r.threadId === D)!.num;
  // Its thread row gone some other way: the text is left over.
  await b.ctx.db.delete(b.rows('threads').find((t) => t.threadId === C)!._id);
  // Not another runner's id to take up meanwhile.
  await call(b.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [thread(C, MINI)] }).catch(() => undefined);
  assert.equal(b.rows('threads').some((t) => t.threadId === C), false);
  await call(b.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: CLOUD });
  for (let i = 0; i < 20; i++) if ((await call(b.ctx, sync.purgeRunner, { key: OWNER, runnerId: CLOUD })).done) break;
  for (const t of ['archiveText', 'archiveMarks', 'archiveUploads', 'archiveUsage']) assert.equal(b.rows(t).filter((r) => r.runnerId === CLOUD).length, 0, t);
  assert.deepEqual(b.rows('archiveNums').map((r) => [r.threadId, r.num]), [[D, dNum]], "its own threads' numbers go, the moved one's stays");
  assert.deepEqual([b.hasFile('c1'), b.hasFile('c2')], [false, false]);
});

// ---- the stage 2 review, round 2

test("a thread's mark, or why it won't take any, asked before anything of it is uploaded", async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  await upsert(b, CLOUD_KEY, C, CLOUD);
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: OWNER, runnerId: LAPTOP, threadId: T }), { throughSeq: -1 });
  await upload(b, OWNER, LAPTOP, 'a', 100);
  await add(b, OWNER, LAPTOP, T, 0, 4, [{ storageId: 'a', sha256: SHA('a') }]);
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: OWNER, runnerId: LAPTOP, threadId: T }), { throughSeq: 4, rules: 1, high: 4, holes: [], rev: 1, num: 1 });
  // Another runner's, one that isn't there, and a closed id.
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: MINI_KEY, runnerId: MINI, threadId: C }), { refused: "not this runner's thread" });
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: MINI_KEY, runnerId: MINI, threadId: M }), { refused: "not this runner's thread" });
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: OWNER, runnerId: LAPTOP, threadId: M }), { refused: "not this runner's thread" });
  assert.equal(await outcome(call(b.ctx, archive.textThread, { key: MINI_KEY, runnerId: CLOUD, threadId: C })), 'forbidden');
  // A closed id: said so to the owner key, whose thread it still is; a runner
  // key's is no longer its own once it's going, and another's closed id is
  // refused like any other of another's (whether it's closed isn't told).
  for (const [threadId, runnerId] of [[T, LAPTOP], [C, CLOUD]] as const) {
    await b.ctx.db.insert('threadClears', { threadId, runnerId, clearState: { kind: 'clearing', moving: false, retryAt: Date.now() + 60_000 }, clearStateTimers: [] });
  }
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: OWNER, runnerId: LAPTOP, threadId: T }), { closed: true });
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: MINI_KEY, runnerId: MINI, threadId: C }), { refused: "not this runner's thread" });
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: CLOUD_KEY, runnerId: CLOUD, threadId: C }), { refused: "not this runner's thread" });
});

test("a stretch half uploaded is deleted at once and given back; one a stretch names, or another runner's, is left", async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  await upload(b, OWNER, LAPTOP, 'named', 100);
  await add(b, OWNER, LAPTOP, T, 0, 0, [{ storageId: 'named', sha256: SHA('a') }]);
  await upload(b, OWNER, LAPTOP, 'half', 100);
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upload(b, MINI_KEY, MINI, 'theirs', 100);
  assert.equal(usage(b, LAPTOP).bytes, 2 * MIN);
  await call(b.ctx, archive.discardText, { key: OWNER, runnerId: LAPTOP, storageIds: ['named', 'half', 'theirs'] });
  assert.deepEqual([b.hasFile('named'), b.hasFile('half'), b.hasFile('theirs')], [true, false, true]);
  assert.deepEqual([usage(b, LAPTOP).bytes, usage(b, LAPTOP).files], [MIN, 1]);
  assert.equal(usage(b, MINI).bytes, MIN);
  assert.equal(b.rows('archiveUploads').length, 3, 'its ticket kept for the hourly count');
});

test('past 100 holes the closest two are joined and said to be mixed, so stored text inside is never taken for missing', () => {
  let holes: Hole[] | undefined;
  for (let i = 0; i < 101; i++) holes = withHole(holes, i * 10, i * 10 + 2);
  assert.equal(holes!.length, 100);
  const joined = holes!.filter((h) => h.mixed);
  assert.equal(joined.length, 1);
  assert.equal(joined[0]!.to - joined[0]!.from, 12, 'two holes and the stored seqs between');
  assert.ok(holes!.filter((h) => !h.mixed).every((h) => h.to - h.from === 2), 'the rest exactly as they were');
  // Joined again with its neighbour: still said.
  holes = withHole(holes, joined[0]!.to + 1, joined[0]!.to + 1);
  assert.equal(holes.find((h) => h.from === joined[0]!.from)!.mixed, true);
});

// ---- stage 3: the archive's limits and re-sends (API 152)

// A file through the route, its ticket asked as a re-send of the thread up to `toSeq`.
async function uploadAgain(b: B, key: string, runnerId: string, id: string, bytes: number, threadId: string, toSeq: number): Promise<unknown> {
  const url = await call(b.ctx, archive.textUploadUrl, { key, runnerId, resend: { threadId, toSeq } });
  return claimAndFinish(b.ctx, archive.claimTextUpload, archive.finishTextUpload, { ticket: new URL(url).searchParams.get('ticket'), storageId: b.file(id, bytes), bytes });
}
const setLimit = (b: B, key: string, text: number | null) => call(b.ctx, archive.setLimits, { key, text });
const MiB = 1024 * 1024;

test("only the owner key sees and sets the archive's text limit, within bounds, and back to the default", async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  assert.equal(await outcome(setLimit(b, MINI_KEY, 10 * 1024 * MiB)), 'forbidden');
  assert.equal(await outcome(call(b.ctx, archive.textLimits, { key: MINI_KEY })), 'forbidden');
  assert.equal(b.rows('archiveSettings').length, 0);
  const l = await call(b.ctx, archive.textLimits, { key: OWNER });
  assert.deepEqual([l.text, l.isDefault, l.textTotal], [ARCHIVE_CAP_BYTES, true, 0]);
  // Under Free's 1 GB with the re-send margin, two runners' pictures and a move's room.
  assert.equal(ARCHIVE_CAP_BYTES, 450 * MiB);
  assert.ok(ARCHIVE_CAP_BYTES + RESEND_BYTES + 2 * 150 * MiB + 120 * MiB < 1e9);
  const set = await setLimit(b, OWNER, 10 * 1024 * MiB);
  assert.deepEqual([set.text, set.isDefault], [10 * 1024 * MiB, false]);
  for (const bad of [MIN_TEXT_LIMIT - 1, MAX_TEXT_LIMIT + 1, 100.5, -1, 0]) assert.equal(await outcome(setLimit(b, OWNER, bad)), 'badArgs', String(bad));
  assert.equal((await call(b.ctx, archive.textLimits, { key: OWNER })).text, 10 * 1024 * MiB, 'a bad value changes nothing');
  // A runner key's usage says the limit too, once it's allowed; the unallowed see no totals.
  await upsert(b, MINI_KEY, M, MINI);
  const marks = await call(b.ctx, archive.textMarks, { key: MINI_KEY, runnerId: MINI });
  assert.deepEqual([marks.usage.limit, marks.usage.cap, marks.usage.textTotal], [10 * 1024 * MiB, 10 * 1024 * MiB, 0]);
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: false });
  const hidden = await call(b.ctx, archive.textMarks, { key: MINI_KEY, runnerId: MINI });
  assert.deepEqual([hidden.usage.total, hidden.usage.textTotal, hidden.usage.limit], [undefined, undefined, undefined]);
  // Nor the owner's setting under its old name: the default there.
  assert.equal(hidden.usage.cap, ARCHIVE_CAP_BYTES);
  // The usage alone says the same as the marks' (152).
  assert.deepEqual(await call(b.ctx, archive.textUsage, { key: MINI_KEY, runnerId: MINI }), hidden.usage);
  assert.equal((await setLimit(b, OWNER, null)).isDefault, true);
  assert.equal(b.rows('archiveSettings').length, 0);
});

test('at the limit new text is refused while a drop and its re-send up to the mark\'s high go through; past high is new text; the re-send ceiling holds', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await upload(b, OWNER, LAPTOP, 't0', 1000), true);
  await add(b, OWNER, LAPTOP, T, 0, 4, [{ storageId: 't0', sha256: SHA('0') }]);
  assert.equal(await upload(b, OWNER, LAPTOP, 't1', 1000), true);
  await add(b, OWNER, LAPTOP, T, 5, 9, [{ storageId: 't1', sha256: SHA('9') }]);
  // The rest of the deployment's text fills the limit.
  await setLimit(b, OWNER, MIN_TEXT_LIMIT);
  await b.ctx.db.insert('archiveUsage', { runnerId: CLOUD, bytes: MIN_TEXT_LIMIT, files: 1 });
  assert.equal(await outcome(upload(b, OWNER, LAPTOP, 'new', 1000)), 'retryLater', 'new text waits');
  // A redo: the drop is never checked against the limit...
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 5 }), { throughSeq: 4, more: false, high: 9, holes: [], rev: 2, num: 1 });
  // ...and its re-send up to `high` goes, by Convex's own mark.
  assert.equal(await uploadAgain(b, OWNER, LAPTOP, 'again', 1000, T, 9), true);
  assert.equal(await uploadAgain(b, OWNER, LAPTOP, 'sneak', 1000, T, 9), true);
  const ok = await add(b, OWNER, LAPTOP, T, 5, 9, [{ storageId: 'again', sha256: SHA('1') }]);
  assert.deepEqual([ok.ok, ok.throughSeq, ok.high], [true, 9, 9]);
  // Held again, it's no re-send: only a stretch past what Convex holds and up to `high` is.
  assert.equal(await outcome(uploadAgain(b, OWNER, LAPTOP, 'held', 1000, T, 9)), 'retryLater');
  // Past `high` is new text, whatever the caller says: its ticket is an ordinary one...
  assert.equal(await outcome(uploadAgain(b, OWNER, LAPTOP, 'past', 1000, T, 12)), 'retryLater');
  // ...and a re-send's upload named in a stretch past `high` is refused as over, and deleted.
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 10, 12, [{ storageId: 'sneak', sha256: SHA('2') }]), { over: true });
  assert.equal(b.hasFile('sneak'), false);
  // Another runner's thread's mark doesn't make this runner's upload a re-send.
  await upsert(b, MINI_KEY, M, MINI);
  await b.ctx.db.insert('archiveMarks', { threadId: M, runnerId: MINI, throughSeq: 50, high: 50, updatedAt: 1 });
  assert.equal(await outcome(uploadAgain(b, OWNER, LAPTOP, 'theirs', 1000, M, 10)), 'retryLater');
  // Repeated re-sends never climb past the limit and RESEND_BYTES: 8 MiB files, as many as fit.
  await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 5, keep: true });
  let n = 0;
  for (; n < 20; n++) if ((await outcome(uploadAgain(b, OWNER, LAPTOP, `r${n}`, 8 * MiB, T, 9).then((r) => (r === true ? undefined : Promise.reject(Object.assign(new Error('later'), { data: { kind: 'refused' } })))))) !== 'ok') break;
  const total = b.rows('archiveUsage').reduce((x, u) => x + u.bytes, 0);
  assert.ok(n > 0 && n < 20 && total <= MIN_TEXT_LIMIT + RESEND_BYTES, `${n} re-sends, ${total} bytes`);
  // A file that won't fit, its size said with the ticket (152), is refused before its body goes; a small one still fits.
  const ticket = (bytes: number) => call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP, resend: { threadId: T, toSeq: 9 }, bytes });
  assert.equal(await outcome(ticket(8 * MiB)), 'retryLater');
  assert.equal(await outcome(ticket(1000)), 'ok');
  assert.equal(await outcome(ticket(11 * MiB)), 'badArgs', 'no file is that big');
  // Never named, they aren't parked past the limit for a day: each goes an hour after it came.
  const expiring = (b.scheduled as { fn: string; args: Record<string, unknown> }[]).filter((j) => j.fn.includes('expireResend'));
  assert.ok(expiring.length >= n, `${expiring.length} expiries for ${n} re-sends`);
  for (const j of expiring) await call(b.ctx, archive.expireResend, j.args);
  assert.equal(b.rows('archiveUsage').reduce((x, u) => x + u.bytes, 0), total - n * 8 * MiB);
  assert.equal(b.hasFile('r0'), false);
  // One named in time stays: its expiry finds it attached.
  assert.equal(b.hasFile('t0'), true);
});

test('the re-send margin is minted by nothing but stored text: no empty stretch, another runner, or a move gives it', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  // An empty stretch reaching far: the mark moves, `high` doesn't, and a drop to 0 keeps no mark.
  assert.equal((await call(b.ctx, archive.addText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, toSeq: 2 ** 40, rules: 1, format: ARCHIVE_FORMAT, events: 1, files: [] })).ok, true);
  assert.equal(mark(b, T)!.high, undefined);
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true }), { throughSeq: -1, more: false });
  assert.equal(mark(b, T), undefined);
  // So at the limit nothing of it is a re-send.
  await setLimit(b, OWNER, MIN_TEXT_LIMIT);
  await b.ctx.db.insert('archiveUsage', { runnerId: CLOUD, bytes: MIN_TEXT_LIMIT, files: 1 });
  assert.equal(await outcome(uploadAgain(b, OWNER, LAPTOP, 'forged', 1000, T, 10)), 'retryLater');
  // addText checks the mark's runner as the ticket does: a mark of another
  // runner's (mid-move) makes no upload of this one's a re-send.
  await setLimit(b, OWNER, null);
  assert.equal(await upload(b, OWNER, LAPTOP, 'early', 1000), true);
  await setLimit(b, OWNER, MIN_TEXT_LIMIT);
  await b.ctx.db.insert('archiveMarks', { threadId: T, runnerId: MINI, throughSeq: -1, high: 50, updatedAt: 1 });
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 0, 9, [{ storageId: 'early', sha256: SHA('e') }]), { over: true });
});

test('a limit lowered under what is stored deletes nothing and holds back no drop; raised, new text goes at once', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  for (let i = 0; i < 3; i++) {
    assert.equal(await upload(b, OWNER, LAPTOP, `f${i}`, 1000), true);
    await add(b, OWNER, LAPTOP, T, i * 10, i * 10 + 9, [{ storageId: `f${i}`, sha256: SHA(String(i)) }]);
  }
  // Another runner's text: past the limit about to be set.
  await b.ctx.db.insert('archiveUsage', { runnerId: CLOUD, bytes: 100 * MiB, files: 100 });
  await setLimit(b, OWNER, MIN_TEXT_LIMIT);
  assert.equal(b.rows('archiveText').length, 3, 'nothing deleted');
  assert.equal(await outcome(upload(b, OWNER, LAPTOP, 'new', 1000)), 'retryLater');
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 20 }), { throughSeq: 19, more: false, high: 29, holes: [], rev: 3, num: 1 });
  await setLimit(b, OWNER, 1024 * MiB);
  assert.equal(await upload(b, OWNER, LAPTOP, 'new2', 1000), true);
  assert.equal((await add(b, OWNER, LAPTOP, T, 20, 35, [{ storageId: 'new2', sha256: SHA('e') }])).high, 35);
});

test("a drop to the start keeps the mark at -1 with its high; textThread, textMarks and addText take it as nothing held", async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await upload(b, OWNER, LAPTOP, 'a', 1000), true);
  await add(b, OWNER, LAPTOP, T, 0, 9, [{ storageId: 'a', sha256: SHA('a') }]);
  await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true });
  // textThread and textMarks: -1, with high.
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: OWNER, runnerId: LAPTOP, threadId: T }), { throughSeq: -1, rules: 1, high: 9, holes: [], rev: 1, num: 1 });
  assert.deepEqual((await call(b.ctx, archive.textMarks, { key: OWNER, runnerId: LAPTOP })).marks, [{ threadId: T, throughSeq: -1, rules: 1, high: 9, holes: [], rev: 1, num: 1 }]);
  // addText: the next stretch starts at 0, a re-send; one starting past 0 needs `gap`.
  assert.equal(await upload(b, OWNER, LAPTOP, 'b', 1000), true);
  assert.deepEqual(await add(b, OWNER, LAPTOP, T, 3, 5, [{ storageId: 'b', sha256: SHA('b') }]), { stale: true, throughSeq: -1, high: 9, holes: [], rev: 1, num: 1 });
  assert.equal(await upload(b, OWNER, LAPTOP, 'c', 1000), true);
  const ok = await add(b, OWNER, LAPTOP, T, 0, 5, [{ storageId: 'c', sha256: SHA('c') }]);
  assert.deepEqual([ok.ok, ok.throughSeq, ok.high], [true, 5, 9]);
  // An answer lost of a drop to -1, asked again: the same answer.
  await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true });
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true }), { throughSeq: -1, more: false, high: 9, holes: [], rev: 2, num: 1 });
  // A thread removed takes its kept mark with it.
  await call(b.ctx, sync.removeThreads, { key: OWNER, threadIds: [T], runnerId: LAPTOP });
  assert.equal(mark(b, T), undefined);
});

test("mid-move, an empty stretch from the thread's new runner doesn't carry the old runner's high over", async () => {
  const b = await setup();
  // The thread is the main Mac's now; the move hasn't reached its mark, still the mini's with high 1000.
  await upsert(b, OWNER, T, LAPTOP);
  await b.ctx.db.insert('archiveMarks', { threadId: T, runnerId: MINI, throughSeq: 1000, high: 1000, updatedAt: 1 });
  assert.equal((await add(b, OWNER, LAPTOP, T, 1001, 1001, [])).ok, true);
  assert.deepEqual([mark(b, T)!.runnerId, mark(b, T)!.high], [LAPTOP, undefined]);
  // So its drop to nothing keeps no mark, and nothing of it is a re-send.
  await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true });
  assert.equal(mark(b, T), undefined);
});


// ---- stage 3 A2: rev, nums, uploadedBy, kind, and what A1's last review left

test("mid-move, textThread and dropText tell the caller nothing of the other runner's mark but how far it holds", async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  await b.ctx.db.insert('archiveMarks', { threadId: T, runnerId: MINI, throughSeq: 5, rules: 1, high: 50, rev: 7, updatedAt: 1 });
  assert.deepEqual(await call(b.ctx, archive.textThread, { key: OWNER, runnerId: LAPTOP, threadId: T }), { throughSeq: 5, rules: 1 });
  assert.deepEqual(await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 3, keep: true }), { throughSeq: 2, more: false });
});

test('rev rises with every stretch recorded, across threads and runners; on its rows and mark; kept through a drop to -1', async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upsert(b, OWNER, T, LAPTOP);
  await upsert(b, MINI_KEY, M, MINI);
  const revs: number[] = [];
  for (const [key, runnerId, threadId, from, id] of [
    [OWNER, LAPTOP, T, 0, 'r1'],
    [MINI_KEY, MINI, M, 0, 'r2'],
    [OWNER, LAPTOP, T, 5, 'r3'],
    [MINI_KEY, MINI, M, 5, 'r4'],
  ] as const) {
    assert.equal(await upload(b, key, runnerId, id, 1000), true);
    const a = await add(b, key, runnerId, threadId, from, from + 4, [{ storageId: id, sha256: SHA('a') }]);
    revs.push(a.rev);
    assert.equal(b.rows('archiveText').find((r) => r.storageId === id)!.rev, a.rev);
    assert.equal(b.rows('archiveText').find((r) => r.storageId === id)!.uploadedBy, runnerId);
    assert.equal(mark(b, threadId)!.rev, a.rev);
  }
  assert.deepEqual(revs, [1, 2, 3, 4]);
  // An empty stretch moves the mark, and takes one too.
  assert.equal((await add(b, OWNER, LAPTOP, T, 10, 12, [])).rev, 5);
  // A drop to -1 keeps the mark's rev (and high); what goes again takes a new one.
  const d = await call(b.ctx, archive.dropText, { key: OWNER, runnerId: LAPTOP, threadId: T, fromSeq: 0, keep: true });
  assert.deepEqual([d.throughSeq, d.rev, d.high], [-1, 5, 9]);
  assert.equal(await upload(b, OWNER, LAPTOP, 'r5', 1000), true);
  assert.equal((await add(b, OWNER, LAPTOP, T, 0, 4, [{ storageId: 'r5', sha256: SHA('a') }])).rev, 6);
});

test('a thread is numbered once, by addText or nums, never two threads one number; nums is deduped, bounded and the runner\'s own', async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upsert(b, OWNER, T, LAPTOP);
  await upsert(b, OWNER, C, LAPTOP);
  await upsert(b, MINI_KEY, M, MINI);
  // Stage 2's marks have no number: nums gives one, once.
  await b.ctx.db.insert('archiveMarks', { threadId: C, runnerId: LAPTOP, throughSeq: 3, updatedAt: 1 });
  const nums = (key: string, runnerId: string, threadIds: string[]) => call(b.ctx, archive.nums, { key, runnerId, threadIds });
  assert.deepEqual(await nums(OWNER, LAPTOP, [C, C, T, 'not-a-thread']), [{ threadId: C, num: 1 }], 'deduped; T has no mark yet');
  assert.deepEqual(await nums(OWNER, LAPTOP, [C]), [{ threadId: C, num: 1 }], 'never given again');
  assert.equal((await add(b, OWNER, LAPTOP, T, 0, 2, [])).num, 2);
  assert.deepEqual(await nums(OWNER, LAPTOP, [T]), [{ threadId: T, num: 2 }]);
  // Another runner's thread: nothing, and nothing given.
  assert.equal(await upload(b, MINI_KEY, MINI, 'm1', 1000), true);
  const am = await add(b, MINI_KEY, MINI, M, 0, 2, [{ storageId: "m1", sha256: SHA("d") }]);
  assert.equal(am.num, 3, JSON.stringify(am));
  assert.deepEqual(await nums(OWNER, LAPTOP, [M]), []);
  assert.deepEqual(await nums(MINI_KEY, LAPTOP, [T]).catch((e) => e.data?.kind), 'forbidden');
  assert.equal(await outcome(nums(OWNER, LAPTOP, Array.from({ length: 201 }, () => T))), 'badArgs');
  assert.equal(new Set(b.rows('archiveNums').map((r) => r.num)).size, b.rows('archiveNums').length);
  // A move keeps the number (it's the thread's), and uploadedBy.
  await move(b, M, LAPTOP, MINI_KEY, OWNER);
  assert.deepEqual(await nums(OWNER, LAPTOP, [M]), [{ threadId: M, num: 3 }]);
  assert.deepEqual(b.rows('archiveText').filter((r) => r.threadId === M).map((r) => [r.runnerId, r.uploadedBy]), [[LAPTOP, MINI]]);
});

test('kind: text counts as text, index as index, stage 2 uploads with none as text; totals sum both', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await upload(b, OWNER, LAPTOP, 't1', 10_000), true);
  assert.equal(b.rows('archiveUploads')[0]!.kind, 'text');
  // An index part's upload row (piece B issues them) and a stage 2 one with no kind, both unnamed.
  await b.ctx.db.insert('archiveUploads', { ticketHash: 'h1', runnerId: LAPTOP, issuedAt: Date.now(), storageId: b.file('i1', 20_000), bytes: 20_000, kind: 'index' });
  await b.ctx.db.insert('archiveUploads', { ticketHash: 'h2', runnerId: LAPTOP, issuedAt: Date.now(), storageId: b.file('o1', 30_000), bytes: 30_000 });
  const row = usage(b, LAPTOP) as { bytes: number; files: number; _id: string };
  await b.ctx.db.patch(row._id, { bytes: 10_000 + 30_000, files: 2, indexBytes: 20_000, indexFiles: 1 });
  const u = (await call(b.ctx, archive.textUsage, { key: OWNER, runnerId: LAPTOP })) as Record<string, number>;
  assert.deepEqual([u.bytes, u.indexBytes, u.total, u.textTotal, u.indexCeiling], [40_000, 20_000, 60_000, 40_000, Math.floor(1.1 * ARCHIVE_CAP_BYTES)]);
  // Discarded: each counts its own kind down.
  await call(b.ctx, archive.discardText, { key: OWNER, runnerId: LAPTOP, storageIds: ['i1', 'o1', 't1'] });
  const after = usage(b, LAPTOP) as { bytes: number; files: number; indexBytes?: number; indexFiles?: number };
  assert.deepEqual([after.bytes, after.files, after.indexBytes, after.indexFiles], [0, 0, 0, 0]);
  // An index upload is never a stretch's text.
  await b.ctx.db.insert('archiveUploads', { ticketHash: 'h3', runnerId: LAPTOP, issuedAt: Date.now(), storageId: b.file('i2', 5000), bytes: 5000, kind: 'index' });
  const ai = await add(b, OWNER, LAPTOP, T, 0, 2, [{ storageId: "i2", sha256: SHA("e") }]).catch((e) => e.data?.kind);
  assert.equal(ai, 'forbidden', JSON.stringify(ai));
  // Refused before any exit that deletes what it names: a stretch out of
  // bounds, or a repeat of one already recorded, leaves the index upload be.
  assert.equal(await outcome(add(b, OWNER, LAPTOP, T, 2, 1, [{ storageId: 'i2', sha256: SHA('e') }])), 'forbidden');
  assert.equal(await upload(b, OWNER, LAPTOP, 't2', 4000), true);
  assert.ok('ok' in (await add(b, OWNER, LAPTOP, T, 0, 2, [{ storageId: 't2', sha256: SHA('d') }])));
  assert.equal(await outcome(add(b, OWNER, LAPTOP, T, 0, 2, [{ storageId: 'i2', sha256: SHA('d') }])), 'forbidden');
  assert.ok(b.hasFile('i2'), 'the index upload is still there');
  // The owner's limits say the text alone, as usage's textTotal does.
  const textRow = usage(b, LAPTOP) as { _id: string };
  await b.ctx.db.patch(textRow._id, { indexBytes: 50_000, indexFiles: 1 });
  assert.equal((await call(b.ctx, archive.textLimits, { key: OWNER })).textTotal, (usage(b, LAPTOP) as { bytes: number }).bytes);
});

// A seeded random number generator (mulberry32): the same run each time.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

test('the counters are what is stored, per runner and per kind, after any mix of uploads, size corrections, discards, prunes, drops, moves (with room and without), numbers, clears and purges (seeded)', async () => {
  for (const seed of [1, 2, 3]) {
    const r = rng(seed);
    const pick = <X,>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)]!;
    const b = await setup();
    await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
    // The cloud runner's key isn't allowed to upload: a move to it has no room, its files go.
    const keyOf: Record<string, string> = { [LAPTOP]: OWNER, [MINI]: MINI_KEY, [CLOUD]: CLOUD_KEY };
    // Live threads and whose they are; each clear retires an id for good.
    const owner = new Map<string, string>();
    let nextThread = 0;
    const newThread = async () => {
      const id = `44444444-dddd-4000-8000-${String(++nextThread).padStart(12, '0')}`;
      const runnerId = pick([LAPTOP, MINI]);
      await upsert(b, keyOf[runnerId]!, id, runnerId);
      owner.set(id, runnerId);
    };
    for (let i = 0; i < 3; i++) await newThread();
    const seen = { add: 0, drop: 0, moved: 0, noRoom: 0, pruned: 0, indexGone: 0, corrected: 0, nums: 0, cleared: 0 };
    let n = 0;
    const file = () => `f${seed}-${++n}`;
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;
    const check = (step: string) => {
      for (const runnerId of [LAPTOP, MINI, CLOUD]) {
        const want = { bytes: 0, files: 0, indexBytes: 0, indexFiles: 0 };
        for (const t of b.rows('archiveText').filter((x) => x.runnerId === runnerId)) {
          want.bytes += Math.max(MIN, t.bytes);
          want.files++;
          assert.ok(b.hasFile(t.storageId), `${step}: a row's file is stored`);
        }
        for (const u of b.rows('archiveUploads').filter((x) => x.runnerId === runnerId && x.storageId && !x.attachedAt)) {
          if ((u.kind ?? 'text') === 'index') {
            want.indexBytes += Math.max(MIN, u.bytes ?? 0);
            want.indexFiles++;
          } else {
            want.bytes += Math.max(MIN, u.bytes ?? 0);
            want.files++;
          }
        }
        const row = b.rows('archiveUsage').find((x) => x.runnerId === runnerId);
        assert.deepEqual({ bytes: row?.bytes ?? 0, files: row?.files ?? 0, indexBytes: row?.indexBytes ?? 0, indexFiles: row?.indexFiles ?? 0 }, want, `seed ${seed}, ${step}, ${runnerId}`);
      }
      const nums = b.rows('archiveNums').map((x) => x.num);
      assert.equal(new Set(nums).size, nums.length, `${step}: one number one thread`);
      // A number only for a thread still here: a clear takes it.
      for (const x of b.rows('archiveNums')) assert.ok(owner.has(x.threadId), `${step}: a cleared thread's number is gone`);
    };
    try {
      for (let step = 0; step < 200; step++) {
        const op = pick(['upload', 'upload', 'mismatch', 'add', 'add', 'add', 'index', 'discard', 'drop', 'drop', 'drop', 'move', 'move', 'nums', 'clear', 'prune', 'thread'] as const);
        const live = [...owner.keys()];
        const threadId = live.length ? pick(live) : undefined;
        const runnerId = threadId ? owner.get(threadId)! : pick([LAPTOP, MINI]);
        const key = keyOf[runnerId]!;
        // The cloud runner uploads nothing (not allowed): its threads only drop, move, clear and number.
        const uploader = runnerId === CLOUD ? pick([LAPTOP, MINI]) : runnerId;
        const indexRows = () => b.rows('archiveUploads').filter((u) => u.kind === 'index').length;
        const indexBefore = indexRows();
        if (op === 'thread') await newThread();
        else if (op === 'upload') await upload(b, keyOf[uploader]!, uploader, file(), 1 + Math.floor(r() * 20_000));
        else if (op === 'mismatch') {
          // The route counted what it was told; the file is another size: addText puts it right.
          const url = await call(b.ctx, archive.textUploadUrl, { key: keyOf[uploader]!, runnerId: uploader });
          const ticket = new URL(url).searchParams.get('ticket');
          await claimAndFinish(b.ctx, archive.claimTextUpload, archive.finishTextUpload, { ticket, storageId: b.file(file(), 5000 + Math.floor(r() * 20_000)), bytes: 1 + Math.floor(r() * 3000) });
        } else if (op === 'index') {
          const size = 1 + Math.floor(r() * 20_000);
          const id = b.file(file(), size);
          await b.ctx.db.insert('archiveUploads', { ticketHash: `h${id}`, runnerId: uploader, issuedAt: Date.now(), storageId: id, bytes: size, kind: 'index' });
          await call(b.ctx, { handler: (ctx: unknown) => countArchive(ctx, uploader, 'index', Math.max(MIN, size), 1) }, {});
        } else if (op === 'nums' && threadId) {
          const ids = [threadId, ...live.slice(0, 3)];
          const out = (await call(b.ctx, archive.nums, { key, runnerId, threadIds: ids })) as { threadId: string; num: number }[];
          // Only threads with a mark of the caller's.
          for (const x of out) assert.equal(mark(b, x.threadId)?.runnerId, runnerId);
          if (out.length) seen.nums++;
        } else if (op === 'add' && threadId && runnerId !== CLOUD) {
          const mine = b.rows('archiveUploads').filter((u) => u.runnerId === runnerId && u.storageId && !u.attachedAt && (u.kind ?? 'text') === 'text');
          const files = mine.slice(0, 1 + Math.floor(r() * 2));
          const from = (mark(b, threadId)?.throughSeq ?? -1) + 1;
          const wrong = files.some((u) => b.rows('_storage').find((f) => f._id === u.storageId)?.size !== u.bytes);
          const out = await add(b, key, runnerId, threadId, from, from + Math.floor(r() * 5), files.map((u) => ({ storageId: u.storageId, sha256: SHA('a') })));
          if ('ok' in out && files.length) seen.add++;
          if ('ok' in out && wrong) seen.corrected++;
        } else if (op === 'discard') {
          const mine = b.rows('archiveUploads').filter((u) => u.runnerId === runnerId && u.storageId && !u.attachedAt);
          if (mine.length) await call(b.ctx, archive.discardText, { key, runnerId, storageIds: [pick(mine).storageId] });
        } else if (op === 'drop' && threadId) {
          const had = b.rows('archiveText').length;
          await call(b.ctx, archive.dropText, { key, runnerId, threadId, fromSeq: Math.floor(r() * 8), keep: r() < 0.5 });
          if (b.rows('archiveText').length < had) seen.drop++;
        } else if (op === 'move' && threadId) {
          const to = pick([LAPTOP, MINI, CLOUD].filter((x) => x !== runnerId));
          for (const row of b.rows('runners')) await b.ctx.db.patch('runners', row._id, { lastSeenAt: Date.now() });
          const had = b.rows('archiveText').filter((t) => t.threadId === threadId).length;
          await move(b, threadId, to, key, keyOf[to]!);
          owner.set(threadId, to);
          if (b.rows('archiveText').some((t) => t.threadId === threadId && t.runnerId === to)) seen.moved++;
          if (had && to === CLOUD) seen.noRoom++;
        } else if (op === 'clear' && threadId) {
          if (b.rows('archiveNums').some((x) => x.threadId === threadId)) seen.cleared++;
          await call(b.ctx, sync.removeThreads, { key, threadIds: [threadId], runnerId });
          owner.delete(threadId);
        } else if (op === 'prune') {
          skew += DAY / 2;
          const had = b.rows('archiveUploads').filter((u) => u.storageId && !u.attachedAt).length;
          await call(b.ctx, sync.pruneFiles, {});
          if (b.rows('archiveUploads').filter((u) => u.storageId && !u.attachedAt).length < had) seen.pruned++;
        }
        if (indexRows() < indexBefore) seen.indexGone++;
        check(`step ${step} (${op})`);
      }
      // Every kind of step happened, so the run checked something.
      for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `seed ${seed}: no ${what}`);
      // And the mini purged at the end: nothing of it counted or stored, its threads' numbers gone, the rest's kept.
      const minis = new Set(b.rows('archiveMarks').filter((m) => m.runnerId === MINI).map((m) => m.threadId));
      const kept = b.rows('archiveNums').filter((x) => !minis.has(x.threadId)).length;
      const files = b.rows('archiveText').filter((t) => t.runnerId === MINI).map((t) => t.storageId);
      await call(b.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: MINI });
      let done = false;
      for (let i = 0; i < 50 && !done; i++) done = (await call(b.ctx, sync.purgeRunner, { key: OWNER, runnerId: MINI })).done;
      assert.equal(done, true);
      for (const t of ['archiveText', 'archiveMarks', 'archiveUploads', 'archiveUsage']) assert.equal(b.rows(t).filter((x) => x.runnerId === MINI).length, 0, `seed ${seed}: purged ${t}`);
      assert.equal(files.some((f) => b.hasFile(f)), false, 'its files too');
      assert.equal(b.rows('archiveNums').filter((x) => minis.has(x.threadId)).length, 0);
      assert.equal(b.rows('archiveNums').length, kept);
      for (const id of minis) owner.delete(id);
      check('purge');
    } finally {
      Date.now = realNow;
    }
  }
});
