// An expired box's rows go in the end (convex/boxService.ts purgeExpiredBoxes).
// Before, nothing ever purged a box, so every virtual-runner thread left a
// `runners` row for good, read by every full read of runners: the held-push
// cron every 2 minutes, each keyed heartbeat's name check, the runners lists
// (code review, 20 Nov 2026). An expired box (its save gone, so it can't come
// back) keeps showing, and saying so, for its virtual runner's
// deleteAfterDays again; then it goes with its thread and runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { call, load, memoryBackend, THREAD_BASICS } from '../helpers/convex-memory.ts';

const boxService = load('boxService');
const sync = load('sync');
const DAY = 24 * 60 * 60_000;
const DAYS = 14;

async function world() {
  const b = memoryBackend();
  const serviceId = await b.ctx.db.insert('runnerServices', { name: 'Cloud', provider: 'fly', box: { cpus: 1, memoryMb: 1024 }, image: 'registry.fly.io/img@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', limits: { maxBoxes: 5, idleSleepMinutes: 10, maxAwakeHoursPerDay: 8, deleteAfterDays: DAYS }, createdAt: 1 });
  // The main Mac, which stays whatever happens.
  await b.ctx.db.insert('runners', { runnerId: 'mac000000001', name: 'Laptop', version: '1', lastSeenAt: Date.now(), startedAt: 'x', draining: false, threadCount: 1, byOwner: true });
  const box = async (n: number, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const runnerId = `box00000000${n}`;
    const threadId = `thread-${n}`;
    const id = await b.ctx.db.insert('boxes', { serviceId, threadId, runnerId, provider: 'fly', boxState: state, boxStateTimers: [], sealedThreadKey: 's', repo: { origin: 'o', subfolder: '', baseBranch: 'main' }, login: 'claude-main', createdAt: 1, ...extra });
    await b.ctx.db.insert('runners', { runnerId, name: `box ${n}`, version: '1', lastSeenAt: 1, startedAt: 'x', draining: false, threadCount: 1, box: { serviceId } });
    await b.ctx.db.insert('runnerStats', { runnerId, at: 1 } as never);
    await b.ctx.db.insert('threads', { threadId, runnerId, ...THREAD_BASICS, title: `T${n}`, view: 'den', needsYou: false });
    await b.ctx.db.insert('threadIndex', { threadId, runnerId, ...THREAD_BASICS, title: `T${n}`, archivedAt: 'x', updatedMs: 1 } as never);
    for (let seq = 0; seq < 3; seq++) await b.ctx.db.insert('messages', { threadId, runnerId, seq, role: 'assistant', text: 'hi', at: 'x' } as never);
    return { id, runnerId, threadId };
  };
  return { ...b, serviceId, box, destroys: [] as string[] };
}

const RUNS = /purgeExpiredBoxes|purgeBox|forgetBox|dropThreadRows|failExpired/;
const boxes = load('boxes');
const fnFor = (name: string) => (/dropThreadRows/.test(name) ? sync.dropThreadRows : /failExpired/.test(name) ? boxes.failExpired : boxService[name.split('.').pop()!]);

async function purgeAll(w: Awaited<ReturnType<typeof world>>) {
  w.scheduled.length = 0;
  w.destroys = [];
  await call(w.ctx, boxService.purgeExpiredBoxes, {});
  for (let runs = 0; runs < 200; runs++) {
    for (const x of w.scheduled as { fn: string; args: Record<string, unknown> }[]) if (/destroyBox/.test(x.fn)) w.destroys.push(x.args.boxId as string);
    for (let j = w.scheduled.length - 1; j >= 0; j--) if (/destroyBox/.test((w.scheduled[j] as any).fn)) w.scheduled.splice(j, 1);
    const i = w.scheduled.findIndex((x: any) => RUNS.test(x.fn));
    if (i < 0) return runs;
    const [next] = w.scheduled.splice(i, 1) as { fn: string; args: Record<string, unknown> }[];
    await call(w.ctx, fnFor(next!.fn), next!.args);
  }
  throw new Error('the purge never finished');
}

test('an expired box past its days again goes, with its thread and runner, and nothing else does', async () => {
  const w = await world();
  const now = Date.now();
  const old = await w.box(1, { kind: 'expired', at: now - (DAYS + 1) * DAY });
  const recent = await w.box(2, { kind: 'expired', at: now - (DAYS - 1) * DAY });
  const gone = await w.box(3, { kind: 'gone', at: now - 100 * DAY });
  const kept = await w.box(4, { kind: 'expired', at: now - 100 * DAY }, { providerBoxId: 'm-still-there' });
  const running = await w.box(6, { kind: 'expired', at: now - 100 * DAY }, { seenRunningAt: now - 60_000 });
  const rekeyed = await w.box(7, { kind: 'expired', at: now - 100 * DAY });
  await w.ctx.db.insert('runnerKeys', { runnerId: rekeyed.runnerId, keyHash: 'h', name: 'a Mac', createdAt: 1 });
  const leased = await w.box(5, { kind: 'expired', at: now - 100 * DAY }, { op: { id: 'op', name: 'destroyBox', until: now + 60_000 } });
  await w.ctx.db.insert('boxCondemned', { boxId: old.id, providerBoxId: 'm-old', attempt: 1, at: 1 });
  await purgeAll(w);
  const runners = w.rows('runners').map((r) => r.runnerId).sort();
  const stay = [recent, gone, kept, leased, running, rekeyed];
  assert.deepEqual(runners, ['mac000000001', ...stay.map((b) => b.runnerId)].sort(), "only the old expired box's runner went");
  assert.deepEqual(w.rows('boxes').map((r) => r._id).sort(), stay.map((b) => b.id).sort());
  assert.equal(w.rows('boxCondemned').length, 0);
  // The one the provider may still have is asked to be deleted again; its DESTROYED clears the way.
  assert.ok([...w.destroys, ...(w.scheduled as any[]).filter((x) => /destroyBox/.test(x.fn)).map((x) => x.args.boxId)].includes(kept.id));
  for (const table of ['threads', 'threadIndex', 'messages', 'runnerStats'] as const) {
    assert.ok(!w.rows(table).some((r) => r.runnerId === old.runnerId), `its ${table} went`);
    assert.ok(w.rows(table).some((r) => r.runnerId === recent.runnerId), `the recent one's ${table} stayed`);
  }
  assert.ok(w.history.some((h) => h.machine === 'box' && h.event === 'PURGE'), 'the step is in its history');
});

test("a box that booted goes too, with its token grant, which is never in a final state", async () => {
  const w = await world();
  const now = Date.now();
  const booted = await w.box(1, { kind: 'expired', at: now - (DAYS + 1) * DAY });
  const refused = await w.box(2, { kind: 'expired', at: now - (DAYS + 1) * DAY });
  // As the boot exchange leaves it, and as a box's own refusal does.
  await w.ctx.db.insert('boxTokenGrants', { boxId: booted.id, login: 'claude-main', keyHash: 'k1', sealedToken: 'sealed', grantState: { kind: 'issued', setAt: 1 } } as never);
  await w.ctx.db.insert('boxTokenGrants', { boxId: refused.id, login: 'claude-main', keyHash: 'k2', sealedToken: 'sealed', grantState: { kind: 'refused', setAt: 1, afterSetAt: 1, reportedAt: 1 } } as never);
  await purgeAll(w);
  assert.deepEqual(w.rows('boxes').map((r) => r._id), [], 'both boxes went');
  assert.equal(w.rows('boxTokenGrants').length, 0, 'their grants, with the sealed login token, went too');
  assert.ok(!w.rows('runners').some((r) => r.runnerId === booted.runnerId || r.runnerId === refused.runnerId));
});

test('many expired boxes go a box a run, each run under its batch', async () => {
  const w = await world();
  for (let n = 0; n < 7; n++) await w.box(n, { kind: 'expired', at: Date.now() - 30 * DAY });
  const runs = await purgeAll(w);
  assert.equal(w.rows('boxes').length, 0);
  assert.deepEqual(w.rows('runners').map((r) => r.runnerId), ['mac000000001']);
  assert.ok(runs >= 7, `${runs} runs`);
});

test("a thread's messages go a share of a run at a time, however big", async () => {
  const w = await world();
  const b = await w.box(1, { kind: 'expired', at: Date.now() - 30 * DAY });
  for (let seq = 3; seq < 40; seq++) await w.ctx.db.insert('messages', { threadId: b.threadId, runnerId: b.runnerId, seq, role: 'user', text: 'x'.repeat(1024 * 1024), at: 'x' } as never);
  w.scheduled.length = 0;
  await call(w.ctx, boxService.purgeExpiredBoxes, {});
  for (let runs = 0; runs < 200; runs++) {
    const i = w.scheduled.findIndex((x: any) => RUNS.test(x.fn));
    if (i < 0) break;
    const [next] = w.scheduled.splice(i, 1) as { fn: string; args: Record<string, unknown> }[];
    w.resetReads();
    await call(w.ctx, fnFor(next!.fn), next!.args);
    assert.ok(w.bytesRead() < 16 * 1024 * 1024, `a run read ${w.bytesRead()}`);
  }
  assert.equal(w.rows('boxes').length, 0);
  assert.equal(w.rows('messages').length, 0);
});

// Codex's review: the runner's rows include runner requests, another machine's,
// which a catalog-built mutation may not delete; and a box that can't be purged
// must hold up no other.
test("a box's runner requests go too, and each box is purged in runs of its own", async () => {
  const w = await world();
  const a = await w.box(1, { kind: 'expired', at: Date.now() - 30 * DAY });
  const b = await w.box(2, { kind: 'expired', at: Date.now() - 30 * DAY });
  await w.ctx.db.insert('runnerStorage', { runnerId: a.runnerId, bytes: 0 } as never);
  // A message sent to it while its rows go: failed, saying it can't come back.
  const late = await w.ctx.db.insert('commands', { runnerId: a.runnerId, kind: 'send', args: { threadId: a.threadId, text: 'x' }, state: 'pending', createdAt: Date.now(), commandState: { kind: 'pending' }, commandStateTimers: [] } as never);
  await w.ctx.db.insert('runnerRequests', { runnerId: a.runnerId, kind: 'start', state: 'pending', requestState: { kind: 'pending' }, createdAt: 1 } as never);
  await purgeAll(w);
  assert.equal(w.rows('runnerRequests').length, 0);
  assert.ok(!w.rows('runnerStorage').some((r) => r.runnerId === a.runnerId), 'its storage count went');
  assert.deepEqual(w.rows('boxes'), []);
  assert.equal((await w.ctx.db.get(late))?.state, 'failed');
  assert.ok(b);
});

test('nothing expired, nothing scheduled', async () => {
  const w = await world();
  await w.box(1, { kind: 'expired', at: Date.now() - DAY });
  await purgeAll(w);
  assert.equal(w.scheduled.length, 0);
  assert.equal(w.rows('boxes').length, 1);
});

// Deleting an archived thread on a virtual runner from the app (boxes.ts
// deleteThread): before, Delete was greyed out for it ("Delete it on the Mac
// it runs on", and there's no such Mac), so it stayed in Archived for its
// virtual runner's deleteAfterDays twice over.
// world()'s sidebar rows carry a thread row's fields; one that's patched must fit the schema.
async function fitIndex(w: Awaited<ReturnType<typeof world>>) {
  for (const r of w.rows('threadIndex')) await w.ctx.db.patch(r._id, { lastActivityMs: undefined, needsYou: false, unread: false } as never);
}

const DELETE_RUNS = /deleteNow|purgeDeleted|purgeBox|forgetBox|dropThreadRows|failExpired/;

async function deleteAll(w: Awaited<ReturnType<typeof world>>) {
  w.destroys = [];
  for (let runs = 0; runs < 200; runs++) {
    for (const x of w.scheduled as { fn: string; args: Record<string, unknown> }[]) if (/destroyBox/.test(x.fn)) w.destroys.push(x.args.boxId as string);
    const queued = w.scheduled as { fn: string }[];
    for (let j = queued.length - 1; j >= 0; j--) if (/destroyBox/.test(queued[j]!.fn)) queued.splice(j, 1);
    const i = queued.findIndex((x) => DELETE_RUNS.test(x.fn));
    if (i < 0) return runs;
    const [next] = w.scheduled.splice(i, 1) as { fn: string; args: Record<string, unknown> }[];
    await call(w.ctx, fnFor(next!.fn), next!.args);
  }
  throw new Error('the delete never finished');
}

test('deleting an archived thread on a virtual runner takes its rows and runner at once, and no other', async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const now = Date.now();
  const mine = await w.box(1, { kind: 'gone', at: now - 60_000 });
  const other = await w.box(2, { kind: 'gone', at: now - 60_000 });
  await fitIndex(w);
  w.scheduled.length = 0;
  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: mine.threadId });
  // Its sidebar row is a tombstone at once, so the app drops it before the rest goes.
  assert.equal(w.rows('threadIndex').find((r) => r.threadId === mine.threadId)?.deleted, true);
  await deleteAll(w);
  assert.deepEqual(w.rows('boxes').map((r) => r._id), [other.id]);
  assert.deepEqual(w.rows('runners').map((r) => r.runnerId).sort(), ['mac000000001', other.runnerId].sort());
  for (const table of ['threads', 'threadIndex', 'messages'] as const) {
    assert.ok(!w.rows(table).some((r) => r.runnerId === mine.runnerId), `its ${table} went`);
    assert.ok(w.rows(table).some((r) => r.runnerId === other.runnerId), `the other thread's ${table} stayed`);
  }
});

test('a deleted thread whose box was kept has that box deleted first', async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const kept = await w.box(1, { kind: 'shelved', at: Date.now() - 60_000 }, { providerBoxId: 'm-kept' });
  await fitIndex(w);
  w.scheduled.length = 0;
  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: kept.threadId });
  await deleteAll(w);
  assert.ok(w.destroys.includes(kept.id), 'the provider is asked to delete its box');
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'expired');
  // The provider says it's gone (DESTROYED clears providerBoxId): the next look purges it.
  await w.ctx.db.patch(kept.id, { providerBoxId: undefined });
  await call(w.ctx, boxService.purgeDeleted, { boxId: kept.id, tries: 1 });
  await deleteAll(w);
  assert.equal(w.rows('boxes').length, 0);
});

test("a thread that isn't archived, or another key's ask, deletes nothing", async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const asleep = await w.box(1, { kind: 'asleep', since: Date.now() });
  const gone = await w.box(2, { kind: 'gone', at: Date.now() });
  const t = w.rows('threads').find((r) => r.threadId === asleep.threadId)!;
  await w.ctx.db.patch(t._id, { view: 'inbox' });
  w.scheduled.length = 0;
  await assert.rejects(call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: asleep.threadId }), (e: { data?: { message?: string } }) => /Archive it first/.test(e?.data?.message ?? ''));
  await assert.rejects(call(w.ctx, boxes.deleteThread, { key: 'not-the-owner', threadId: gone.threadId }));
  assert.equal(w.scheduled.length, 0);
  assert.equal(w.rows('boxes').length, 2);
});

test("a thread whose unarchive failed is archived, then deleted, and what waited for its box fails", async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const failed = await w.box(1, { kind: 'failed', at: Date.now(), error: 'No box image has been promoted' });
  await fitIndex(w);
  w.scheduled.length = 0;
  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: failed.threadId });
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'destroying');
  assert.equal(w.rows('threadIndex').find((r) => r.threadId === failed.threadId)?.deleted, true);
  // It waits while the box is put away, then carries on once it's gone.
  await deleteAll(w);
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'destroying');
  await w.ctx.db.patch(failed.id, { boxState: { kind: 'gone', at: Date.now() } });
  await call(w.ctx, boxService.deleteNow, { boxId: failed.id, tries: 1 });
  await deleteAll(w);
  assert.equal(w.rows('boxes').length, 0);
  assert.ok(!w.rows('threads').some((r) => r.runnerId === failed.runnerId));
});

test("a failed box whose thread isn't archived is left alone", async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const failed = await w.box(1, { kind: 'failed', at: Date.now(), error: 'x' });
  const t = w.rows('threads').find((r) => r.threadId === failed.threadId)!;
  await w.ctx.db.patch(t._id, { view: 'inbox' });
  w.scheduled.length = 0;
  await assert.rejects(call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: failed.threadId }), (e: { data?: { message?: string } }) => /Archive it first/.test(e?.data?.message ?? ''));
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'failed');
});

for (const [state, after] of [
  [{ kind: 'awake', since: Date.now(), leaseUntil: Date.now() + 60_000 }, 'archiving'],
  [{ kind: 'asleep', since: Date.now() }, 'destroying'],
] as const) {
  test(`deleting an archived thread while its box is still ${state.kind} puts the box away and purges it`, async () => {
    process.env.RUNNER_KEY = 'owner-key';
    const w = await world();
    const b = await w.box(1, { ...state });
    await fitIndex(w);
    w.scheduled.length = 0;
    await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: b.threadId });
    assert.equal(w.rows('boxes')[0]?.boxState.kind, after);
    assert.equal(w.rows('threadIndex').find((r) => r.threadId === b.threadId)?.deleted, true);
    await deleteAll(w);
    await w.ctx.db.patch(b.id, { boxState: { kind: 'gone', at: Date.now() } });
    await call(w.ctx, boxService.deleteNow, { boxId: b.id, tries: 1 });
    await deleteAll(w);
    assert.equal(w.rows('boxes').length, 0);
  });
}

test('deleting a shelved thread whose mirror row is still inbox moves it out of inbox and purges it', async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const shelved = await w.box(1, { kind: 'shelved', at: Date.now() - 60_000 }, { providerBoxId: 'm-shelved' });
  await fitIndex(w);
  const t = w.rows('threads').find((r) => r.threadId === shelved.threadId)!;
  await w.ctx.db.patch(t._id, { view: 'inbox' });
  w.scheduled.length = 0;
  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: shelved.threadId });
  assert.equal(w.rows('threads').find((r) => r.threadId === shelved.threadId)?.view, 'den');
  assert.equal(w.rows('threadIndex').find((r) => r.threadId === shelved.threadId)?.deleted, true);
  await deleteAll(w);
  assert.ok(w.destroys.includes(shelved.id), 'the kept box is deleted');
  await w.ctx.db.patch(shelved.id, { providerBoxId: undefined });
  await call(w.ctx, boxService.purgeDeleted, { boxId: shelved.id, tries: 1 });
  await deleteAll(w);
  assert.equal(w.rows('boxes').length, 0);
  assert.ok(!w.rows('threads').some((r) => r.threadId === shelved.threadId));
});

test('a stale scheduled wakeFor, wakeWaiting, or wakePastHours cannot resurrect a deleted thread', async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const gone = await w.box(1, { kind: 'gone', at: Date.now() - 60_000 }, { wantsWakeAt: Date.now() - 1000, waitsForHours: '2020-01-01' });
  await fitIndex(w);
  // Simulate a command queued just before delete that scheduled wakeFor(runnerId, commandId).
  const cmdId = await w.ctx.db.insert('commands', {
    runnerId: gone.runnerId,
    threadId: gone.threadId,
    kind: 'send',
    args: { threadId: gone.threadId, text: 'hello' },
    state: 'pending',
    createdAt: Date.now(),
    commandState: { kind: 'pending' },
    commandStateTimers: [],
  } as never);
  w.scheduled.length = 0;
  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: gone.threadId });
  assert.ok(w.rows('boxes')[0]?.deletedAt !== undefined, 'deletedAt persisted on box row');
  assert.equal((await w.ctx.db.get(cmdId))?.state, 'failed', 'pending command failed by deleteThread');

  // Stale wakeFor with commandId or without commandId must NOT transition to waking.
  assert.equal(await call(w.ctx, boxes.wakeFor, { runnerId: gone.runnerId, commandId: cmdId }), false);
  assert.equal(await call(w.ctx, boxes.wakeFor, { runnerId: gone.runnerId }), false);
  assert.equal(await call(w.ctx, boxes.wakeWaiting, { serviceId: w.serviceId }), 0);
  await assert.rejects(call(w.ctx, boxes.wakePastHours, { key: 'owner-key', threadId: gone.threadId }), /deleted/);
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'gone', 'box was never resurrected to waking');

  // Normal delete completion still purges everything.
  await deleteAll(w);
  assert.equal(w.rows('boxes').length, 0);
});

test('a deleted thread whose archive hits the 10-minute save timeout still expires and purges via deletedAt', async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const now = Date.now();
  const b = await w.box(1, { kind: 'awake', since: now - 60_000, leaseUntil: now + 60_000 }, { providerBoxId: 'm-stuck' });
  await fitIndex(w);
  w.scheduled.length = 0;
  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: b.threadId });
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'archiving');
  // Simulate deleteNow exhausting all retries while still archiving, then the box
  // hitting SAVE_TIMEOUT -> shelved (as happens after 10 min) and pruneSaves / shelve picking it up.
  w.scheduled.length = 0;
  await w.ctx.db.patch(b.id, { boxState: { kind: 'shelved', at: Date.now() }, boxStateTimers: [] });
  // pruneSaves expires a shelved box with deletedAt immediately, even within deleteAfterDays.
  const pruned = await call(w.ctx, boxService.pruneSaves, { kind: 'shelved' });
  assert.equal(pruned, 1, 'pruneSaves expired the deleted shelved box without waiting deleteAfterDays');
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'expired');
  // Once provider clears providerBoxId, purgeExpiredBoxes (or purgeDeleted) purges it immediately via deletedAt.
  await w.ctx.db.patch(b.id, { providerBoxId: undefined });
  await deleteAll(w);
  assert.equal(w.rows('boxes').length, 0);
});

test('a late box sync (setThreadIndex / upsertThreads) while archiving after deleteThread cannot undo the deletion tombstone', async () => {
  process.env.RUNNER_KEY = 'owner-key';
  const w = await world();
  const now = Date.now();
  const boxKey = `tbb_${'a'.repeat(64)}`;
  const boxKeyHash = crypto.createHash('sha256').update(boxKey).digest('hex');
  const b = await w.box(1, { kind: 'awake', since: now - 60_000, leaseUntil: now + 60_000 }, { boxKeyHash, keyAttempt: 1 });
  await fitIndex(w);
  w.scheduled.length = 0;

  await call(w.ctx, boxes.deleteThread, { key: 'owner-key', threadId: b.threadId });
  assert.equal(w.rows('boxes')[0]?.boxState.kind, 'archiving');
  assert.ok(w.rows('boxes')[0]?.deletedAt !== undefined);
  assert.equal(w.rows('threadIndex').find((r) => r.threadId === b.threadId)?.deleted, true);

  // While archiving, the box's key is still valid and does a final save-time sync.
  const indexRow = {
    threadId: b.threadId,
    title: 'Resurrected?',
    cwd: '/work/x',
    accountId: 'claude-main',
    provider: 'claude',
    status: 'idle',
    needsYou: true,
    unread: true,
    preview: 'final sync',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastActivityAt: '2026-12-01T00:01:00.000Z',
  };
  await call(w.ctx, sync.setThreadIndex, { key: boxKey, runnerId: b.runnerId, rows: [indexRow], removed: [] });
  const afterIndex = w.rows('threadIndex').find((r) => r.threadId === b.threadId);
  assert.equal(afterIndex?.deleted, true, 'tombstone stays deleted after late setThreadIndex');
  const since = await call(w.ctx, sync.threadIndexSince, { key: 'owner-key', runners: [{ runnerId: b.runnerId }] });
  assert.equal(since.find((r: { threadId: string }) => r.threadId === b.threadId)?.deleted, true);

  // Even if no threadIndex row existed yet, a deleted box must not insert a live one.
  await w.ctx.db.delete(afterIndex!._id);
  await call(w.ctx, sync.setThreadIndex, { key: boxKey, runnerId: b.runnerId, rows: [indexRow], removed: [] });
  assert.equal(w.rows('threadIndex').find((r) => r.threadId === b.threadId), undefined, 'no live index row inserted for deleted box');

  // Late upsertThreads must also skip rather than moving the mirrored thread back to inbox.
  const upsertRes = await call(w.ctx, sync.upsertThreads, {
    key: boxKey,
    threads: [{
      ...THREAD_BASICS,
      threadId: b.threadId,
      runnerId: b.runnerId,
      title: 'Resurrected?',
      cwd: '/work/x',
      accountId: 'claude-main',
      provider: 'claude',
      status: 'idle',
      needsYou: true,
      unread: true,
      preview: 'final sync',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastActivityAt: '2026-12-01T00:01:00.000Z',
      lastActivityMs: now,
      view: 'inbox',
    }],
  });
  assert.deepEqual(upsertRes.skipped, [b.threadId], 'upsertThreads skips the deleted box thread cleanly');
  const mirrored = w.rows('threads').find((r) => r.threadId === b.threadId);
  assert.equal(mirrored?.view, 'den', 'mirrored thread stays in den');
  assert.equal(mirrored?.needsYou, false, 'mirrored thread does not flip needsYou back on');
});
