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
import { frontBytes, MAX_SEGMENT_BYTES, PART_BYTES, readFront, SegmentReader, SEG_MAX_BYTES, SEG_MAX_PARTS, SLOT_BYTES, type SegmentHeader } from '../../src/archive-segment.ts';
import { INDEX_SHARE } from '../../src/archive-limits.ts';
import { SegmentWriter } from '../../src/archive-segment-build.ts';
import { actionCtx, boxBackend, BOX_RUNNER } from '../helpers/box-backend.ts';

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
const { DEFAULT_TEXT_LIMIT: ARCHIVE_CAP_BYTES, MIN_TEXT_LIMIT, MAX_TEXT_LIMIT, RESEND_BYTES, RUNNER_ARCHIVE_BYTES, RUNNER_ARCHIVE_FILES, MIN_TEXT_CHARGE: MIN, withHole } = load('archiveFiles') as { DEFAULT_TEXT_LIMIT: number; MIN_TEXT_LIMIT: number; MAX_TEXT_LIMIT: number; RESEND_BYTES: number; RUNNER_ARCHIVE_BYTES: number; RUNNER_ARCHIVE_FILES: number; MIN_TEXT_CHARGE: number; withHole: (h: Hole[] | undefined, from: number, to: number) => Hole[] };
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

// The runs of a thread's clear still to go (dropThreadRows), one at a time: how many there were.
async function drainClear(b: B): Promise<number> {
  let runs = 0;
  for (; runs < 500; runs++) {
    const jobs = b.scheduled as { fn: string; args: Record<string, unknown> }[];
    const i = jobs.findIndex((j) => j.fn.endsWith('dropThreadRows'));
    if (i < 0) return runs;
    const [next] = jobs.splice(i, 1);
    await call(b.ctx, sync.dropThreadRows, next!.args);
  }
  throw new Error('the clear never finished');
}

test("S2: a thread removed in runs loses its archive text in the first, before its messages; its mark and number go last", async () => {
  const b = await setup();
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  await upsert(b, MINI_KEY, M, MINI);
  await upload(b, MINI_KEY, MINI, 'x1', 4000);
  await upload(b, MINI_KEY, MINI, 'x2', 2000);
  await add(b, MINI_KEY, MINI, M, 0, 3, [{ storageId: 'x1', sha256: SHA('1') }]);
  await add(b, MINI_KEY, MINI, M, 4, 9, [{ storageId: 'x2', sha256: SHA('2') }]);
  // More messages than one run may read (4 MiB a run).
  for (let seq = 1; seq <= 600; seq++) await b.ctx.db.insert('messages', { threadId: M, seq, role: 'assistant', text: 'm'.repeat(9_000), at: 'now', runnerId: MINI });
  await call(b.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: [M], runnerId: MINI });
  assert.equal(b.rows('threadClears').length, 1, 'more to go');
  assert.equal(b.rows('archiveText').length, 0, 'its text went first');
  assert.deepEqual([b.hasFile('x1'), b.hasFile('x2')], [false, false]);
  assert.deepEqual([usage(b, MINI).bytes, usage(b, MINI).files], [0, 0]);
  assert.ok(b.rows('messages').filter((m) => m.threadId === M).length > 0, 'its messages go in the runs after');
  assert.ok(mark(b, M) && b.rows('archiveNums').length === 1, 'its mark and number wait for the rest');
  assert.ok((await drainClear(b)) >= 1);
  assert.equal(b.rows('messages').filter((m) => m.threadId === M).length, 0);
  assert.equal(mark(b, M), undefined);
  assert.equal(b.rows('archiveNums').length, 0);
  assert.equal(b.rows('threadClears').length, 0);
});

test('S2: archive text bigger than one run goes over several, its mark and number kept until the last of it, its usage counted down as it goes', async () => {
  const b = await setup();
  await upsert(b, MINI_KEY, M, MINI);
  const now = Date.now();
  const n = 300;
  for (let seq = 0; seq < n; seq++) {
    await b.ctx.db.insert('archiveText', { threadId: M, runnerId: MINI, uploadedBy: MINI, rev: 1, fromSeq: seq, toSeq: seq, part: 0, parts: 1, storageId: b.file(`t${seq}`, 100), bytes: 100, events: 1, sha256: SHA('t'), rules: 1, format: ARCHIVE_FORMAT, at: now });
  }
  await b.ctx.db.insert('archiveUsage', { runnerId: MINI, bytes: n * MIN, files: n });
  await b.ctx.db.insert('archiveMarks', { threadId: M, runnerId: MINI, throughSeq: n - 1, rules: 1, rev: 1, updatedAt: now });
  await b.ctx.db.insert('archiveNums', { threadId: M, num: 7 });
  await b.ctx.db.insert('messages', { threadId: M, seq: 1, role: 'user', text: 'hello', at: 'now', runnerId: MINI });
  await call(b.ctx, sync.removeThreads, { key: MINI_KEY, threadIds: [M], runnerId: MINI });
  const left = b.rows('archiveText').length;
  assert.ok(left > 0 && left < n, `some went, some wait (${left})`);
  assert.equal(b.rows('messages').length, 1, 'nothing else before the text is all gone');
  assert.ok(mark(b, M) && b.rows('archiveNums').length === 1);
  assert.deepEqual([usage(b, MINI).bytes, usage(b, MINI).files], [left * MIN, left], 'counted down with each file');
  await drainClear(b);
  assert.equal(b.rows('archiveText').length, 0);
  assert.equal(b.rows('messages').length, 0);
  assert.deepEqual([mark(b, M), b.rows('archiveNums').length], [undefined, 0]);
  assert.deepEqual([usage(b, MINI).bytes, usage(b, MINI).files], [0, 0]);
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
  for (let i = 0; i < 598; i++) await call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP });
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP })), 'rateLimited');
  assert.equal(b.rows('archiveUploads').length, 600, 'the refused one made no ticket');
  // Counted in one row, not by reading back the hour's tickets.
  assert.deepEqual(b.componentRows('writeLimits').filter((r) => String(r.key).endsWith(LAPTOP)).map((r) => r.count), [600]);
  // Another runner's hour is its own.
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: MINI, allowed: true });
  assert.match(await call(b.ctx, archive.textUploadUrl, { key: MINI_KEY, runnerId: MINI }), /ticket=/);
  // An hour on, it may ask again.
  const realNow = Date.now;
  Date.now = () => realNow() + 61 * 60_000;
  try {
    assert.match(await call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP }), /ticket=/);
  } finally {
    Date.now = realNow;
  }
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
  assert.deepEqual([u.bytes, u.indexBytes, u.total, u.textTotal], [40_000, 20_000, 60_000, 40_000]);
  // No ceiling of its own for the index any more (S3: the room rule is indexRoom's).
  assert.equal('indexCeiling' in u, false);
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
  // The owner's limits say the text alone, as usage's textTotal does, and the index beside it.
  const textRow = usage(b, LAPTOP) as { _id: string };
  await b.ctx.db.patch(textRow._id, { indexBytes: 50_000, indexFiles: 1 });
  const limits = await call(b.ctx, archive.textLimits, { key: OWNER });
  assert.deepEqual([limits.textTotal, limits.indexTotal], [(usage(b, LAPTOP) as { bytes: number }).bytes, 50_000]);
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

// ---- stage 3, piece B's S3: index segments' tables, room and the part's ticket

const { ARCHIVE_CAP_FILES, RESEND_FILES, PUT_MAX_BYTES, PUT_MAX_PARTS, TEXT_TICKET_MS, attachIndexParts } = load('archiveFiles') as { ARCHIVE_CAP_FILES: number; RESEND_FILES: number; PUT_MAX_BYTES: number; PUT_MAX_PARTS: number; TEXT_TICKET_MS: number; attachIndexParts: (ctx: unknown, runnerId: string, put: string, uploads: string[], segmentId: string) => Promise<void> };
const { UPLOAD_CLAIM_MS } = load('uploads') as { UPLOAD_CLAIM_MS: number };
const L = ARCHIVE_CAP_BYTES;
const FILL = 'fill00000001';

// A segment's stored front fields (what putSegment copies from its header).
const FRONT = { format: 1, tokenizer: 'fts5-unicode61/1', rules: 1, seed: 1, docs: 1, tokens: 1, slots: 1, postingsStart: 3 * 2048, bytes: 3 * 2048 };
// A segment of the runner's, as the put writes it, its rows only;
// `counted`: its bytes and files in the runner's index usage, as they are
// once its put is in.
async function segment(b: B, runnerId: string, bytes: number, parts: number, o: { retireAt?: number; counted?: boolean; t0?: number; t1?: number | null } = {}): Promise<string> {
  const id = (await b.ctx.db.insert('archiveSegments', { runnerId, put: 'seeded', replaces: [], t0: o.t0 ?? 0, t1: o.t1 ?? null, builtRev: 1, buildSeq: 1, parts, bytes, at: Date.now(), front: FRONT, ...(o.retireAt ? { retireAt: o.retireAt } : {}) })) as string;
  if (o.counted) await call(b.ctx, { handler: (ctx: unknown) => countArchive(ctx, runnerId, 'index', bytes, parts) }, {});
  return id;
}
const { PURGE_SEGMENTS } = load('archiveFiles') as { PURGE_SEGMENTS: number };
// A segment of `parts` files of `bytes` each, stored and counted, as a put leaves one.
async function filed(b: B, runnerId: string, bytes: number, parts: number, o: { retireAt?: number; t0?: number; t1?: number | null } = {}): Promise<string> {
  const seg = await segment(b, runnerId, bytes * parts, parts, { ...o, counted: true });
  for (let p = 0; p < parts; p++) await b.ctx.db.insert('archiveSegmentFiles', { segmentId: seg, part: p, storageId: b.file(`${seg}p${p}`, bytes), bytes });
  return seg;
}
// The purges puts scheduled (archive.ts purgeRetired), oldest first.
const purgeJobs = (b: B) => (b.scheduled as { fn: string; args: { due: number } }[]).filter((j) => j.fn.endsWith('purgeRetired'));
// What the index may take (archiveFiles.ts indexRoom).
const SHARE = Math.floor(INDEX_SHARE * ARCHIVE_CAP_BYTES);
// Another runner's text brought to `bytes` and `files`, and its index to `indexBytes`.
async function fill(b: B, bytes: number, files = 1, indexBytes = 0) {
  const row = b.rows('archiveUsage').find((u) => u.runnerId === FILL);
  if (row) await b.ctx.db.patch(row._id, { bytes, files, indexBytes });
  else await b.ctx.db.insert('archiveUsage', { runnerId: FILL, bytes, files, indexBytes });
}
const fillIndex = (b: B, indexBytes: number, files = 1) => fill(b, 0, files, indexBytes);
const total = (b: B) => b.rows('archiveUsage').reduce((n, u) => n + u.bytes + (u.indexBytes ?? 0), 0);
const totalFiles = (b: B) => b.rows('archiveUsage').reduce((n, u) => n + u.files + (u.indexFiles ?? 0), 0);
const indexUrl = (b: B, key: string, runnerId: string, bytes: number, replaces: string[] = [], put = 'put1') => call(b.ctx, archive.indexUploadUrl, { key, runnerId, bytes, replaces, put });
const ticketOf = (url: string) => new URL(url).searchParams.get('ticket')!;
const kindOf = (e: unknown) => (e as { data?: { kind?: string } }).data?.kind ?? Promise.reject(e);
// One part through the route: its ticket (or why not), then the claim and finish.
async function part(b: B, runnerId: string, id: string, bytes: number, replaces: string[] = [], o: { key?: string; put?: string } = {}): Promise<unknown> {
  let url: string;
  try {
    url = await indexUrl(b, o.key ?? OWNER, runnerId, bytes, replaces, o.put);
  } catch (e) {
    return kindOf(e);
  }
  return claimAndFinish(b.ctx, archive.claimTextUpload, archive.finishTextUpload, { ticket: ticketOf(url), storageId: b.file(id, bytes), bytes });
}
const indexUsage = (b: B, runnerId: string) => {
  const u = usage(b, runnerId) as { indexBytes?: number; indexFiles?: number };
  return [u.indexBytes ?? 0, u.indexFiles ?? 0];
};
// The bytes the route stored, by file id (the test backend keeps only sizes): what a put's front read gets.
const blobs = new WeakMap<B, Map<string, Uint8Array>>();
const blobsOf = (b: B) => blobs.get(b) ?? (blobs.set(b, new Map()), blobs.get(b)!);
// A body through /archive/upload itself (uploads.ts takeUpload), as the route runs it: its status.
async function viaRoute(b: B, url: string, body: Uint8Array<ArrayBuffer>, type = 'application/octet-stream'): Promise<number> {
  const ctx = {
    runMutation: (ref: unknown, args: Record<string, unknown>) => call(b.ctx, archive[String(ref).split('.')[2]!], args),
    storage: {
      store: async (blob: Blob) => {
        const id = await b.ctx.storage.store(blob);
        blobsOf(b).set(id, new Uint8Array(await blob.arrayBuffer()));
        return id;
      },
      delete: (id: string) => b.ctx.storage.delete(id),
    },
  };
  const req = { url, method: 'POST', body: new Blob([body]).stream(), headers: new Headers({ 'Content-Type': type }) } as unknown as Request;
  return ((await takeUpload(ctx, req, { maxBytes: 10 * MiB, claim: 'internal.archive.claimTextUpload', finish: 'internal.archive.finishTextUpload', refused: 'refused' })) as Response).status;
}
// Date.now moved `ms` on for `f`.
// Date.now() frozen at `t` itself, not an offset from whenever this runs:
// for a test aimed at "N ms before a deadline", which an offset computed
// from an earlier Date.now() misses by however long passed in between.
async function atTime<T>(t: number, f: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  Date.now = () => t;
  try {
    return await f();
  } finally {
    Date.now = realNow;
  }
}
async function at<T>(ms: number, f: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const t = realNow();
  Date.now = () => t + ms;
  try {
    return await f();
  } finally {
    Date.now = realNow;
  }
}

test('S3: only the owner key gets an index part ticket, for a runner with no key of its own; a part is 1 byte to PART_BYTES, counted at least MIN, and no more than its ticket asked', async () => {
  const b = await setup();
  assert.equal(await outcome(indexUrl(b, MINI_KEY, MINI, 1000)), 'forbidden', 'a runner key');
  assert.equal(await outcome(indexUrl(b, OWNER, MINI, 1000)), 'forbidden', 'the owner, for a runner with a key of its own');
  assert.equal(await outcome(indexUrl(b, OWNER, 'any', 1000)), 'badArgs', 'no such runner id');
  assert.equal(access.mayCall({ owner: false, runnerId: 'box1', box: { id: 'b', threadId: T, keyHash: 'h' } }, 'indexUploadUrl'), false);
  assert.equal(await outcome(indexUrl(b, 'wrong', LAPTOP, 1000)), 'auth');
  assert.equal(b.rows('archiveUploads').length, 0, 'nothing recorded for a refusal');
  for (const bytes of [0, -1, 1.5, PART_BYTES + 1]) assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, bytes)), 'badArgs', String(bytes));
  for (const put of ['', 'a b', 'x'.repeat(65)]) assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, 1000, [], put)), 'badArgs', put);
  assert.equal(await part(b, LAPTOP, 'p1', PART_BYTES), true);
  assert.deepEqual(indexUsage(b, LAPTOP), [PART_BYTES, 1]);
  assert.equal(b.rows('archiveUploads')[0]!.kind, 'index');
  assert.equal(await part(b, LAPTOP, 'p0', 1), true);
  assert.deepEqual(indexUsage(b, LAPTOP), [PART_BYTES + MIN, 2], 'a byte counts as MIN');
  // The route goes by what arrives: past what the ticket asked it's refused, nothing counted, and the ticket counts no more.
  const url = await indexUrl(b, OWNER, LAPTOP, 1000);
  assert.equal(await claimAndFinish(b.ctx, archive.claimTextUpload, archive.finishTextUpload, { ticket: ticketOf(url), storageId: b.file('big', 1001), bytes: 1001 }), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [PART_BYTES + MIN, 2]);
  assert.deepEqual(b.rows('archiveStaging')[0]!.tickets, [], 'out of the staging');
});

test('S3: a box key gets no index part ticket', async () => {
  const s = await boxBackend();
  const got = await s.boot();
  assert.equal(await outcome(call(s.ctx, archive.indexUploadUrl, { key: got.boxKey, runnerId: BOX_RUNNER, bytes: 1000, replaces: [], put: 'p' })), 'forbidden');
  assert.equal(s.rows('archiveUploads').length, 0);
});

test("S3: replaces names live segments of the runner's only, the same answer for another's and a retired one; at most 64, stored once each, in order; every part of a put names the same", async () => {
  const b = await setup();
  const mine = await segment(b, LAPTOP, 1000, 1);
  const mine2 = await segment(b, LAPTOP, 1000, 1);
  const theirs = await segment(b, CLOUD, 1000, 1);
  const retired = await segment(b, LAPTOP, 1000, 1, { retireAt: Date.now() });
  const said = async (replaces: string[], put = 'put1') => indexUrl(b, OWNER, LAPTOP, 1000, replaces, put).catch((e) => `${e.data?.kind}: ${e.data?.message}`);
  const other = await said([mine, theirs]);
  assert.match(other, /^badArgs/);
  assert.equal(await said([retired]), other, "a retired one is answered as another runner's is");
  assert.match(await said(Array.from({ length: 65 }, () => mine)), /^badArgs: at most 64/);
  assert.equal(b.rows('archiveUploads').length, 0);
  await said([mine2, mine, mine2]);
  assert.deepEqual(b.rows('archiveUploads')[0]!.replaces, [mine, mine2].sort());
  assert.match(await said([mine]), /^badArgs: every part of a put/);
  assert.match(await said([mine]), /^badArgs/);
  assert.doesNotMatch(await said([mine], 'put2'), /^badArgs/, 'another put may');
});

test("S3, S7: a segment where there is none, and what a replacement grows by, fit, with the text, under the index's share of the limit, the rest kept for live text; a put stages at most PUT_MAX_PARTS and PUT_MAX_BYTES", async () => {
  const b = await setup();
  await fillIndex(b, SHARE - MiB);
  assert.equal(await part(b, LAPTOP, 'n1', 2 * MiB, [], { put: 'new' }), 'retryLater', 'net-new past the share');
  assert.equal(await part(b, LAPTOP, 'n2', MiB / 2, [], { put: 'new' }), true, 'net-new within it');
  assert.equal(await part(b, LAPTOP, 'n3', MiB / 2 + 1, [], { put: 'new' }), 'retryLater', "its put's parts so far count");
  // A replacement of a small segment grows: up to the share after the swap.
  const old = await segment(b, LAPTOP, MIN, 1, { counted: true });
  await fillIndex(b, SHARE - 44 * MiB);
  let n = 0;
  while ((await part(b, LAPTOP, `g${n}`, 8 * MiB, [old], { put: 'grow' })) === true) n++;
  assert.equal(n, 5, 'five 8 MiB parts fit the 44 MiB; the put before is dropped');
  assert.equal(b.hasFile('n2'), false);
  // Every ticket of a put before any part: the last one is refused, for the whole of it.
  await fillIndex(b, SHARE - 12 * MiB);
  await indexUrl(b, OWNER, LAPTOP, 8 * MiB, [], 'whole');
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, 8 * MiB, [], 'whole')), 'retryLater');
  // Text counts as the index does.
  await fill(b, SHARE - 2 * MiB, 1, MiB);
  assert.equal(await part(b, LAPTOP, 't0', MiB + 1, [], { put: 'text' }), 'retryLater');
  await fill(b, SHARE - 3 * MiB, 1, MiB);
  assert.equal(await part(b, LAPTOP, 't1', MiB + 1, [], { put: 'text' }), true);
  // Live text goes on past the share, to the limit.
  await fillIndex(b, SHARE);
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, MIN, [], 'new2')), 'retryLater');
  assert.match(await call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP, bytes: 8 * MiB }), /ticket=/);
  // The put's caps, whatever the room.
  await fill(b, 0);
  for (let i = 0; i < PUT_MAX_PARTS; i++) assert.equal(await part(b, LAPTOP, `c${i}`, MiB, [], { put: 'caps' }), true);
  assert.equal(await part(b, LAPTOP, 'c9', MIN, [], { put: 'caps' }), 'badArgs', 'one part too many');
  assert.equal(await part(b, LAPTOP, 'd0', PART_BYTES, [], { put: 'bytes' }), true);
  assert.equal(PUT_MAX_BYTES, 8 * PART_BYTES);
  for (let i = 1; i < 8; i++) assert.equal(await part(b, LAPTOP, `d${i}`, PART_BYTES, [], { put: 'bytes' }), true);
  assert.equal(await part(b, LAPTOP, 'd8', 1, [], { put: 'bytes' }), 'badArgs', 'past PUT_MAX_BYTES');
});

test("S3: a replacement that doesn't grow always goes, the total past the limit and the margin (a limit lowered), until its put's parts pass the old segments' bytes or files", async () => {
  const b = await setup();
  const a = await segment(b, LAPTOP, 10 * MiB, 2, { counted: true });
  const c = await segment(b, LAPTOP, 6 * MiB, 1, { counted: true });
  await fill(b, L + RESEND_BYTES);
  // The owner lowers the limit under what's stored.
  await call(b.ctx, archive.setLimits, { key: OWNER, text: MIN_TEXT_LIMIT });
  assert.equal(await part(b, LAPTOP, 'r1', 8 * MiB, [c, a]), true);
  assert.equal(await part(b, LAPTOP, 'r2', 7 * MiB, [a, c]), true, 'the same set, in any order');
  // 15 MiB of 16 so far: a third file past the bytes is refused, one within them goes, a fourth file never.
  assert.equal(await part(b, LAPTOP, 'r3', MiB + 1, [a, c]), 'retryLater', 'past the old bytes');
  assert.equal(await part(b, LAPTOP, 'r4', MIN, [a, c]), true);
  assert.equal(await part(b, LAPTOP, 'r5', MIN, [a, c]), 'retryLater', 'one more file than the old ones');
  assert.deepEqual(indexUsage(b, LAPTOP), [16 * MiB + 15 * MiB + MIN, 6]);
});

test("S3: one put staged at a time: another put's ticket drops what the one before staged, so overlapping sets, a put tried again and tickets never used are never counted twice", async () => {
  const b = await setup();
  const a = await segment(b, LAPTOP, 8 * MiB, 1, { counted: true });
  const c = await segment(b, LAPTOP, 8 * MiB, 1, { counted: true });
  await fill(b, L + RESEND_BYTES - 16 * MiB);
  const base = total(b);
  assert.equal(await part(b, LAPTOP, 'x1', 8 * MiB, [a], { put: 'one' }), true);
  // Overlapping sets: each put drops the one before, so only one is ever stored.
  assert.equal(await part(b, LAPTOP, 'x2', 8 * MiB, [a, c], { put: 'two' }), true);
  assert.equal(await part(b, LAPTOP, 'x3', 8 * MiB, [a, c], { put: 'two' }), true);
  assert.equal(b.hasFile('x1'), false);
  assert.equal(await part(b, LAPTOP, 'x4', 8 * MiB, [c], { put: 'three' }), true);
  assert.deepEqual([b.hasFile('x2'), b.hasFile('x3'), total(b)], [false, false, base + 8 * MiB]);
  // The same set again after a crash, under a new name: the same.
  assert.equal(await part(b, LAPTOP, 'x5', 8 * MiB, [c], { put: 'four' }), true);
  assert.deepEqual([b.hasFile('x4'), total(b)], [false, base + 8 * MiB]);
  // A ticket counts at the size it asked for until it's used: a second for the same put finds no room.
  const t1 = await indexUrl(b, OWNER, LAPTOP, 8 * MiB, [c], 'five');
  assert.equal(b.hasFile('x5'), false);
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, 8 * MiB, [c], 'five')), 'retryLater');
  // Its claim and finish count the same, so it goes; once it's spent without a file it counts no more.
  const claimed = await call(b.ctx, archive.claimTextUpload, { ticket: ticketOf(t1) });
  assert.equal(claimed.raw, true);
  assert.equal(await call(b.ctx, archive.finishTextUpload, { ticket: ticketOf(t1), claim: claimed.claim, bytes: 0 }), false);
  assert.equal(await part(b, LAPTOP, 'x6', 8 * MiB, [c], { put: 'five' }), true);
  // A ticket of an older put, used after a newer put's ticket dropped it: refused.
  const old = await indexUrl(b, OWNER, LAPTOP, MiB, [c], 'six');
  await indexUrl(b, OWNER, LAPTOP, MiB, [c], 'seven');
  assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: ticketOf(old) }), false);
});

test('S3: a random run of tickets, claims, finishes and retirements never takes the total past the index share of the limit, nor the files past the cap and theirs, but by what the one put in flight replaces', async () => {
  let seed = 11;
  const r = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const b = await setup();
  const segs: string[] = [];
  const sizes = new Map<string, [number, number]>();
  for (let i = 0; i < 6; i++) {
    const parts = 1 + Math.floor(r() * 3);
    const bytes = Math.floor(parts * PART_BYTES * (0.5 + r() / 2));
    const id = await segment(b, LAPTOP, bytes, parts, { counted: true });
    segs.push(id);
    sizes.set(id, [bytes, parts]);
  }
  // A limit whose share holds several of them.
  await b.ctx.db.insert('archiveSettings', { textLimit: 4 * L, updatedAt: 0 });
  await fillIndex(b, 4 * SHARE - total(b) - Math.floor(r() * 4 * MiB), ARCHIVE_CAP_FILES - 40);
  // Time goes on as it runs: tickets lapse, claims time out, parts' hours come.
  const realNow = Date.now;
  let off = 0;
  Date.now = () => realNow() + off;
  try {
  const pending: { ticket: string; asked: number; claim?: string }[] = [];
  const why = new Map<string, number>();
  let files = 0;
  let put = 'p';
  let closest = -Infinity;
  const live = (id: string) => b.rows('archiveSegments').some((s) => s._id === id && s.retireAt === undefined);
  for (let step = 0; step < 600; step++) {
    off += Math.floor(r() * r() * 20 * 60_000);
    const x = r();
    if (x < 0.4) {
      // Mostly the put under way; now and then another (a crash, a new build).
      if (r() < 0.1) put = `p${step}`;
      let had = b.rows('archiveStaging').find((s) => s.put === put);
      if (had && !(had.replaces ?? []).every(live)) {
        put = `p${step}`;
        had = undefined;
      }
      const set = had?.replaces ?? segs.filter((id) => live(id) && r() < 0.4);
      const asked = 1 + Math.floor(r() * PART_BYTES);
      try {
        pending.push({ ticket: ticketOf(await indexUrl(b, OWNER, LAPTOP, asked, set, put)), asked });
      } catch (e) {
        const k = await kindOf(e);
        const m = `${k}: ${(e as { data?: { message?: string } }).data?.message?.slice(0, 30)}`;
        why.set(m, (why.get(m) ?? 0) + 1);
        // A put that's full (S4 would put it): the next one.
        if (k === 'badArgs') put = `p${step}`;
        assert.ok(['retryLater', 'badArgs'].includes(k), k);
      }
    } else if (x < 0.6 && pending.length) {
      // Mostly one of the latest; now and then an old one (of a put dropped since).
      const p = pending[r() < 0.8 ? Math.max(0, pending.length - 1 - Math.floor(r() * 3)) : Math.floor(r() * pending.length)]!;
      const c = await call(b.ctx, archive.claimTextUpload, { ticket: p.ticket });
      if (c && c !== 'later') p.claim = c.claim;
    } else if (x < 0.9 && pending.some((p) => p.claim)) {
      const k = pending.findLastIndex((p) => p.claim);
      const p = pending.splice(k, 1)[0]!;
      const bytes = r() < 0.9 ? 1 + Math.floor(r() * p.asked) : p.asked + 1;
      const id = `f${files++}`;
      const done = await call(b.ctx, archive.finishTextUpload, { ticket: p.ticket, claim: p.claim, storageId: b.file(id, bytes), bytes });
      if (done !== true) await b.ctx.storage.delete(id);
    } else if (x < 0.91) {
      // The sweep: parts whose hour is up go.
      await call(b.ctx, sync.pruneFiles, {});
    } else if (x < 0.93) {
      // A segment retired and purged (another put took it, S4): gone, counted down; a new one in its place.
      const id = segs.find(live);
      if (id) {
        const fresh = await segment(b, LAPTOP, sizes.get(id)![0], sizes.get(id)![1], { counted: true });
        segs.push(fresh);
        sizes.set(fresh, sizes.get(id)!);
        await b.ctx.db.delete(id as never);
        await call(b.ctx, { handler: (ctx: unknown) => countArchive(ctx, LAPTOP, 'index', -sizes.get(id)![0], -sizes.get(id)![1]) }, {});
      }
    }
    // What the one put in flight replaces, live: all it may be past by.
    const inFlight = b.rows('archiveUploads').filter((u) => u.kind === 'index' && u.storageId && !u.attachedAt);
    const puts = new Set(inFlight.map((u) => u.put));
    assert.ok(puts.size <= 1, `step ${step}: one put staged at a time`);
    const staging = b.rows('archiveStaging');
    assert.ok(staging.length <= 1);
    assert.deepEqual(inFlight.map((u) => u._id).sort(), (staging[0]?.parts ?? []).map((p: { upload: string }) => p.upload).sort(), `step ${step}: the record is the parts stored`);
    const replaced = [...new Set(inFlight.flatMap((u) => u.replaces ?? []))].filter(live);
    const exempt = replaced.reduce((n, id) => n + sizes.get(id)![0], 0);
    const exemptFiles = replaced.reduce((n, id) => n + sizes.get(id)![1], 0);
    assert.ok(total(b) <= 4 * SHARE + exempt, `step ${step}: ${total(b) - 4 * SHARE - exempt} bytes past`);
    closest = Math.max(closest, total(b) - 4 * SHARE);
    assert.ok(totalFiles(b) <= ARCHIVE_CAP_FILES + RESEND_FILES + exemptFiles, `step ${step}: files`);
    assert.ok(inFlight.length <= PUT_MAX_PARTS && inFlight.reduce((n, u) => n + Math.max(MIN, u.bytes ?? 0), 0) <= PUT_MAX_BYTES);
  }
  assert.ok(files > 40, `${files} parts tried`);
  // It went past the share, into the exemption.
  assert.ok(closest > 0, `${closest / MiB} MiB past the share at most`);
  } finally {
    Date.now = realNow;
  }
});

test('S3: an index part goes through the route whatever its first bytes, never looked at as a picture; a text file still is', async () => {
  const b = await setup();
  const starts: Record<string, number[]> = { bmp: [0x42, 0x4d], jpeg: [0xff, 0xd8, 0xff], gif: [...Buffer.from('GIF89a')], ico: [0, 0, 1, 0], png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] };
  for (const [name, start] of Object.entries(starts)) {
    const body = new Uint8Array(4096);
    body.set(start);
    const url = await indexUrl(b, OWNER, LAPTOP, body.length, [], `put-${name}`);
    assert.equal(await viaRoute(b, url, body, name === 'png' ? 'image/png' : 'application/octet-stream'), 200, name);
  }
  assert.deepEqual(indexUsage(b, LAPTOP), [4096, 1], 'each put dropping the one before');
  // A text file that begins like a picture is still checked as one.
  const png = new Uint8Array(4096);
  png.set(starts.png!);
  assert.equal(await viaRoute(b, await call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP }), png), 415);
  assert.equal(usage(b, LAPTOP).bytes, 0);
});

test('S3: a segment a put replaces retired after its ticket: no exemption and no margin, so nothing of the doomed put is stored', async () => {
  const b = await setup();
  const old = await segment(b, LAPTOP, 8 * MiB, 1, { counted: true });
  await fill(b, L - total(b));
  // At the claim.
  const t1 = ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [old]));
  await b.ctx.db.patch(old as never, { retireAt: Date.now() });
  assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: t1 }), false);
  // At the finish.
  const old2 = await segment(b, LAPTOP, 8 * MiB, 1);
  const t2 = ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [old2], 'put2'));
  const c = await call(b.ctx, archive.claimTextUpload, { ticket: t2 });
  await b.ctx.db.patch(old2 as never, { retireAt: Date.now() });
  assert.equal(await call(b.ctx, archive.finishTextUpload, { ticket: t2, claim: c.claim, storageId: b.file('late', MiB), bytes: MiB }), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [8 * MiB, 1], 'only the old segment');
  assert.deepEqual(b.rows('archiveStaging'), [], 'nothing left in the staging');
});

test('S3: the route checks the room again as the part comes, whatever its ticket found', async () => {
  const b = await setup();
  const ticket = async (put: string) => ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [], put));
  const t1 = await ticket('a');
  await fill(b, L - MiB / 2);
  assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: t1 }), 'later', 'the claim counts the bytes its ticket asked for');
  assert.deepEqual(b.rows('archiveStaging'), [], 'a refused ticket counts no more');
  await fill(b, 0);
  const t2 = await ticket('b');
  const c = await call(b.ctx, archive.claimTextUpload, { ticket: t2 });
  await fill(b, L - MiB / 2);
  assert.equal(await call(b.ctx, archive.finishTextUpload, { ticket: t2, claim: c.claim, storageId: b.file('late', MiB), bytes: MiB }), 'later');
  assert.deepEqual(indexUsage(b, LAPTOP), [0, 0]);
});

for (const at of ['claim', 'finish'] as const)
  test(`S7: no room at a part's ${at}: all its put staged goes at once, nothing of it counted, its other tickets refused`, async () => {
    const b = await setup();
    assert.equal(await part(b, LAPTOP, 'p0', 8 * MiB), true);
    const [t1, t2] = [ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB)), ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB))];
    const claim = at === 'finish' ? (await call(b.ctx, archive.claimTextUpload, { ticket: t1 })).claim : '';
    await fill(b, L - 8 * MiB);
    const said = at === 'claim' ? call(b.ctx, archive.claimTextUpload, { ticket: t1 }) : call(b.ctx, archive.finishTextUpload, { ticket: t1, claim, storageId: b.file('late', MiB), bytes: MiB });
    assert.equal(await said, 'later');
    assert.deepEqual([b.hasFile('p0'), indexUsage(b, LAPTOP), b.rows('archiveStaging')], [false, [0, 0], []]);
    assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: t2 }), false);
  });

test('S3: a part no segment names is deleted an hour on and given back, by its own call or by pruneFiles if that never ran; nothing else is touched', async () => {
  const b = await setup();
  await upsert(b, OWNER, T, LAPTOP);
  assert.equal(await part(b, LAPTOP, 'x1', MiB), true);
  assert.equal(await part(b, LAPTOP, 'x2', MiB), true);
  // A text upload never named, with no hour of its own, waits for its day.
  assert.equal(await upload(b, OWNER, LAPTOP, 'txt', 5000), true);
  const jobs = b.scheduled as { fn: string; args: Record<string, unknown> }[];
  const expiries = jobs.filter((j) => j.fn.endsWith('expireIndexUpload'));
  assert.equal(expiries.length, 2);
  // Before the hour, its call leaves it be.
  await at(30 * 60_000, () => call(b.ctx, archive.expireIndexUpload, expiries[0]!.args));
  assert.ok(b.hasFile('x1'));
  await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, expiries[0]!.args));
  assert.equal(b.hasFile('x1'), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [MiB, 1]);
  // x2's call never runs: the sweep has it, and only it.
  await at(61 * 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.equal(b.hasFile('x2'), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [0, 0]);
  assert.ok(b.hasFile('txt'), 'a text upload is no part of the sweep');
  assert.equal(usage(b, LAPTOP).bytes, 5000);
  // Its ticket row stays for the hourly count, and is never swept again.
  assert.equal(b.rows('archiveUploads').filter((u) => u.kind === 'index' && u.expireAt !== undefined).length, 0);
  assert.equal(b.rows('archiveUploads').length, 3);
  // A part whose hour isn't up is left too.
  assert.equal(await part(b, LAPTOP, 'x3', MiB), true);
  await at(30 * 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.ok(b.hasFile('x3'));
});

test("S3: a part a segment's file names is never deleted by an upload's path, whatever its `attachedAt`: its hour, the sweep, discardText, a day on", async () => {
  const b = await setup();
  assert.equal(await part(b, LAPTOP, 'kept', MiB), true);
  const seg = await segment(b, LAPTOP, MiB, 1);
  await b.ctx.db.insert('archiveSegmentFiles', { segmentId: seg, part: 0, storageId: 'kept', bytes: MiB });
  const job = (b.scheduled as { fn: string; args: Record<string, unknown> }[]).find((j) => j.fn.endsWith('expireIndexUpload'))!;
  await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, job.args));
  await at(61 * 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.equal(b.rows('archiveUploads')[0]!.expireAt, undefined, 'not looked at again');
  await call(b.ctx, archive.discardText, { key: OWNER, runnerId: LAPTOP, storageIds: ['kept'] });
  await at(DAY + 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.ok(b.hasFile('kept'));
  assert.deepEqual(indexUsage(b, LAPTOP), [MiB, 1]);
});

for (const order of [
  ['call', 'sweep', 'discard'],
  ['discard', 'sweep', 'call'],
  ['sweep', 'call', 'discard'],
] as const) {
  test(`S3: a part's own call, the sweep and discardText (${order.join(', ')}) count it down once, another part still counted`, async () => {
    const b = await setup();
    const DESK = 'desk00000001';
    await b.ctx.db.insert('runners', { runnerId: DESK, name: DESK, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
    assert.equal(await part(b, LAPTOP, 'x1', MiB), true);
    const job = (b.scheduled as { fn: string; args: Record<string, unknown> }[]).find((j) => j.fn.endsWith('expireIndexUpload'))!;
    const hour = b.rows('archiveUploads').find((u) => u.storageId === 'x1')!.expireAt;
    // Stored half an hour later, another runner's (a part of x1's own put would move x1's hour): its hour isn't up when x1's is.
    await at(30 * 60_000, () => part(b, DESK, 'x2', 2 * MiB));
    assert.equal(b.rows('archiveUploads').find((u) => u.storageId === 'x1')!.expireAt, hour, "x1's hour as it was");
    const run = { call: () => call(b.ctx, archive.expireIndexUpload, job.args), sweep: () => call(b.ctx, sync.pruneFiles, {}), discard: () => call(b.ctx, archive.discardText, { key: OWNER, runnerId: LAPTOP, storageIds: ['x1'] }) };
    for (const [i, step] of order.entries()) {
      await at(61 * 60_000, run[step]);
      // The first, whichever it is, deletes x1 and counts it down; the others find it gone.
      assert.deepEqual([b.hasFile('x1'), b.hasFile('x2'), indexUsage(b, LAPTOP), indexUsage(b, DESK)], [false, true, [0, 0], [2 * MiB, 1]], `${step} (${i})`);
    }
  });
}

test('S3: the sweep reads only parts with an hour set, so a day of uploads without one never crowds them out; past a run of them it goes on in another', async () => {
  const b = await setup();
  assert.equal(await part(b, LAPTOP, 'y1', MiB), true);
  // More tickets with no hour (text, and parts spent) than a sweep takes in one go.
  for (let i = 0; i < 250; i++) await b.ctx.db.insert('archiveUploads', { ticketHash: `t${i}`, runnerId: LAPTOP, issuedAt: Date.now(), kind: i % 2 ? 'text' : 'index' });
  await at(61 * 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.equal(b.hasFile('y1'), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [0, 0]);
  // 250 parts whose hour is up: 200 a run, and the run says to go on.
  const c = await setup();
  for (let i = 0; i < 250; i++) {
    await c.ctx.db.insert('archiveUploads', { ticketHash: `u${i}`, runnerId: LAPTOP, issuedAt: Date.now(), kind: 'index', put: 'p', storageId: c.file(`z${i}`, MIN), bytes: MIN, expireAt: Date.now() + 60 * 60_000 });
    await call(c.ctx, { handler: (ctx: unknown) => countArchive(ctx, LAPTOP, 'index', MIN, 1) }, {});
  }
  await at(61 * 60_000, () => call(c.ctx, sync.pruneFiles, {}));
  assert.equal(indexUsage(c, LAPTOP)[1], 50);
  assert.ok((c.scheduled as { fn: string }[]).some((j) => j.fn.endsWith('pruneFiles')), 'another run');
  await at(61 * 60_000, () => call(c.ctx, sync.pruneFiles, {}));
  assert.deepEqual(indexUsage(c, LAPTOP), [0, 0]);
});

test("S3: a ticket for another put drops the put before it in the same call, every stored part counted down once; another runner's put is untouched", async () => {
  const b = await setup();
  const DESK = 'desk00000001';
  await b.ctx.db.insert('runners', { runnerId: DESK, name: DESK, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  for (let i = 0; i < PUT_MAX_PARTS - 1; i++) assert.equal(await part(b, LAPTOP, `a${i}`, MiB, [], { put: 'a' }), true);
  assert.equal(await part(b, DESK, 'd0', MiB, [], { put: 'a' }), true, "another runner's put of the same name");
  const pending = ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'a'));
  assert.deepEqual(indexUsage(b, LAPTOP), [7 * MiB, 7]);
  // One call: the seven go, and the new put's ticket is the record.
  assert.match(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'b'), /ticket=/);
  assert.deepEqual(indexUsage(b, LAPTOP), [0, 0]);
  assert.equal(Array.from({ length: 7 }, (_, i) => b.hasFile(`a${i}`)).some(Boolean), false);
  const rec = b.rows('archiveStaging').find((x) => x.runnerId === LAPTOP)!;
  assert.deepEqual([rec.put, rec.parts.length, rec.tickets.length], ['b', 0, 1]);
  // The old put's ticket is refused, and its file never counted.
  assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: pending }), false);
  // The other runner's put is as it was.
  assert.ok(b.hasFile('d0'));
  assert.deepEqual(indexUsage(b, DESK), [MiB, 1]);
  assert.equal(b.rows('archiveStaging').find((x) => x.runnerId === DESK)!.parts.length, 1);
  // Each part's own expiry, later, counts nothing down again.
  for (const j of (b.scheduled as { fn: string; args: Record<string, unknown> }[]).filter((x) => x.fn.endsWith('expireIndexUpload'))) await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, j.args));
  assert.deepEqual(indexUsage(b, LAPTOP), [0, 0]);
  assert.deepEqual(indexUsage(b, DESK), [0, 0], 'its own hour came');
  assert.equal(b.rows('archiveStaging').find((x) => x.runnerId === DESK), undefined, 'gone with its last part');
});

test('S3: a ticket refused for any reason writes nothing, so a refusal never drops the put in flight', async () => {
  const b = await setup();
  const old = await segment(b, LAPTOP, MiB, 1, { counted: true });
  assert.equal(await part(b, LAPTOP, 'kept', MiB, [old], { put: 'a' }), true);
  await fill(b, L);
  const retired = await segment(b, LAPTOP, MiB, 1, { retireAt: Date.now() });
  const before = JSON.stringify([b.rows('archiveUploads'), b.rows('archiveStaging'), b.rows('archiveUsage')]);
  for (const [why, replaces, put] of [
    ['no room for net-new', [], 'b'],
    ['a retired segment', [retired], 'b'],
    ['another set in the put', [], 'a'],
  ] as const) {
    assert.notEqual(await outcome(indexUrl(b, OWNER, LAPTOP, 2 * MiB, [...replaces], put)), 'ok', why);
    assert.equal(JSON.stringify([b.rows('archiveUploads'), b.rows('archiveStaging'), b.rows('archiveUsage')]), before, why);
  }
  assert.ok(b.hasFile('kept'));
});

test('S3: a ticket that lapses stops counting at once: one never claimed after its hour, one claimed after its claim window, so the part tried again goes', async () => {
  const b = await setup();
  for (let i = 0; i < PUT_MAX_PARTS - 1; i++) assert.equal(await part(b, LAPTOP, `s${i}`, MiB, [], { put: 'p' }), true);
  const unclaimed = ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'p'));
  // Full with a ticket in flight: later, not a bad request.
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, MiB, [], 'p')), 'retryLater');
  assert.match(await at(TEXT_TICKET_MS + 1, () => indexUrl(b, OWNER, LAPTOP, MiB, [], 'p')), /ticket=/, 'the unclaimed one lapsed');
  assert.equal(await at(TEXT_TICKET_MS + 2, () => call(b.ctx, archive.claimTextUpload, { ticket: unclaimed })), false);
  // A claimed one whose upload died: counted until its claim's time, then not.
  const b2 = await setup();
  for (let i = 0; i < PUT_MAX_PARTS - 1; i++) assert.equal(await part(b2, LAPTOP, `s${i}`, MiB, [], { put: 'p' }), true);
  const t = ticketOf(await indexUrl(b2, OWNER, LAPTOP, MiB, [], 'p'));
  const c = await call(b2.ctx, archive.claimTextUpload, { ticket: t });
  assert.equal(c.raw, true);
  assert.equal(await at(UPLOAD_CLAIM_MS - 1000, () => outcome(indexUrl(b2, OWNER, LAPTOP, MiB, [], 'p'))), 'retryLater');
  assert.match(await at(UPLOAD_CLAIM_MS + 1, () => indexUrl(b2, OWNER, LAPTOP, MiB, [], 'p')), /ticket=/);
  assert.equal(await at(UPLOAD_CLAIM_MS + 2, () => call(b2.ctx, archive.finishTextUpload, { ticket: t, claim: c.claim, storageId: b2.file('late', MiB), bytes: MiB })), false);
  assert.deepEqual(indexUsage(b2, LAPTOP), [7 * MiB, 7]);
  // With eight stored, a ninth is a bad request: no ticket will lapse to make room.
  const b3 = await setup();
  for (let i = 0; i < PUT_MAX_PARTS; i++) assert.equal(await part(b3, LAPTOP, `s${i}`, MiB, [], { put: 'p' }), true);
  assert.equal(await outcome(indexUrl(b3, OWNER, LAPTOP, MiB, [], 'p')), 'badArgs');
});

test("S3: a ticket of a put dropped after its claim is refused at the finish, its file never counted; a charged runner's allowance taken back between claim and finish: later", async () => {
  const b = await setup();
  const t = ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'p'));
  const c = await call(b.ctx, archive.claimTextUpload, { ticket: t });
  await indexUrl(b, OWNER, LAPTOP, MiB, [], 'q');
  assert.equal(await call(b.ctx, archive.finishTextUpload, { ticket: t, claim: c.claim, storageId: b.file('late', MiB), bytes: MiB }), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [0, 0]);
  const BOXED = 'boxrun000002';
  await b.ctx.db.insert('runners', { runnerId: BOXED, name: BOXED, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0, box: { serviceId: 'svc' } });
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: true });
  const t2 = ticketOf(await indexUrl(b, OWNER, BOXED, MiB, [], 'p'));
  const c2 = await call(b.ctx, archive.claimTextUpload, { ticket: t2 });
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: false });
  assert.equal(await call(b.ctx, archive.finishTextUpload, { ticket: t2, claim: c2.claim, storageId: b.file('boxed', MiB), bytes: MiB }), 'later');
  assert.deepEqual(indexUsage(b, BOXED), [0, 0]);
});

test('S3: an attached part leaves the staging, and from then on nothing but its segment deletes it: not its hour, the sweep, discardText, a day on, nor a new put', async () => {
  const b = await setup();
  assert.equal(await part(b, LAPTOP, 'p0', PART_BYTES, [], { put: 'p' }), true);
  assert.equal(await part(b, LAPTOP, 'p1', MiB, [], { put: 'p' }), true);
  const ids = ['p0', 'p1'].map((f) => b.rows('archiveUploads').find((u) => u.storageId === f)!._id as string);
  const seg = await segment(b, LAPTOP, PART_BYTES + MiB, 2);
  const attach = (put: string, uploads: string[]) => call(b.ctx, { handler: (ctx: unknown) => attachIndexParts(ctx, LAPTOP, put, uploads, seg) }, {});
  // Refused, writing nothing: another put's, a part twice, or one not its own.
  const other = await segment(b, LAPTOP, MiB, 1);
  const stray = (await b.ctx.db.insert('archiveUploads', { ticketHash: 'x', runnerId: LAPTOP, issuedAt: Date.now(), kind: 'index', put: 'p', storageId: b.file('stray', MiB), bytes: MiB })) as string;
  await call(b.ctx, { handler: (ctx: unknown) => countArchive(ctx, LAPTOP, 'index', MiB, 1) }, {});
  const before = JSON.stringify([b.rows('archiveUploads'), b.rows('archiveStaging')]);
  await assert.rejects(attach('q', ids), /doesn't hold put q/);
  await assert.rejects(attach('p', [ids[0]!, ids[0]!]), /a part twice/);
  await assert.rejects(attach('p', [ids[0]!, stray]), /isn't a stored part/);
  assert.equal(JSON.stringify([b.rows('archiveUploads'), b.rows('archiveStaging')]), before);
  assert.deepEqual(b.rows('archiveSegmentFiles'), []);
  assert.ok(other);
  await attach('p', ids);
  assert.deepEqual(
    b.rows('archiveSegmentFiles').map((f) => [f.part, f.storageId, f.bytes]),
    [
      [0, 'p0', PART_BYTES],
      [1, 'p1', MiB],
    ],
  );
  assert.deepEqual(b.rows('archiveStaging'), [], 'nothing left in flight');
  assert.ok(b.rows('archiveUploads').filter((u) => ids.includes(u._id)).every((u) => u.attachedAt && u.expireAt === undefined));
  // Every path that deletes uploads, at every time it might.
  for (const j of (b.scheduled as { fn: string; args: Record<string, unknown> }[]).filter((x) => x.fn.endsWith('expireIndexUpload'))) await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, j.args));
  await at(61 * 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  await call(b.ctx, archive.discardText, { key: OWNER, runnerId: LAPTOP, storageIds: ['p0', 'p1'] });
  assert.equal(await part(b, LAPTOP, 'n0', MiB, [], { put: 'next' }), true);
  assert.match(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'next2'), /ticket=/);
  await at(DAY + 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.deepEqual([b.hasFile('p0'), b.hasFile('p1')], [true, true]);
  assert.deepEqual(indexUsage(b, LAPTOP), [PART_BYTES + MiB, 2]);
});

test("S3: a runner's purge takes its staging record with its uploads", async () => {
  const b = await setup();
  const DESK = 'desk00000001';
  await b.ctx.db.insert('runners', { runnerId: DESK, name: DESK, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  assert.equal(await part(b, DESK, 'd0', MiB, [], { put: 'p' }), true);
  await indexUrl(b, OWNER, DESK, MiB, [], 'p');
  assert.equal(b.rows('archiveStaging').length, 1);
  // A key of its own later, then revoked: a runner the owner may purge.
  await b.ctx.db.insert('runnerKeys', { runnerId: DESK, keyHash: await sha256('tbr_desk'), name: 'desk', createdAt: 1 });
  await call(b.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: DESK });
  let done = false;
  for (let i = 0; i < 20 && !done; i++) done = (await call(b.ctx, sync.purgeRunner, { key: OWNER, runnerId: DESK })).done;
  assert.ok(done);
  assert.deepEqual([b.rows('archiveStaging').length, b.hasFile('d0')], [0, false]);
});

test('S3: text and index tickets share the 600 an hour, a refused ticket counting nothing', async () => {
  const b = await setup();
  for (let i = 0; i < 598; i++) await call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP });
  assert.match(await indexUrl(b, OWNER, LAPTOP, 1000), /ticket=/);
  // Refused for room: no URL, no count.
  await fill(b, L);
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, 1000, [], 'q')), 'retryLater');
  await fill(b, 0);
  assert.match(await indexUrl(b, OWNER, LAPTOP, 1000), /ticket=/);
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, 1000)), 'rateLimited');
  assert.equal(await outcome(call(b.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP })), 'rateLimited');
  assert.deepEqual(b.componentRows('writeLimits').filter((r) => String(r.key).endsWith(LAPTOP)).map((r) => r.count), [600]);
});

test("S3: files count at every cap: the deployment's, the margin's, and a charged runner's allowance, to the last file", async () => {
  const b = await setup();
  await fill(b, MiB, ARCHIVE_CAP_FILES);
  assert.equal(await part(b, LAPTOP, 'f1', MIN, [], { put: 'n' }), 'retryLater', 'net-new at the files cap');
  const old = await segment(b, LAPTOP, 8 * MiB, 1);
  assert.equal(await part(b, LAPTOP, 'f2', MIN, [old], { put: 'r' }), true, 'a replacement within its old files');
  await fill(b, MiB, ARCHIVE_CAP_FILES + RESEND_FILES);
  const two = await segment(b, LAPTOP, 8 * MiB, 1);
  assert.equal(await part(b, LAPTOP, 'f3', MIN, [two], { put: 's' }), true, 'still within its own');
  assert.equal(await part(b, LAPTOP, 'f4', MIN, [two], { put: 's' }), 'retryLater', "growth past the margin's files");
  // A runner with an allowance of its own (a box's, the owner acting for
  // it until stage 4 lets its key) pays from it, once the owner allows it.
  await fill(b, 0, 0);
  const BOXED = 'boxrun000001';
  await b.ctx.db.insert('runners', { runnerId: BOXED, name: BOXED, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0, box: { serviceId: 'svc' } });
  assert.equal(await part(b, BOXED, 'k1', MIN), 'forbidden');
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: true });
  const row = usage(b, BOXED) as { _id: string };
  await b.ctx.db.patch(row._id, { bytes: RUNNER_ARCHIVE_BYTES, files: 1 });
  assert.equal(await part(b, BOXED, 'k2', MIN, [], { put: 'k2' }), 'retryLater', 'net-new past its allowance');
  await b.ctx.db.patch(row._id, { bytes: RUNNER_ARCHIVE_BYTES - MIN, files: 1 });
  assert.equal(await part(b, BOXED, 'k3', 1, [], { put: 'k3' }), true, 'its last bytes, at the least charge');
  await b.ctx.db.patch(row._id, { bytes: MiB, files: RUNNER_ARCHIVE_FILES });
  assert.equal(await part(b, BOXED, 'k4', MIN, [], { put: 'k4' }), 'retryLater', 'net-new past its files');
  await b.ctx.db.patch(row._id, { bytes: MiB, files: RUNNER_ARCHIVE_FILES - 1 });
  assert.equal(await part(b, BOXED, 'k5', MIN, [], { put: 'k5' }), true, 'its last file');
  // A growing replacement may take its allowance into the margin, no further.
  const mine = await segment(b, BOXED, MIN, 1);
  await b.ctx.db.patch(row._id, { bytes: RUNNER_ARCHIVE_BYTES, files: 1 });
  assert.equal(await part(b, BOXED, 'k6', 8 * MiB, [mine], { put: 'k6' }), true);
  await b.ctx.db.patch(row._id, { bytes: RUNNER_ARCHIVE_BYTES + RESEND_BYTES, files: 1 });
  assert.equal(await part(b, BOXED, 'k7', 8 * MiB, [mine], { put: 'k7' }), 'retryLater');
  // Its allowance taken back: not even a replacement that doesn't grow, at
  // the ticket or, for a ticket given before, at the claim.
  await b.ctx.db.patch(row._id, { bytes: MiB, files: 1 });
  const t9 = ticketOf(await indexUrl(b, OWNER, BOXED, MIN, [mine], 'k9'));
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: false });
  assert.equal(await part(b, BOXED, 'k8', MIN, [mine], { put: 'k8' }), 'forbidden');
  assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: t9 }), 'later');
});

test("S3: a segment's file is in use, so nothing deletes it from under its row", async () => {
  const b = await setup();
  const seg = await segment(b, LAPTOP, MiB, 1);
  await b.ctx.db.insert('archiveSegmentFiles', { segmentId: seg, part: 0, storageId: b.file('s0', MiB), bytes: MiB });
  assert.equal(await call(b.ctx, { handler: (ctx: unknown) => sync.storageInUse(ctx, 's0') }, {}), true);
});

// ---- stage 3, piece B's S4a: the live segments and the put

const { RETIRE_MS, MAX_LIVE } = archive as unknown as { RETIRE_MS: number; MAX_LIVE: number };
const { purgeSegment } = load('archiveFiles') as { purgeSegment: (ctx: unknown, seg: unknown) => Promise<number> };
const WEEK = 7 * DAY;
type Span = { t0: number; t1: number | null };
type Doc4 = { num: number; seq: number; word: string };

// A real segment's bytes (archive-segment-build.ts), each doc a word of its own.
function built(runnerId: string, span: Span, docs: Doc4[], o: { builtRev?: number; buildSeq?: number } = {}): Uint8Array<ArrayBuffer> {
  const w = new SegmentWriter({ runnerId, rules: 1, t0: span.t0, t1: span.t1, builtRev: o.builtRev ?? 5, buildSeq: o.buildSeq ?? 1 });
  let num = -1;
  for (const d of [...docs].sort((x, y) => x.num - y.num || x.seq - y.seq)) {
    if (d.num !== num) w.thread((num = d.num));
    w.add(d.seq, 0, span.t0, d.word);
  }
  const chunks: Uint8Array[] = [];
  w.finish((c) => chunks.push(Uint8Array.from(c)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
// A segment's front over `bytes` of nothing (the front is all a put reads): for sizes a real build would take long to reach.
function padded(runnerId: string, span: Span, bytes: number, h: Partial<SegmentHeader> = {}): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes);
  out.set(frontBytes({ format: 1, tokenizer: 'fts5-unicode61/1', rules: 1, runnerId, t0: span.t0, t1: span.t1, builtRev: 5, buildSeq: 1, seed: 7, docs: 1, tokens: 1, slots: 1, dictStart: SLOT_BYTES, postingsStart: 3 * SLOT_BYTES, bytes, ...h }));
  return out;
}
// A segment's parts through the route (a ticket each, then /archive/upload): their file ids, in order.
async function upParts(b: B, runnerId: string, bytes: Uint8Array<ArrayBuffer>, put: string, replaces: string[] = [], type?: string): Promise<string[]> {
  const ids: string[] = [];
  for (let at = 0; at < bytes.length; at += PART_BYTES) {
    const body = bytes.slice(at, at + PART_BYTES);
    const had = new Set(blobsOf(b).keys());
    assert.equal(await viaRoute(b, await indexUrl(b, OWNER, runnerId, body.length, replaces, put), body, type), 200);
    ids.push([...blobsOf(b).keys()].find((k) => !had.has(k))!);
  }
  return ids;
}
// putSegment's answer, as a test reads it.
type Put = { ok?: true; id: string; refused?: string; message?: string };
// putSegment run as the deployment runs an action, part 0's front read
// through `fetch` from the stored bytes (`serve` may answer otherwise).
async function putSeg(b: B, a: { runnerId?: string; put: string; span: Span; replaces?: string[]; segment?: { builtRev: number; buildSeq: number; parts: string[] }; key?: string }, serve?: (id: string, range: string | null) => Promise<Response | undefined>, beforeRead?: () => Promise<void>): Promise<Put> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const id = String(input).split('/').at(-1)!;
    const range = new Headers(init?.headers).get('Range');
    const own = await serve?.(id, range);
    if (own) return own;
    const bytes = blobsOf(b).get(id);
    if (!bytes || !b.hasFile(id)) return new Response(null, { status: 404 });
    const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    return m ? new Response(bytes.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 }) : new Response(bytes, { status: 200 });
  }) as typeof fetch;
  try {
    const ctx = actionCtx(b);
    if (beforeRead) {
      const getUrl = ctx.storage.getUrl.bind(ctx.storage);
      ctx.storage = { ...ctx.storage, getUrl: async (id: string) => (await beforeRead(), getUrl(id)) };
    }
    return await call(ctx, archive.putSegment, { key: a.key ?? OWNER, runnerId: a.runnerId ?? LAPTOP, put: a.put, span: a.span, replaces: a.replaces ?? [], ...(a.segment ? { segment: a.segment } : {}) });
  } finally {
    globalThis.fetch = realFetch;
  }
}
// A whole put through the route: its parts uploaded, then putSegment.
async function putWhole(b: B, runnerId: string, put: string, span: Span, bytes: Uint8Array<ArrayBuffer>, replaces: string[] = [], o: { builtRev?: number; buildSeq?: number } = {}) {
  const parts = await upParts(b, runnerId, bytes, put, replaces);
  return { parts, answer: await putSeg(b, { runnerId, put, span, replaces, segment: { builtRev: o.builtRev ?? 5, buildSeq: o.buildSeq ?? 1, parts } }) };
}
const live = async (b: B, runnerId = LAPTOP, key = OWNER) => (await call(b.ctx, archive.liveSegments, { key, runnerId })) as { segments: { id: string; t0: number; t1: number | null; bytes: number; parts: number }[]; more: boolean };
const liveIds = async (b: B, runnerId = LAPTOP) => (await live(b, runnerId)).segments.map((s) => s.id);
// The archive's revision, as addText's have taken it.
const setRev = async (b: B, value: number) => {
  const row = b.rows('archiveCounters').find((r) => r.name === 'rev');
  if (row) await b.ctx.db.patch(row._id, { value });
  else await b.ctx.db.insert('archiveCounters', { name: 'rev', value });
};
async function setup4() {
  const b = await setup();
  await setRev(b, 10);
  return b;
}
// A segment opened from its row alone (as a search will: no front read, no file sizes), read from the stored parts.
async function words(b: B, segId: string, ws: string[]): Promise<string[]> {
  const seg = b.rows('archiveSegments').find((s) => s._id === segId)!;
  const files = b.rows('archiveSegmentFiles').filter((f) => f.segmentId === segId).sort((x, y) => x.part - y.part);
  const header = { ...seg.front, runnerId: seg.runnerId, t0: seg.t0, t1: seg.t1, builtRev: seg.builtRev, buildSeq: seg.buildSeq, dictStart: SLOT_BYTES } as SegmentHeader;
  const reader = SegmentReader.fromHeader(header, async (start, end) => {
    const out = new Uint8Array(end - start);
    const part = blobsOf(b).get(files[Math.floor(start / PART_BYTES)]!.storageId)!;
    out.set(part.subarray(start % PART_BYTES, Math.min(part.length, (start % PART_BYTES) + end - start)));
    return out;
  });
  const found: string[] = [];
  for (const w of ws) if (await reader.lookup(w)) found.push(w);
  return found;
}
// Each doc's word is in some live segment.
async function everyDocLive(b: B, docs: Doc4[]) {
  const seen = new Set<string>();
  for (const id of await liveIds(b)) for (const w of await words(b, id, docs.map((d) => d.word))) seen.add(w);
  assert.deepEqual(docs.map((d) => d.word).filter((w) => !seen.has(w)), [], 'every (num, seq) in a live segment');
}
const retired = (b: B, id: string) => b.rows('archiveSegments').find((s) => s._id === id)?.retireAt;
const doc = (num: number, seq: number): Doc4 => ({ num, seq, word: `w${num}x${seq}` });

test('S4a F1: a group switches as single puts, newest first, with no gap at any step', async () => {
  const b = await setup4();
  const W = 10 * WEEK;
  const D = W + 3 * DAY;
  const weekDocs = [doc(1, 0), doc(1, 1), doc(2, 0)];
  const todayDocs = [doc(2, 1), doc(3, 0)];
  const lateDocs = [doc(3, 1)];
  const week = await putWhole(b, LAPTOP, 'wk', { t0: W, t1: D }, built(LAPTOP, { t0: W, t1: D }, weekDocs));
  const today = await putWhole(b, LAPTOP, 'td', { t0: D, t1: null }, built(LAPTOP, { t0: D, t1: null }, todayDocs));
  assert.ok(week.answer.ok && today.answer.ok);
  await everyDocLive(b, [...weekDocs, ...todayDocs]);
  // Step 1: the new today replaces nothing (nothing starts at or after D+1); the old today overlaps it.
  const step1 = await putWhole(b, LAPTOP, 'td2', { t0: D + DAY, t1: null }, built(LAPTOP, { t0: D + DAY, t1: null }, [...todayDocs.slice(1), ...lateDocs]));
  assert.ok(step1.answer.ok);
  assert.deepEqual((await liveIds(b)).sort(), [week.answer.id, today.answer.id, step1.answer.id].sort());
  await everyDocLive(b, [...weekDocs, ...todayDocs, ...lateDocs]);
  // Step 2: the new open week replaces both old ones.
  const step2 = await putWhole(b, LAPTOP, 'wk2', { t0: W, t1: D + DAY }, built(LAPTOP, { t0: W, t1: D + DAY }, [...weekDocs, todayDocs[0]!]), [week.answer.id, today.answer.id].sort());
  assert.ok(step2.answer.ok, JSON.stringify(step2.answer));
  assert.deepEqual(await liveIds(b), [step2.answer.id, step1.answer.id]);
  await everyDocLive(b, [...weekDocs, ...todayDocs, ...lateDocs]);
  const now = Date.now();
  for (const id of [week.answer.id, today.answer.id]) assert.ok(retired(b, id)! > now && retired(b, id)! <= now + RETIRE_MS);
});

test('S4a F2: replaces must be exactly the live segments starting in the span; a refusal discards the put and counts it down', async () => {
  const b = await setup4();
  const a = await segment(b, LAPTOP, MiB, 1, { t0: 10, counted: true });
  const c = await segment(b, LAPTOP, MiB, 1, { t0: 20, counted: true });
  const left = await segment(b, LAPTOP, MiB, 1, { t0: 0, t1: 50, counted: true });
  const before = indexUsage(b, LAPTOP);
  const refused = async (put: string, span: Span, replaces: string[], between?: () => Promise<void>) => {
    const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), put, replaces);
    await between?.();
    const out = await putSeg(b, { put, span, replaces, segment: { builtRev: 5, buildSeq: 1, parts } });
    assert.equal(out.refused, 'stale', put);
    assert.deepEqual([indexUsage(b, LAPTOP), parts.map((p) => b.hasFile(p)), b.rows('archiveStaging').length, b.rows('archiveSegmentFiles').length], [before, [false], 0, 0], put);
  };
  await refused('missing', { t0: 5, t1: null }, [a]);
  await refused('extra', { t0: 5, t1: null }, [a, c, left].sort());
  await refused('retired', { t0: 5, t1: null }, [a, c].sort(), async () => {
    await b.ctx.db.patch(c, { retireAt: Date.now() + RETIRE_MS });
  });
  assert.deepEqual([retired(b, a), retired(b, left)], [undefined, undefined], 'nothing retired by a refusal');
  // The left overlapper (t0 before the span), not named: accepted, and left live.
  const ok = await putWhole(b, LAPTOP, 'ok', { t0: 5, t1: null }, padded(LAPTOP, { t0: 5, t1: null }, 9000), [a]);
  assert.ok(ok.answer.ok, JSON.stringify(ok.answer));
  assert.deepEqual(await liveIds(b), [left, ok.answer.id]);
});

test('S4a F3: a put whose answer was lost, put again, is the same segment: counted once, its replaced ones retired once; after it is retired too', async () => {
  const b = await setup4();
  const old = await putWhole(b, LAPTOP, 'old', { t0: 0, t1: null }, padded(LAPTOP, { t0: 0, t1: null }, 9000));
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, PART_BYTES + 100, { buildSeq: 2 }), 'p', [old.answer.id]);
  const args = { put: 'p', span, replaces: [old.answer.id], segment: { builtRev: 5, buildSeq: 2, parts } };
  const first = await putSeg(b, args);
  assert.ok(first.ok, JSON.stringify(first));
  const usage1 = indexUsage(b, LAPTOP);
  const retire1 = retired(b, old.answer.id);
  const again = await at(5000, () => putSeg(b, args));
  assert.deepEqual(again, first);
  assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length, indexUsage(b, LAPTOP), retired(b, old.answer.id)], [2, 3, usage1, retire1]);
  // The segment it replaced purged since (its 30 s up): the same answer, nothing more.
  assert.equal(await at(RETIRE_MS + 1000, () => call(b.ctx, archive.purgeRetired, purgeJobs(b)[0]!.args)), 1);
  assert.deepEqual(await at(RETIRE_MS + 2000, () => putSeg(b, args)), first);
  const usage2 = [usage1[0]! - 9000, usage1[1]! - 1];
  assert.deepEqual([b.rows('archiveSegments').map((r) => r._id), indexUsage(b, LAPTOP)], [[first.id], usage2]);
  // Retired since (a later put replaced it): the same answer, nothing more.
  await b.ctx.db.patch(first.id, { retireAt: Date.now() + RETIRE_MS });
  assert.deepEqual(await putSeg(b, args), first);
  assert.deepEqual([b.rows('archiveSegments').length, indexUsage(b, LAPTOP)], [1, usage2]);
  // The same put's name and part 0 with anything else different isn't that put again: refused, nothing of it touched.
  const other = b.file('other', MiB);
  const differs = [
    { ...args, segment: { ...args.segment, parts: [parts[0]!] } },
    { ...args, segment: { ...args.segment, parts: [parts[0]!, other] } },
    { ...args, segment: { ...args.segment, parts: [parts[0]!, parts[1]!, other] } },
    { ...args, segment: { ...args.segment, builtRev: 4 } },
    { ...args, segment: { ...args.segment, buildSeq: 3 } },
    { ...args, span: { t0: 0, t1: 5000 } },
    { ...args, replaces: [] },
  ];
  for (const d of differs) assert.equal((await putSeg(b, d)).refused, 'badArgs', JSON.stringify(d.segment) + JSON.stringify(d.span));
  assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length, parts.map((p) => b.hasFile(p)), indexUsage(b, LAPTOP)], [1, 2, [true, true], usage2]);
});

test('S4a: two calls for the same put interleaved (check, check, commit, commit): one segment, the second answered with its id, nothing discarded', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const bytes = padded(LAPTOP, span, PART_BYTES + 100);
  const parts = await upParts(b, LAPTOP, bytes, 'p');
  const args = { key: OWNER, runnerId: LAPTOP, put: 'p', span, replaces: [], segment: { builtRev: 5, buildSeq: 1, parts } };
  const c1 = await call(b.ctx, archive.putCheck, args);
  const c2 = await call(b.ctx, archive.putCheck, args);
  assert.deepEqual(c1, c2);
  const h = readFront(bytes.slice(0, SLOT_BYTES));
  const front = { format: h.format, tokenizer: h.tokenizer, rules: h.rules, seed: h.seed, docs: h.docs, tokens: h.tokens, slots: h.slots, postingsStart: h.postingsStart, bytes: h.bytes };
  const first = await call(b.ctx, archive.putCommit, { ...args, front, raw: c1.raw });
  const usage1 = indexUsage(b, LAPTOP);
  const second = await call(b.ctx, archive.putCommit, { ...args, front, raw: c2.raw });
  assert.deepEqual(second, first);
  assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length, parts.map((p) => b.hasFile(p)), indexUsage(b, LAPTOP)], [1, 2, [true, true], usage1]);
});

test("S4a F4: a part not the put's, or not the whole put, is refused with nothing attached", async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const seg = (parts: string[]) => ({ builtRev: 5, buildSeq: 1, parts });
  const nothing = () => assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length], [0, 0]);
  // Another put's part (dropped by this put's first ticket).
  const [x] = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'one');
  const [y] = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'two');
  assert.equal((await putSeg(b, { put: 'two', span, segment: seg([x!]) })).refused, 'gone');
  nothing();
  assert.equal(b.hasFile(y!), false, 'its own parts discarded');
  // Another runner's.
  const OTHER = 'other0000001';
  await b.ctx.db.insert('runners', { runnerId: OTHER, name: OTHER, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  const [m] = await upParts(b, OTHER, padded(OTHER, span, 9000), 'mini');
  await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'three');
  assert.equal((await putSeg(b, { put: 'three', span, segment: seg([m!]) })).refused, 'gone');
  nothing();
  assert.equal(b.hasFile(m!), true, "another runner's put untouched");
  // A text upload.
  assert.equal(await upload(b, OWNER, LAPTOP, 'text1', 9000), true);
  await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'four');
  assert.equal((await putSeg(b, { put: 'four', span, segment: seg(['text1']) })).refused, 'gone');
  nothing();
  // An attached part (another put's segment), named under a new put.
  const done = await putWhole(b, LAPTOP, 'five', span, padded(LAPTOP, span, 9000));
  assert.ok(done.answer.ok);
  await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'six', [done.answer.id]);
  assert.equal((await putSeg(b, { put: 'six', span, replaces: [done.answer.id], segment: seg(done.parts) })).refused, 'gone');
  assert.equal(b.rows('archiveSegments').length, 1);
  // An expired part.
  const [e] = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'seven', [done.answer.id]);
  const job = (b.scheduled as { fn: string; args: { id: string } }[]).filter((j) => j.fn.endsWith('expireIndexUpload')).at(-1)!;
  await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, job.args));
  assert.equal(b.hasFile(e!), false);
  assert.equal((await putSeg(b, { put: 'seven', span, replaces: [done.answer.id], segment: seg([e!]) })).refused, 'gone');
  // A stored part of the put left unnamed, and parts out of order.
  const two = await upParts(b, LAPTOP, padded(LAPTOP, span, PART_BYTES + 100), 'eight', [done.answer.id]);
  const before = indexUsage(b, LAPTOP);
  // (An upload whose answer was lost and was sent again leaves such a part: replan.)
  assert.equal((await putSeg(b, { put: 'eight', span, replaces: [done.answer.id], segment: seg([two[0]!]) })).refused, 'gone');
  assert.deepEqual([two.map((p) => b.hasFile(p)), indexUsage(b, LAPTOP)], [[false, false], [before[0]! - PART_BYTES - MIN, before[1]! - 2]]);
  const three = await upParts(b, LAPTOP, padded(LAPTOP, span, PART_BYTES + 100), 'nine', [done.answer.id]);
  assert.equal((await putSeg(b, { put: 'nine', span, replaces: [done.answer.id], segment: seg([three[1]!, three[0]!]) })).refused, 'badArgs');
  assert.deepEqual(three.map((p) => b.hasFile(p)), [false, false]);
  assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length], [1, 1]);
});

test('S4a F5: a bad or mismatched front is refused, the put deleted and counted down; a part sent as text still goes', async () => {
  const b = await setup4();
  const span = { t0: 100, t1: 200 };
  const before = indexUsage(b, LAPTOP);
  const bad = async (name: string, bytes: Uint8Array<ArrayBuffer>, o: { builtRev?: number; buildSeq?: number; serve?: (id: string, range: string | null) => Promise<Response | undefined>; refused?: string } = {}) => {
    const parts = await upParts(b, LAPTOP, bytes, name);
    const out = await putSeg(b, { put: name, span, segment: { builtRev: o.builtRev ?? 5, buildSeq: o.buildSeq ?? 1, parts } }, o.serve);
    assert.equal(out.refused, o.refused ?? 'front', name);
    assert.deepEqual([parts.map((p) => b.hasFile(p)), indexUsage(b, LAPTOP), b.rows('archiveSegments').length, b.rows('archiveStaging').length], [parts.map(() => false), before, 0, 0], name);
  };
  const magic = padded(LAPTOP, span, 9000);
  magic[0] = 0;
  await bad('magic', magic);
  await bad('runner', padded(MINI, span, 9000));
  await bad('t0', padded(LAPTOP, { t0: 101, t1: 200 }, 9000));
  await bad('t1', padded(LAPTOP, { t0: 100, t1: null }, 9000));
  await bad('builtRev', padded(LAPTOP, span, 9000), { builtRev: 4 });
  await bad('buildSeq', padded(LAPTOP, span, 9000), { buildSeq: 2 });
  const size = padded(LAPTOP, span, 9000, { bytes: 9001 });
  await bad('bytes', size);
  await bad('partCount', padded(LAPTOP, span, PART_BYTES + 100, { bytes: PART_BYTES }).slice(0, PART_BYTES + 100));
  // No file where the check saw one, with nothing to say why: `gone` (replan), never `front`.
  await bad('status404', padded(LAPTOP, span, 9000), { serve: async () => new Response(null, { status: 404 }), refused: 'gone' });
  await bad('status410', padded(LAPTOP, span, 9000), { serve: async () => new Response(null, { status: 410 }), refused: 'gone' });
  // A part 0 too short to hold a front: refused at the check, never read.
  await bad('tiny', padded(LAPTOP, span, 9000).slice(0, SLOT_BYTES - 1), {
    serve: async () => {
      throw new Error('read');
    },
  });
  // A 200 with the whole part is read as well as a 206: its first 2 KiB
  // only (this body fails if read past its first chunk).
  const whole = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'whole');
  const ok = await putSeg(b, { put: 'whole', span, segment: { builtRev: 5, buildSeq: 1, parts: whole } }, async (id) => {
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) c.error(new Error('read past the front'));
        else c.enqueue(blobsOf(b).get(id)!.slice(0, 3000));
        sent = true;
      },
    });
    return new Response(stream, { status: 200 });
  });
  assert.ok(ok.ok, JSON.stringify(ok));
  // A part sent as text/plain (the route doesn't sniff an index part).
  const textual = await upParts(b, LAPTOP, padded(LAPTOP, { t0: 200, t1: null }, 9000), 'textual', [], 'text/plain');
  assert.ok((await putSeg(b, { put: 'textual', span: { t0: 200, t1: null }, segment: { builtRev: 5, buildSeq: 1, parts: textual } })).ok);
});

test('S4a: a front read that failed (a throw, 5xx, 429, another status, the wrong length) keeps the put: retryLater thrown, and the same put again goes', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, PART_BYTES + 100), 'p');
  const args = { put: 'p', span, segment: { builtRev: 5, buildSeq: 1, parts } };
  const staged = JSON.stringify(b.rows('archiveStaging'));
  const usage0 = indexUsage(b, LAPTOP);
  const fails: [string, (id: string) => Promise<Response>][] = [
    [
      'throws',
      async () => {
        throw new Error('network');
      },
    ],
    ['500', async () => new Response('no', { status: 500 })],
    // A front's bytes under an error status are no read of it.
    ['500 with a front', async (id) => new Response(blobsOf(b).get(id)!.slice(0, SLOT_BYTES), { status: 500 })],
    ['503', async () => new Response(null, { status: 503 })],
    ['429', async () => new Response(null, { status: 429 })],
    ['416', async () => new Response(null, { status: 416 })],
    // A body of the wrong length is a bad transfer: the check knows part 0 holds a front.
    ['short 206', async () => new Response(new Uint8Array(100), { status: 206 })],
    ['short 200', async (id) => new Response(blobsOf(b).get(id)!.slice(0, 1000), { status: 200 })],
  ];
  for (const [name, serve] of fails) {
    assert.equal(await outcome(putSeg(b, args, serve)), 'retryLater', name);
    assert.deepEqual([JSON.stringify(b.rows('archiveStaging')), parts.map((p) => b.hasFile(p)), indexUsage(b, LAPTOP), b.rows('archiveSegments').length], [staged, [true, true], usage0, 0], name);
  }
  const ok = await putSeg(b, args);
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual([b.rows('archiveSegmentFiles').length, indexUsage(b, LAPTOP)], [2, usage0]);
});

test("S4a: putSegment's shape: each refused as badArgs, nothing written", async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'p');
  const seg = { builtRev: 5, buildSeq: 1, parts };
  const nine = Array.from({ length: 9 }, (_, i) => b.file(`n${i}`, MiB));
  const bad: [string, Parameters<typeof putSeg>[1]][] = [
    ['put name', { put: 'a b', span, segment: seg }],
    ['put too long', { put: 'x'.repeat(65), span, segment: seg }],
    ['negative t0', { put: 'p', span: { t0: -1, t1: null }, segment: seg }],
    ['fractional t0', { put: 'p', span: { t0: 0.5, t1: null }, segment: seg }],
    ['t1 not after t0', { put: 'p', span: { t0: 10, t1: 10 }, segment: seg }],
    ['fractional t1', { put: 'p', span: { t0: 0, t1: 10.5 }, segment: seg }],
    ['negative builtRev', { put: 'p', span, segment: { ...seg, builtRev: -1 } }],
    ['fractional builtRev', { put: 'p', span, segment: { ...seg, builtRev: 1.5 } }],
    ['negative buildSeq', { put: 'p', span, segment: { ...seg, buildSeq: -1 } }],
    ['fractional buildSeq', { put: 'p', span, segment: { ...seg, buildSeq: 0.5 } }],
    ['no parts', { put: 'p', span, segment: { ...seg, parts: [] } }],
    ['nine parts', { put: 'p', span, segment: { ...seg, parts: nine } }],
    ['a part twice', { put: 'p', span, segment: { ...seg, parts: [parts[0]!, parts[0]!] } }],
  ];
  // Each refusal discards the put (as every refusal does): staged again for the next.
  for (const [name, a] of bad) {
    if (!b.rows('archiveStaging').length) await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'p');
    assert.equal((await putSeg(b, a)).refused, 'badArgs', name);
    assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length], [0, 0], name);
  }
});

test("S4a: a staging record of lapsed tickets alone binds its name for neither the ticket nor the put", async () => {
  const b = await setup4();
  const a = await segment(b, LAPTOP, MiB, 1, { t0: 10 });
  const c = await segment(b, LAPTOP, MiB, 1, { t0: 20 });
  await indexUrl(b, OWNER, LAPTOP, 1000, [a], 'p');
  // Its ticket lapsed, nothing stored: a retire-only put under the name, naming other segments, goes.
  await b.ctx.db.patch(a, { retireAt: Date.now() + RETIRE_MS });
  assert.deepEqual(await at(61 * 60_000, () => putSeg(b, { put: 'p', span: { t0: 15, t1: null }, replaces: [c] })), { ok: true });
  assert.deepEqual(b.rows('archiveStaging'), []);
});

test("S4a: a new put's room counts the put it drops once", async () => {
  const b = await setup4();
  // The old put's part, stored: its MiB counted.
  assert.equal(await part(b, LAPTOP, 'o0', MiB, [], { put: 'old' }), true);
  // With the old put's MiB given back, a net-new MiB is 1 byte over the index's share.
  await fillIndex(b, SHARE + 1 - MiB);
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, MiB, [], 'new')), 'retryLater');
  assert.deepEqual([b.hasFile('o0'), b.rows('archiveStaging')[0]!.put], [true, 'old']);
  await fillIndex(b, SHARE - MiB);
  assert.match(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'new'), /ticket=/);
  assert.equal(b.hasFile('o0'), false);
});

test("S4a F6: builtRev no higher than the archive's revision", async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000, { builtRev: 11 }), 'over');
  assert.equal((await putSeg(b, { put: 'over', span, segment: { builtRev: 11, buildSeq: 1, parts } })).refused, 'badArgs');
  const ok = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000, { builtRev: 10 }), 'equal');
  assert.ok((await putSeg(b, { put: 'equal', span, segment: { builtRev: 10, buildSeq: 1, parts: ok } })).ok);
});

test('S4a F7: the commit checks again what changed since the check: a retired segment, a dropped put, an allowance taken back', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const between = async (put: string, replaces: string[], meanwhile: () => Promise<void>, runnerId = LAPTOP) => {
    const parts = await upParts(b, runnerId, padded(runnerId, span, 9000), put, replaces);
    const before = indexUsage(b, runnerId);
    let once = false;
    // Part 0's front read as it is, then the change, before the commit.
    const out = putSeg(b, { runnerId, put, span, replaces, segment: { builtRev: 5, buildSeq: 1, parts } }, async (id, range) => {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')!;
      const res = new Response(blobsOf(b).get(id)!.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 });
      if (!once) await meanwhile();
      once = true;
      return res;
    });
    return { out, parts, before };
  };
  const old = await segment(b, LAPTOP, MiB, 1, { counted: true });
  const r1 = await between('a', [old], async () => {
    await b.ctx.db.patch(old, { retireAt: Date.now() + RETIRE_MS });
  });
  assert.equal((await r1.out).refused, 'stale');
  assert.deepEqual([b.hasFile(r1.parts[0]!), indexUsage(b, LAPTOP)], [false, [r1.before[0]! - 9000, r1.before[1]! - 1]]);
  const r2 = await between('b', [], async () => {
    await indexUrl(b, OWNER, LAPTOP, 1000, [], 'other');
  });
  assert.equal((await r2.out).refused, 'gone');
  // The newer put, which dropped it, is untouched by its discard.
  assert.deepEqual(b.rows('archiveStaging').map((r) => [r.put, r.tickets.length]), [['other', 1]]);
  assert.equal(b.hasFile(r2.parts[0]!), false);
  // A runner paying from its own allowance (a box's), the owner acting for it.
  const BOXED = 'boxrun000001';
  await b.ctx.db.insert('runners', { runnerId: BOXED, name: BOXED, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0, box: { serviceId: 'svc' } });
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: true });
  const r3 = await between(
    'c',
    [],
    async () => {
      await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: false });
    },
    BOXED,
  );
  assert.equal(await outcome(r3.out), 'forbidden');
  assert.deepEqual([b.hasFile(r3.parts[0]!), indexUsage(b, BOXED)], [false, [0, 0]]);
  assert.deepEqual([b.rows('archiveSegmentFiles').length, b.rows('archiveSegments').length], [0, 1]);
});

test('S4a F8, S7: for its 30 s a retired segment takes no room from a new one, and the usage says how much is leaving, staged parts of a put given up too; a replacement that does not grow still goes', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const s = 9000;
  const old = await putWhole(b, LAPTOP, 'old', span, padded(LAPTOP, span, s));
  const next = await putWhole(b, LAPTOP, 'new', span, padded(LAPTOP, span, s), [old.answer.id]);
  assert.ok(next.answer.ok);
  assert.deepEqual(indexUsage(b, LAPTOP), [2 * s, 2]);
  await fillIndex(b, SHARE - 2 * s + 1);
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, s, [], 'netnew')), 'retryLater');
  await fillIndex(b, SHARE - 2 * s);
  assert.equal(await part(b, LAPTOP, 'n0', s, [], { put: 'netnew' }), true);
  const usage = await call(b.ctx, archive.textUsage, { key: OWNER, runnerId: LAPTOP });
  assert.deepEqual([usage.total - usage.textTotal, usage.leaving], [SHARE + s, 2 * s]);
  const again = await putWhole(b, LAPTOP, 'again', span, padded(LAPTOP, span, s), [next.answer.id]);
  assert.ok(again.answer.ok, JSON.stringify(again.answer));
});

test("S4a F12 and T1: a runner's purge takes its segments, files first, and a part under 4 KiB counts down to zero", async () => {
  const b = await setup4();
  const DESK = 'desk00000001';
  await b.ctx.db.insert('runners', { runnerId: DESK, name: DESK, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  const span = { t0: 0, t1: null };
  // Its last part 100 bytes: counted, and its file row, at the 4 KiB charge.
  const one = await putWhole(b, DESK, 'one', span, padded(DESK, span, PART_BYTES + 100));
  assert.ok(one.answer.ok);
  assert.deepEqual(b.rows('archiveSegmentFiles').map((f) => f.bytes), [PART_BYTES, MIN]);
  assert.deepEqual([b.rows('archiveSegments')[0]!.bytes, b.rows('archiveSegments')[0]!.front.bytes], [PART_BYTES + MIN, PART_BYTES + 100]);
  assert.deepEqual(indexUsage(b, DESK), [PART_BYTES + MIN, 2]);
  const two = await putWhole(b, DESK, 'two', span, padded(DESK, span, 9000), [one.answer.id]);
  assert.ok(two.answer.ok);
  // The purge of a retired one (S4p's, the same function) counts down to what's left: zero of it.
  await call(b.ctx, { handler: (ctx: unknown) => purgeSegment(ctx, b.rows('archiveSegments').find((x) => x._id === one.answer.id)) }, {});
  assert.deepEqual([indexUsage(b, DESK), one.parts.map((p) => b.hasFile(p))], [[9000, 1], [false, false]]);
  const three = await putWhole(b, DESK, 'three', span, padded(DESK, span, 9000), [two.answer.id]);
  assert.ok(three.answer.ok);
  await b.ctx.db.insert('runnerKeys', { runnerId: DESK, keyHash: await sha256('tbr_desk'), name: 'desk', createdAt: 1 });
  await call(b.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: DESK });
  let done = false;
  for (let i = 0; i < 20 && !done; i++) done = (await call(b.ctx, sync.purgeRunner, { key: OWNER, runnerId: DESK })).done;
  assert.ok(done);
  assert.deepEqual([b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length, [...two.parts, ...three.parts].map((p) => b.hasFile(p)), b.rows('archiveUsage').filter((u) => u.runnerId === DESK)], [0, 0, [false, false], []]);
});

test('S4a F13: a put with no segment only retires; again it is stale', async () => {
  const b = await setup4();
  const a = await segment(b, LAPTOP, MiB, 1, { t0: 10 });
  const c = await segment(b, LAPTOP, MiB, 1, { t0: 20 });
  const args = { put: 'r', span: { t0: 0, t1: null }, replaces: [a, c].sort() };
  assert.deepEqual(await putSeg(b, args), { ok: true });
  assert.deepEqual([b.rows('archiveSegments').length, await liveIds(b)], [2, []]);
  assert.equal((await putSeg(b, args)).refused, 'stale');
  // One with a stored part of its put isn't retire-only: a runner breaking the contract, stopped (not a replan).
  const d = await segment(b, LAPTOP, MiB, 1, { t0: 30 });
  await upParts(b, LAPTOP, padded(LAPTOP, { t0: 0, t1: null }, 9000), 's', [d]);
  assert.equal((await putSeg(b, { put: 's', span: { t0: 0, t1: null }, replaces: [d] })).refused, 'badArgs');
  assert.equal(retired(b, d), undefined);
});

test("S4a F14: the owner's alone: a runner key and a box key refused, the owner acting for a runner without a key works", async () => {
  const b = await setup4();
  await segment(b, MINI, MiB, 1);
  assert.equal(await outcome(live(b, MINI, MINI_KEY)), 'forbidden');
  assert.equal(await outcome(putSeg(b, { key: MINI_KEY, runnerId: MINI, put: 'p', span: { t0: 0, t1: null } })), 'forbidden');
  assert.equal(await outcome(live(b, MINI)), 'forbidden', 'the owner key for a runner with a key of its own');
  assert.equal((await live(b, LAPTOP)).segments.length, 0);
  assert.deepEqual(await putSeg(b, { put: 'p', span: { t0: 0, t1: null } }), { ok: true });
  const s = await boxBackend();
  const got = await s.boot();
  assert.equal(await outcome(call(s.ctx, archive.liveSegments, { key: got.boxKey, runnerId: BOX_RUNNER })), 'forbidden');
  assert.equal(await outcome(call(actionCtx(s as never), archive.putSegment, { key: got.boxKey, runnerId: BOX_RUNNER, put: 'p', span: { t0: 0, t1: null }, replaces: [] })), 'forbidden');
});

test('S4a F15: liveSegments answers at most 512, in t0 order, saying there are more; never a retired one', async () => {
  const b = await setup4();
  await segment(b, LAPTOP, MiB, 1, { t0: 0, retireAt: Date.now() + RETIRE_MS });
  for (let i = MAX_LIVE; i >= 0; i--) await segment(b, LAPTOP, MiB, 1, { t0: i + 1 });
  const got = await live(b);
  assert.equal(got.more, true);
  assert.deepEqual(got.segments.map((s) => s.t0), Array.from({ length: MAX_LIVE }, (_, i) => i + 1));
  const one = b.rows('archiveSegments').find((s) => s.t0 === MAX_LIVE + 1)!;
  await b.ctx.db.patch(one._id, { retireAt: Date.now() + RETIRE_MS });
  assert.deepEqual([(await live(b)).more, (await live(b)).segments.length], [false, MAX_LIVE]);
});

test('S4a F16: more than 64 live segments starting in the span is tooMany, and nothing is retired', async () => {
  const b = await setup4();
  const ids: string[] = [];
  for (let i = 0; i < 65; i++) ids.push(await segment(b, LAPTOP, MiB, 1, { t0: i + 1 }));
  assert.equal((await putSeg(b, { put: 'many', span: { t0: 0, t1: null }, replaces: ids.slice(0, 64).sort() })).refused, 'tooMany');
  assert.deepEqual(b.rows('archiveSegments').filter((s) => s.retireAt !== undefined), []);
  // Shape: more than 64 named, or one twice.
  assert.equal((await putSeg(b, { put: 'many', span: { t0: 0, t1: null }, replaces: ids.sort() })).refused, 'badArgs');
  assert.equal((await putSeg(b, { put: 'twice', span: { t0: 0, t1: null }, replaces: [ids[0]!, ids[0]!] })).refused, 'badArgs');
  assert.equal((await putSeg(b, { put: 'span', span: { t0: 5, t1: 5 } })).refused, 'badArgs');
});

test('S4a T2: a put whose tickets all lapsed with nothing stored binds nothing: its name starts again with other replaces', async () => {
  const b = await setup4();
  const seg = await segment(b, LAPTOP, MiB, 1);
  await indexUrl(b, OWNER, LAPTOP, 1000, [], 'p');
  assert.equal(await outcome(indexUrl(b, OWNER, LAPTOP, 1000, [seg], 'p')), 'badArgs', 'while its ticket lives');
  assert.match(await at(61 * 60_000, () => indexUrl(b, OWNER, LAPTOP, 1000, [seg], 'p')), /ticket=/);
  assert.deepEqual(b.rows('archiveStaging').map((r) => [r.put, r.replaces, r.tickets.length]), [['p', [seg], 1]]);
});

test('S4a T3: a committed put takes its staging: a stray ticket is refused at its claim or finish, uncounted; attach asserts each part is the put\'s', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'p');
  const t1 = ticketOf(await indexUrl(b, OWNER, LAPTOP, 1000, [], 'p'));
  const t2 = ticketOf(await indexUrl(b, OWNER, LAPTOP, 1000, [], 'p'));
  const c2 = await call(b.ctx, archive.claimTextUpload, { ticket: t2 });
  assert.ok(c2.claim);
  const done = await putSeg(b, { put: 'p', span, segment: { builtRev: 5, buildSeq: 1, parts } });
  assert.ok(done.ok);
  assert.deepEqual(b.rows('archiveStaging'), []);
  const usage1 = indexUsage(b, LAPTOP);
  assert.equal(await call(b.ctx, archive.claimTextUpload, { ticket: t1 }), false);
  assert.equal(await call(b.ctx, archive.finishTextUpload, { ticket: t2, claim: c2.claim, storageId: b.file('late', 1000), bytes: 1000 }), false);
  assert.deepEqual(indexUsage(b, LAPTOP), usage1);
  // Each assert, alone broken: the runner, the kind, the put, the record.
  const seg = done.id as string;
  const attach = (uploads: string[]) => call(b.ctx, { handler: (ctx: unknown) => attachIndexParts(ctx, LAPTOP, 'q', uploads, seg) }, {});
  const row = (f: Record<string, unknown>) => b.ctx.db.insert('archiveUploads', { ticketHash: 'x', runnerId: LAPTOP, issuedAt: Date.now(), kind: 'index', put: 'q', storageId: b.file(`f${Math.random()}`, 1000), bytes: 1000, ...f }) as Promise<string>;
  const cases = { runner: await row({ runnerId: MINI }), kind: await row({ kind: 'text' }), put: await row({ put: 'r' }), record: await row({}) };
  const good = await row({});
  const extra = await row({});
  await b.ctx.db.insert('archiveStaging', { runnerId: LAPTOP, put: 'q', replaces: [], tickets: [], parts: [cases.runner, cases.kind, cases.put, good, extra].map((upload) => ({ upload, bytes: MIN })) });
  for (const [what, id] of Object.entries(cases)) await assert.rejects(attach([good, id]), /attachIndexParts/, what);
  assert.equal(b.rows('archiveSegmentFiles').length, 1);
  await attach([good]);
  // The rest of the record's parts discarded, the record gone.
  const fileOf = (id: string) => b.rows('archiveUploads').find((u) => u._id === id)!;
  assert.deepEqual([b.rows('archiveStaging').length, b.rows('archiveSegmentFiles').length, fileOf(extra).storageId], [0, 2, undefined]);
});

test('S4a T7: the part expiry run early runs again at its time, rather than leave the part to the sweep', async () => {
  const b = await setup4();
  const [p] = await upParts(b, LAPTOP, padded(LAPTOP, { t0: 0, t1: null }, 9000), 'p');
  const u = b.rows('archiveUploads').find((r) => r.storageId === p)!;
  const jobs = () => (b.scheduled as { fn: string; args: { id: string } }[]).filter((j) => j.fn.endsWith('expireIndexUpload'));
  assert.equal(jobs().length, 1);
  await atTime(u.expireAt - 5, () => call(b.ctx, archive.expireIndexUpload, { id: u._id }));
  assert.deepEqual([b.hasFile(p!), jobs().length], [true, 2]);
  await atTime(u.expireAt, () => call(b.ctx, archive.expireIndexUpload, jobs()[1]!.args));
  assert.deepEqual([b.hasFile(p!), indexUsage(b, LAPTOP), jobs().length], [false, [0, 0], 2]);
});

test('S4a T9: a ticket claimed at minute 59 holds its place at 65 and finishes at 73; a rate-limited ticket for a new put leaves the old put alone', async () => {
  const b = await setup4();
  for (let i = 0; i < PUT_MAX_PARTS - 1; i++) assert.equal(await part(b, LAPTOP, `s${i}`, MiB, [], { put: 'p' }), true);
  const t = ticketOf(await indexUrl(b, OWNER, LAPTOP, MiB, [], 'p'));
  const c = await at(59 * 60_000, () => call(b.ctx, archive.claimTextUpload, { ticket: t }));
  assert.ok(c.claim);
  assert.equal(await at(65 * 60_000, () => outcome(indexUrl(b, OWNER, LAPTOP, MiB, [], 'p'))), 'retryLater', 'a ninth refused');
  assert.equal(await at(73 * 60_000, () => call(b.ctx, archive.finishTextUpload, { ticket: t, claim: c.claim, storageId: b.file('late', MiB), bytes: MiB })), true);
  assert.equal(b.rows('archiveStaging')[0]!.parts.length, PUT_MAX_PARTS);
  // The hour's URLs used up: a new put's ticket refused, the old put as it was.
  const b2 = await setup4();
  assert.equal(await part(b2, LAPTOP, 'old', MiB, [], { put: 'old' }), true);
  for (let i = 0; i < 599; i++) await call(b2.ctx, archive.textUploadUrl, { key: OWNER, runnerId: LAPTOP });
  const before = JSON.stringify(b2.rows('archiveStaging'));
  assert.equal(await outcome(indexUrl(b2, OWNER, LAPTOP, MiB, [], 'new')), 'rateLimited');
  assert.deepEqual([JSON.stringify(b2.rows('archiveStaging')), b2.hasFile('old'), indexUsage(b2, LAPTOP)], [before, true, [MiB, 1]]);
});

test("S4a F12: a runner's purge pages through many multi-part segments, each whole, ending at zero", async () => {
  const b = await setup4();
  const DESK = 'desk00000002';
  await b.ctx.db.insert('runners', { runnerId: DESK, name: DESK, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0 });
  const files: string[] = [];
  const N = 12;
  for (let s = 0; s < N; s++) {
    const seg = await segment(b, DESK, PUT_MAX_PARTS * PART_BYTES, PUT_MAX_PARTS, { t0: s, counted: true, ...(s % 2 ? { retireAt: Date.now() + RETIRE_MS } : {}) });
    for (let p = 0; p < PUT_MAX_PARTS; p++) {
      const id = b.file(`d${s}p${p}`, PART_BYTES);
      files.push(id);
      await b.ctx.db.insert('archiveSegmentFiles', { segmentId: seg, part: p, storageId: id, bytes: PART_BYTES });
    }
  }
  await b.ctx.db.insert('runnerKeys', { runnerId: DESK, keyHash: await sha256('tbr_desk2'), name: 'desk', createdAt: 1 });
  await call(b.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: DESK });
  // Each call leaves every segment whole: all its files and rows, or none.
  const whole = () => {
    for (const seg of b.rows('archiveSegments').filter((x) => x.runnerId === DESK)) {
      const rows = b.rows('archiveSegmentFiles').filter((f) => f.segmentId === seg._id);
      assert.equal(rows.length, PUT_MAX_PARTS);
      assert.ok(rows.every((f) => b.hasFile(f.storageId)));
    }
    assert.equal(b.rows('archiveSegmentFiles').length, b.rows('archiveSegments').filter((x) => x.runnerId === DESK).length * PUT_MAX_PARTS);
  };
  let done = false;
  const left: number[] = [];
  for (let i = 0; i < 30 && !done; i++) {
    done = (await call(b.ctx, sync.purgeRunner, { key: OWNER, runnerId: DESK })).done;
    whole();
    const n = b.rows('archiveSegments').length;
    left.push(n);
    // Counted down with each segment, until the usage row itself goes.
    if (n) assert.deepEqual(indexUsage(b, DESK), [n * PUT_MAX_PARTS * PART_BYTES, n * PUT_MAX_PARTS]);
  }
  assert.ok(done);
  assert.ok(left.filter((n) => n > 0 && n < N).length >= 2, `several calls part way: ${left.join(',')}`);
  assert.deepEqual([b.rows('archiveSegments').length, files.filter((f) => b.hasFile(f)), b.rows('archiveUsage').filter((u) => u.runnerId === DESK)], [0, [], []]);
});

// ---- stage 3, piece B's S4p: the purge of retired segments, and S4a's follow-ups


test('S4p F9: a retired segment leaves liveSegments at once, keeps its files for 30 s, and then goes whole, counted down; a run a moment early runs again at its time', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const old = await putWhole(b, LAPTOP, 'old', span, padded(LAPTOP, span, PART_BYTES + 100));
  const next = await putWhole(b, LAPTOP, 'new', span, padded(LAPTOP, span, 9000), [old.answer.id]);
  assert.ok(next.answer.ok);
  assert.deepEqual(await liveIds(b), [next.answer.id]);
  assert.equal(purgeJobs(b).length, 1, 'one purge scheduled by the put');
  const { due } = purgeJobs(b)[0]!.args;
  assert.equal(due, retired(b, old.answer.id), 'for the time it gave the segment');
  // 1 ms before its time (the scheduler's clock ahead of this one): nothing of it goes, and it runs again at that time.
  assert.equal(await atTime(due - 1, () => call(b.ctx, archive.purgeRetired, { due })), 0);
  assert.deepEqual([old.parts.map((p) => b.hasFile(p)), b.rows('archiveSegments').length, b.rows('archiveSegmentFiles').length], [[true, true], 2, 3]);
  assert.deepEqual(purgeJobs(b).map((j) => j.args), [{ due }, { due }], 're-armed for its own time');
  // At its time, the re-armed run: its files, rows and segment, counted down to the new one alone.
  assert.equal(await atTime(due, () => call(b.ctx, archive.purgeRetired, purgeJobs(b)[1]!.args)), 1);
  assert.deepEqual([old.parts.map((p) => b.hasFile(p)), b.rows('archiveSegments').map((s) => s._id), b.rows('archiveSegmentFiles').length, indexUsage(b, LAPTOP)], [[false, false], [next.answer.id], 1, [9000, 1]]);
  assert.equal(purgeJobs(b).length, 2, 'its time passed and not a full run: no other');
});

test('S4p: a put that only retires schedules the purge too, and the purge takes the segments it retired', async () => {
  const b = await setup4();
  const a = await filed(b, LAPTOP, MiB, 1, { t0: 10 });
  assert.deepEqual(await putSeg(b, { put: 'r', span: { t0: 0, t1: null }, replaces: [a] }), { ok: true });
  assert.equal(purgeJobs(b).length, 1);
  const { due } = purgeJobs(b)[0]!.args;
  assert.equal(await atTime(due, () => call(b.ctx, archive.purgeRetired, { due })), 1);
  assert.deepEqual([b.rows('archiveSegments').length, indexUsage(b, LAPTOP)], [0, [0, 0]]);
});

test('S4p: ten puts in a row, each run early: at most ten purges waiting at once, each gone once its time is up', async () => {
  const b = await setup4();
  for (let i = 0; i < 10; i++) {
    const s = await filed(b, LAPTOP, MiB, 1, { t0: i * 10 });
    await at(i * 1000, () => putSeg(b, { put: `r${i}`, span: { t0: i * 10, t1: i * 10 + 5 }, replaces: [s] }));
  }
  // Every job the scheduler holds runs, oldest first, until none is left: each put's first 1 ms early, any after at its time.
  let runs = 0;
  for (;;) {
    const jobs = purgeJobs(b);
    assert.ok(jobs.length - runs <= 10, `${jobs.length - runs} waiting`);
    const job = jobs[runs];
    if (!job || runs >= 40) break;
    const { due } = job.args;
    const first = jobs.findIndex((j) => j.args.due === due) === runs;
    await atTime(due - (first ? 1 : 0), () => call(b.ctx, archive.purgeRetired, { due }));
    runs++;
  }
  assert.deepEqual([runs, b.rows('archiveSegments').length, indexUsage(b, LAPTOP)], [20, 0, [0, 0]]);
});

test('S4p F10: 70 retired segments: a run takes PURGE_SEGMENTS whole and runs again until done; with no run, pruneFiles takes them, whole, each run scheduling the next', async () => {
  assert.equal(PURGE_SEGMENTS, 16);
  for (const by of ['scheduled', 'pruneFiles'] as const) {
    const b = await setup4();
    const files: string[] = [];
    for (let s = 0; s < 70; s++) {
      const seg = await segment(b, LAPTOP, 2 * PART_BYTES, 2, { t0: s, counted: true, retireAt: Date.now() - 1 });
      for (let p = 0; p < 2; p++) {
        files.push(b.file(`r${s}p${p}`, PART_BYTES));
        await b.ctx.db.insert('archiveSegmentFiles', { segmentId: seg, part: p, storageId: files.at(-1)!, bytes: PART_BYTES });
      }
    }
    const whole = () => {
      const segs = b.rows('archiveSegments');
      assert.equal(b.rows('archiveSegmentFiles').length, segs.length * 2);
      assert.equal(files.filter((f) => b.hasFile(f)).length, segs.length * 2);
      assert.deepEqual(indexUsage(b, LAPTOP), [segs.length * 2 * PART_BYTES, segs.length * 2]);
    };
    // The first run by hand; every one after only as the one before scheduled it.
    const fn = by === 'scheduled' ? archive.purgeRetired : sync.pruneFiles;
    const name = by === 'scheduled' ? 'purgeRetired' : 'pruneFiles';
    let args: Record<string, unknown> | undefined = by === 'scheduled' ? { due: Date.now() - 1 } : {};
    const left: number[] = [];
    while (args && left.length < 20) {
      b.scheduled.length = 0;
      await call(b.ctx, fn, args);
      whole();
      left.push(b.rows('archiveSegments').length);
      args = (b.scheduled as { fn: string; args: Record<string, unknown> }[]).find((j) => j.fn.endsWith(name))?.args;
    }
    assert.deepEqual(left, [54, 38, 22, 6, 0], by);
    assert.deepEqual([b.rows('archiveSegments').length, files.filter((f) => b.hasFile(f)), indexUsage(b, LAPTOP)], [0, [], [0, 0]], by);
  }
});

test('S4p: a run of the purge or the sweep counts a runner down once, and leaves live segments and retired ones not yet due alone', async () => {
  const b = await setup4();
  const DESK = 'desk00000001';
  const live = await filed(b, LAPTOP, MiB, 1, { t0: 1 });
  const soon = await filed(b, LAPTOP, MiB, 1, { t0: 2, retireAt: Date.now() + 10_000 });
  for (let i = 0; i < 3; i++) await filed(b, LAPTOP, MiB, 1, { t0: 10 + i, retireAt: Date.now() - 1 });
  await filed(b, DESK, MiB, 2, { t0: 0, retireAt: Date.now() - 1 });
  // The usage rows each run writes: one a runner, however many of its segments go.
  const db = b.ctx.db as { patch: (...a: unknown[]) => Promise<unknown> };
  const patch = db.patch;
  let usageWrites = 0;
  db.patch = (...a: unknown[]) => {
    if (a[0] === 'archiveUsage') usageWrites++;
    return patch.apply(db, a);
  };
  try {
    await call(b.ctx, sync.pruneFiles, {});
    assert.deepEqual(b.rows('archiveSegments').map((r) => r._id).sort(), [live, soon].sort());
    assert.deepEqual([indexUsage(b, LAPTOP), indexUsage(b, DESK), usageWrites], [[2 * MiB, 2], [0, 0], 2]);
    // The purge the same, run before the not-yet-due one's time.
    for (let i = 0; i < 3; i++) await filed(b, LAPTOP, MiB, 1, { t0: 20 + i, retireAt: Date.now() - 1 });
    usageWrites = 0;
    await call(b.ctx, archive.purgeRetired, { due: Date.now() - 1 });
    assert.deepEqual([b.rows('archiveSegments').map((r) => r._id).sort(), indexUsage(b, LAPTOP), usageWrites], [[live, soon].sort(), [2 * MiB, 2], 1]);
  } finally {
    db.patch = patch;
  }
});

test('S4p F11: a part attached at minute 59 is deleted neither by its hour nor by the sweep', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'p');
  const done = await at(59 * 60_000, () => putSeg(b, { put: 'p', span, segment: { builtRev: 5, buildSeq: 1, parts } }));
  assert.ok(done.ok);
  const job = (b.scheduled as { fn: string; args: { id: string } }[]).find((j) => j.fn.endsWith('expireIndexUpload'))!;
  await at(60 * 60_000 + 1, () => call(b.ctx, archive.expireIndexUpload, job.args));
  await at(61 * 60_000, () => call(b.ctx, sync.pruneFiles, {}));
  assert.deepEqual([b.hasFile(parts[0]!), b.rows('archiveSegmentFiles').length, indexUsage(b, LAPTOP)], [true, 1, [9000, 1]]);
});

test('S4p: part 0 gone between the check and the read is gone (replan), or the put in if another call committed it; never front', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const two = padded(LAPTOP, span, PART_BYTES + 100);
  // Its hour came: expired (no URL by then).
  const e = await upParts(b, LAPTOP, two, 'e');
  const ue = b.rows('archiveUploads').find((u) => u.storageId === e[0])!;
  const expired = await putSeg(b, { put: 'e', span, segment: { builtRev: 5, buildSeq: 1, parts: e } }, undefined, async () => {
    await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, { id: ue._id }));
  });
  assert.equal(expired.refused, 'gone');
  assert.deepEqual([e.map((p) => b.hasFile(p)), b.rows('archiveStaging'), indexUsage(b, LAPTOP)], [[false, false], [], [0, 0]]);
  // Another put's first ticket dropped it (a 404 by the read).
  const d = await upParts(b, LAPTOP, two, 'd');
  let once = false;
  const dropped = await putSeg(b, { put: 'd', span, segment: { builtRev: 5, buildSeq: 1, parts: d } }, async () => {
    if (!once) await indexUrl(b, OWNER, LAPTOP, 1000, [], 'other');
    once = true;
    return undefined;
  });
  assert.equal(dropped.refused, 'gone');
  assert.deepEqual(b.rows('archiveStaging').map((r) => r.put), ['other'], "the newer put's record untouched");
  // The same put committed by another call meanwhile, the read then failing to find it: that put's answer.
  const c = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'c');
  const args = { put: 'c', span, segment: { builtRev: 5, buildSeq: 1, parts: c } };
  let other: Put | undefined;
  const mine = await putSeg(b, args, async () => {
    other ??= await putSeg(b, args);
    return new Response(null, { status: 404 });
  });
  assert.ok(other?.ok);
  assert.deepEqual(mine, other);
  assert.deepEqual([b.hasFile(c[0]!), b.rows('archiveSegmentFiles').length], [true, 1]);
});

test("S4p: a part's hour runs from its put's newest part, so a slow put can still go", async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const bytes = padded(LAPTOP, span, PART_BYTES + 100);
  const [p0] = await upParts(b, LAPTOP, bytes.slice(0, PART_BYTES), 'slow');
  const p1 = await at(50 * 60_000, () => upParts(b, LAPTOP, bytes.slice(PART_BYTES), 'slow'));
  const u0 = b.rows('archiveUploads').find((u) => u.storageId === p0)!;
  // Part 0's own expiry, at its first hour: runs again at the newer one.
  await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, { id: u0._id }));
  assert.equal(b.hasFile(p0!), true);
  const ok = await at(62 * 60_000, () => putSeg(b, { put: 'slow', span, segment: { builtRev: 5, buildSeq: 1, parts: [p0!, ...p1] } }));
  assert.ok(ok.ok, JSON.stringify(ok));
});

test("S4p: a slow put abandoned: its first part is deleted at the newer hour, by its own re-armed call, and counted down", async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const bytes = padded(LAPTOP, span, PART_BYTES + 100);
  const [p0] = await upParts(b, LAPTOP, bytes.slice(0, PART_BYTES), 'slow');
  const p1 = await at(50 * 60_000, () => upParts(b, LAPTOP, bytes.slice(PART_BYTES), 'slow'));
  const u0 = b.rows('archiveUploads').find((u) => u.storageId === p0)!;
  const jobs = () => (b.scheduled as { fn: string; args: { id: string } }[]).filter((j) => j.fn.endsWith('expireIndexUpload') && j.args.id === u0._id);
  assert.equal(jobs().length, 1);
  await at(61 * 60_000, () => call(b.ctx, archive.expireIndexUpload, jobs()[0]!.args));
  assert.deepEqual([b.hasFile(p0!), jobs().length], [true, 2], 'moved, and its call re-armed');
  const moved = b.rows('archiveUploads').find((r) => r._id === u0._id)!.expireAt;
  await atTime(moved, () => call(b.ctx, archive.expireIndexUpload, jobs()[1]!.args));
  assert.equal(b.hasFile(p0!), false);
  assert.deepEqual(indexUsage(b, LAPTOP), [MIN, 1], 'the newer part (100 bytes) alone still counted');
  assert.ok(b.hasFile(p1[0]!));
});

test('S4p: a 206 a little long or a body with no stream is read; a read ended early leaves nothing open', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const long = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'long');
  assert.ok((await putSeg(b, { put: 'long', span, segment: { builtRev: 5, buildSeq: 1, parts: long } }, async (id) => new Response(blobsOf(b).get(id)!.slice(0, SLOT_BYTES + 1), { status: 206 }))).ok);
  const nobody = await upParts(b, LAPTOP, padded(LAPTOP, { t0: 10, t1: null }, 9000), 'nobody');
  const flat = (bytes: Uint8Array) => ({ status: 206, body: null, arrayBuffer: async () => bytes.slice().buffer }) as unknown as Response;
  assert.ok((await putSeg(b, { put: 'nobody', span: { t0: 10, t1: null }, segment: { builtRev: 5, buildSeq: 1, parts: nobody } }, async (id) => flat(blobsOf(b).get(id)!.slice(0, SLOT_BYTES)))).ok);
  // An error status's body is cancelled, not left to the collector.
  const p = await upParts(b, LAPTOP, padded(LAPTOP, { t0: 20, t1: null }, 9000), 'p');
  let cancelled = 0;
  const body = () => new ReadableStream({ cancel: () => void cancelled++ });
  for (const status of [503, 404]) {
    await outcome(putSeg(b, { put: 'p', span: { t0: 20, t1: null }, segment: { builtRev: 5, buildSeq: 1, parts: p } }, async () => new Response(body(), { status }))).catch(() => undefined);
  }
  assert.equal(cancelled, 2);
  // A long body read only as far as the front: cancelled once, and let go of (not left locked to a reader).
  const long2 = await upParts(b, LAPTOP, padded(LAPTOP, { t0: 30, t1: null }, 9000), 'long2');
  let res: Response | undefined;
  let bodyCancels = 0;
  const served = await putSeg(b, { put: 'long2', span: { t0: 30, t1: null }, segment: { builtRev: 5, buildSeq: 1, parts: long2 } }, async (id) => {
    const bytes = blobsOf(b).get(id)!;
    res = new Response(new ReadableStream({ start: (c) => c.enqueue(bytes.slice(0, SLOT_BYTES)), cancel: () => void bodyCancels++ }), { status: 200 });
    return res;
  });
  assert.ok(served.ok, JSON.stringify(served));
  assert.deepEqual([res?.body?.locked, bodyCancels], [false, 1]);
});

test("S4p: the check's own refusals: replaces not the record's, forbidden (discarded), and unsorted replaces read as sorted", async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const a = await segment(b, LAPTOP, MiB, 1, { t0: 10, counted: true });
  const c = await segment(b, LAPTOP, MiB, 1, { t0: 20, counted: true });
  const p = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'p', [a]);
  assert.equal((await putSeg(b, { put: 'p', span, replaces: [c], segment: { builtRev: 5, buildSeq: 1, parts: p } })).refused, 'badArgs');
  assert.equal(b.hasFile(p[0]!), false);
  // Unsorted: the same set.
  const q = await upParts(b, LAPTOP, padded(LAPTOP, span, 9000), 'q', [c, a].sort());
  const unsorted = [a, c].sort().reverse();
  const qArgs = { put: 'q', span, replaces: unsorted, segment: { builtRev: 5, buildSeq: 1, parts: q } };
  const qPut = await putSeg(b, qArgs);
  assert.ok(qPut.ok);
  // Its answer lost, asked again unsorted (and sorted): the same segment.
  assert.deepEqual(await putSeg(b, qArgs), qPut);
  assert.deepEqual(await putSeg(b, { ...qArgs, replaces: [a, c].sort() }), qPut);
  assert.equal(b.rows('archiveSegments').filter((r) => r.put === 'q').length, 1);
  // Forbidden at the check: the allowance taken back after the upload, before the put.
  const BOXED = 'boxrun000002';
  await b.ctx.db.insert('runners', { runnerId: BOXED, name: BOXED, version: '1', lastSeenAt: Date.now(), startedAt: new Date().toISOString(), draining: false, threadCount: 0, box: { serviceId: 'svc2' } });
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: true });
  const f = await upParts(b, BOXED, padded(BOXED, span, 9000), 'f');
  await call(b.ctx, archive.allowTextUploads, { key: OWNER, runnerId: BOXED, allowed: false });
  let read = false;
  assert.equal(await outcome(putSeg(b, { runnerId: BOXED, put: 'f', span, segment: { builtRev: 5, buildSeq: 1, parts: f } }, async () => ((read = true), undefined))), 'forbidden');
  assert.deepEqual([read, b.hasFile(f[0]!), indexUsage(b, BOXED)], [false, false, [0, 0]]);
});

test('S4p: a front read that fails while a retry of the same put commits: the retry is in, the failed call discards nothing, and asking again answers the same', async () => {
  const b = await setup4();
  const span = { t0: 0, t1: null };
  const parts = await upParts(b, LAPTOP, padded(LAPTOP, span, PART_BYTES + 100), 'p');
  const args = { put: 'p', span, segment: { builtRev: 5, buildSeq: 1, parts } };
  let retry: Put | undefined;
  const first = putSeg(b, args, async () => {
    retry ??= await putSeg(b, args);
    throw new Error('network');
  });
  assert.equal(await outcome(first), 'retryLater');
  assert.ok(retry?.ok);
  assert.deepEqual([parts.map((p) => b.hasFile(p)), b.rows('archiveSegmentFiles').length], [[true, true], 2]);
  assert.deepEqual(await putSeg(b, args), retry);
});

test("S4b: a segment's caps are one set: Convex's put takes what the runner's SEG_MAX says, its bytes the parts' and within the shared margin, and a segment that size reads as one", () => {
  assert.deepEqual([PUT_MAX_PARTS, PUT_MAX_BYTES], [SEG_MAX_PARTS, SEG_MAX_BYTES], "Convex's put and the runner's SEG_MAX");
  assert.equal(SEG_MAX_BYTES, SEG_MAX_PARTS * PART_BYTES, 'whole parts');
  // The swap's peak (old and new both stored until the old go) is at most the shared margin.
  assert.ok(SEG_MAX_BYTES <= RESEND_BYTES, `${SEG_MAX_BYTES} past the margin ${RESEND_BYTES}`);
  // Until S5 caps a build at it, the writer allows more, never less: anything put is a segment it can make and read.
  assert.ok(SEG_MAX_BYTES <= MAX_SEGMENT_BYTES);
});
