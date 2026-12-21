// Shared memory in the backend's own functions (convex/memorySync.ts, sync.ts),
// against the in-memory database with the real schema and validators: only
// the main Mac's key writes the files every runner's agents read; a runner
// key's saves are offers that only the main Mac's key can read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend, outcome } from '../helpers/convex-memory.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const MINI = 'cb921b2447ea';
const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');

// mac-mini has a key of its own and has checked in; the main Mac has switched
// its memory on unless a test says `access: 'unset'`.
async function setup(access: 'on' | 'unset' = 'on') {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  await beat(b, MINI_KEY, MINI, 'mac-mini');
  if (access === 'on') await call(b.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'on' });
  return b;
}

const beat = (b: ReturnType<typeof memoryBackend>, key: string, runnerId: string, name: string) =>
  call(b.ctx, sync.heartbeat, { key, runner: { runnerId, name, version: 'v', startedAt: '2026-12-16T00:00:00.000Z', draining: false, threadCount: 0 } });

const FILES = [
  { path: 'global/CLAUDE.md', hash: 'a'.repeat(64), text: 'global' },
  { path: 'vault/global/MEMORY.md', hash: 'b'.repeat(64), text: 'vault index' },
];

const H = (c: string) => c.repeat(64);
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    return String((e as { data?: { message?: string } }).data?.message ?? (e as Error).message);
  }
};

test('the main Mac puts files up and every runner reads them by seq, deletes included', async () => {
  const s = await setup();
  const n = await call(s.ctx, sync.putMemory, {
    key: OWNER,
    files: [
      { path: 'global/CLAUDE.md', hash: H('a'), text: 'global' },
      { path: 'memory/~-dev-me-misc/MEMORY.md', hash: H('b'), text: 'index' },
    ],
  });
  assert.equal(n, 2);
  // The same again changes nothing.
  assert.equal(await call(s.ctx, sync.putMemory, { key: OWNER, files: [{ path: 'global/CLAUDE.md', hash: H('a'), text: 'global' }] }), 0);
  const all = await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 });
  assert.deepEqual(all.rows.map((r: { path: string; seq: number }) => [r.path, r.seq]), [['global/CLAUDE.md', 1], ['memory/~-dev-me-misc/MEMORY.md', 2]]);
  assert.equal(all.more, false);
  await call(s.ctx, sync.putMemory, { key: OWNER, files: [{ path: 'memory/~-dev-me-misc/MEMORY.md', hash: H('c'), gone: true }] });
  const after = await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 2 });
  assert.deepEqual(after.rows.map((r: { path: string; gone?: boolean; seq: number }) => [r.path, r.gone, r.seq]), [['memory/~-dev-me-misc/MEMORY.md', true, 3]]);
});

test("a runner key can't write the shared files, and bad paths are refused", async () => {
  const s = await setup();
  assert.match(await refusal(call(s.ctx, sync.putMemory, { key: MINI_KEY, files: [{ path: 'global/CLAUDE.md', hash: H('a'), text: 'take over' }] })), /only the main Mac's key/);
  for (const path of ['memory/~-dev/../x.md', 'memory/dev/x.md', '/etc/passwd', 'global/AGENTS.md']) {
    assert.match(await refusal(call(s.ctx, sync.putMemory, { key: OWNER, files: [{ path, hash: H('a'), text: 'x' }] })), /not a memory path/, path);
  }
  assert.match(await refusal(call(s.ctx, sync.putMemory, { key: OWNER, files: [{ path: 'global/CLAUDE.md', hash: H('a'), text: 'x'.repeat(128 * 1024 + 1) }] })), /over/);
  assert.equal(s.rows('memoryFiles').length, 0);
});

test("a runner key's offers reach only the main Mac, each version its own row, counted", async () => {
  const s = await setup();
  const offer = (hash: string, text: string) => call(s.ctx, sync.offerMemory, { key: MINI_KEY, runnerId: MINI, files: [{ path: 'memory/~-dev-me-misc/new.md', hash, text }] });
  await offer(H('d'), 'learned');
  assert.match(await refusal(call(s.ctx, sync.offerMemory, { key: MINI_KEY, runnerId: 'someone-else', files: [] })), /act as runner/);
  assert.match(await refusal(call(s.ctx, sync.memoryOffers, { key: MINI_KEY })), /only the main Mac's key/);
  assert.match(await refusal(call(s.ctx, sync.takeMemoryOffers, { key: MINI_KEY, taken: [] })), /only the main Mac's key/);
  assert.match(await refusal(call(s.ctx, sync.offerMemory, { key: OWNER, runnerId: MINI, files: [] })), /act as runner|putMemory/);
  // Another login's different edit of the same file, and the first again.
  await offer(H('e'), 'learned differently');
  await offer(H('d'), 'learned');
  const offers = await call(s.ctx, sync.memoryOffers, { key: OWNER });
  assert.deepEqual(offers.map((o: { runnerId: string; text: string }) => [o.runnerId, o.text]), [[MINI, 'learned'], [MINI, 'learned differently']]);
  assert.equal((s.rows('memoryOfferCounts')[0] as unknown as { count: number }).count, 2);
  // A wrong hash takes nothing.
  await call(s.ctx, sync.takeMemoryOffers, { key: OWNER, taken: [{ id: offers[0].id, hash: H('f') }] });
  assert.equal(s.rows('memoryOffers').length, 2);
  await call(s.ctx, sync.takeMemoryOffers, { key: OWNER, taken: offers.map((o: { id: string; hash: string }) => ({ id: o.id, hash: o.hash })) });
  assert.equal(s.rows('memoryOffers').length, 0);
  assert.equal((s.rows('memoryOfferCounts')[0] as unknown as { count: number }).count, 0);
  // None of it is memory.
  assert.equal(s.rows('memoryFiles').length, 0);
});

test('offers stop at the cap until the main Mac takes some, and a batch is bounded in bytes', async () => {
  const s = await setup();
  await s.ctx.db.insert('memoryOfferCounts', { runnerId: MINI, count: 200 });
  assert.match(await refusal(call(s.ctx, sync.offerMemory, { key: MINI_KEY, runnerId: MINI, files: [{ path: 'memory/~/a.md', hash: H('a'), text: 'x' }] })), /already waiting/);
  const big = 'x'.repeat(100 * 1024);
  const files = Array.from({ length: 30 }, (_, i) => ({ path: `memory/~/f${i}.md`, hash: H('b'), text: big }));
  assert.match(await refusal(call(s.ctx, sync.putMemory, { key: OWNER, files })), /bytes of text at once/);
});

// 16 Dec 2026: Mike's cloud server held his whole vault though he had left
// shared memory off there, as any live runner key read every row. Which
// runners get the files is the main Mac's word now, one runner at a time.
test("a runner the main Mac hasn't switched on gets no memory, and is told whether it was never chosen or switched off", async () => {
  const s = await setup('unset');
  await call(s.ctx, sync.putMemory, { key: OWNER, files: FILES });
  assert.deepEqual(await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 }), { rows: [], more: false, seq: 0, access: 'unset' });

  assert.equal(await call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'on' }), 'on');
  const on = await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 });
  assert.deepEqual([on.rows.map((r: { path: string }) => r.path), on.seq, on.access], [FILES.map((f) => f.path), 2, 'on']);

  assert.equal(await call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'off' }), 'off');
  assert.deepEqual(await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 }), { rows: [], more: false, seq: 0, access: 'off' });
  // The main Mac's own key reads them whatever any runner's switch says.
  assert.equal((await call(s.ctx, sync.memorySince, { key: OWNER, after: 0 })).rows.length, 2);
});

test("only the main Mac's key sets a runner's memory switch or reads the switches", async () => {
  const s = await setup('unset');
  const OTHER_KEY = 'tbr_cloud';
  const OTHER = 'c10udc10udc1';
  await s.ctx.db.insert('runnerKeys', { runnerId: OTHER, keyHash: await sha256(OTHER_KEY), name: 'cloud', createdAt: 2 });
  await beat(s, OTHER_KEY, OTHER, 'cloud');
  // Not its own, not another runner's.
  for (const runnerId of [MINI, OTHER]) {
    assert.match(await refusal(call(s.ctx, sync.setRunnerMemoryAccess, { key: MINI_KEY, runnerId, access: 'on' })), /only the main Mac's key/);
  }
  assert.match(await refusal(call(s.ctx, sync.listRunnerMemoryAccess, { key: MINI_KEY })), /only the main Mac's key/);
  assert.equal((await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 })).access, 'unset');
  // A heartbeat can't carry it either: the validator knows no such field.
  assert.notEqual(await refusal(call(s.ctx, sync.heartbeat, { key: MINI_KEY, runner: { runnerId: MINI, name: 'mac-mini', version: 'v', startedAt: '2026-12-16T00:00:00.000Z', draining: false, threadCount: 0, memoryAccess: 'on' } })), 'accepted');

  await call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: OTHER, access: 'on' });
  assert.deepEqual(
    (await call(s.ctx, sync.listRunnerMemoryAccess, { key: OWNER })).map((r: { runnerId: string; name: string; access: string }) => [r.runnerId, r.name, r.access]).sort(),
    [[OTHER, 'cloud', 'on'], [MINI, 'mac-mini', 'unset']].sort(),
  );
  // One runner's switch says nothing for another.
  assert.equal((await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 })).access, 'unset');
  assert.equal((await call(s.ctx, sync.memorySince, { key: OTHER_KEY, after: 0 })).access, 'on');
});

test("the switch is for a runner with a key of its own that has checked in, and it outlasts that runner's heartbeats", async () => {
  const s = await setup();
  // The main Mac's own runner, on the main key: no switch, and not listed.
  await beat(s, OWNER, 'm5m5m5m5m5m5', 'M5');
  assert.match(await refusal(call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: 'm5m5m5m5m5m5', access: 'on' })), /no key of its own/);
  assert.match(await refusal(call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: 'nobody', access: 'on' })), /no key of its own/);
  assert.match(await refusal(call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: 'any', access: 'on' })), /runnerId must be/);
  assert.deepEqual((await call(s.ctx, sync.listRunnerMemoryAccess, { key: OWNER })).map((r: { runnerId: string }) => r.runnerId), [MINI]);
  // Keyed, but never seen: nothing to switch yet.
  await s.ctx.db.insert('runnerKeys', { runnerId: 'newnewnewnew', keyHash: await sha256('tbr_new'), name: 'new', createdAt: 3 });
  assert.match(await refusal(call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: 'newnewnewnew', access: 'on' })), /hasn't connected yet/);
  // Its heartbeat replaces its row every minute; the switch stays.
  await beat(s, MINI_KEY, MINI, 'mac-mini');
  assert.equal((await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 })).access, 'on');
});

test("a runner that isn't switched on can't offer, and a new or revoked key starts from never chosen", async () => {
  const s = await setup('unset');
  const offer = (key = MINI_KEY) => refusal(call(s.ctx, sync.offerMemory, { key, runnerId: MINI, files: [{ path: 'memory/~/a.md', hash: H('a'), text: 'x' }] }));
  assert.match(await offer(), /until the main Mac switches its memory on/);
  await call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'off' });
  assert.match(await offer(), /until the main Mac switches its memory on/);
  assert.equal(s.rows('memoryOffers').length, 0);
  await call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'on' });
  assert.equal(await offer(), 'accepted');

  // A replaced key may be another Mac under the same id (as with shared logins).
  const made = await call(s.ctx, sync.addRunnerKey, { key: OWNER, runnerId: MINI, name: 'mac-mini', ownerRunnerId: 'm5m5m5m5m5m5', replace: true });
  assert.equal((await call(s.ctx, sync.memorySince, { key: made.key, after: 0 })).access, 'unset');
  assert.equal(await outcome(call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 })), 'auth', 'the key it replaced reads nothing');
  await call(s.ctx, sync.putMemory, { key: OWNER, files: FILES });
  await call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'on' });
  assert.equal((await call(s.ctx, sync.memorySince, { key: made.key, after: 0 })).rows.length, 2);
  await call(s.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: MINI });
  const switchOf = () => (s.rows('runners').find((r) => (r as unknown as { runnerId: string }).runnerId === MINI) as unknown as { memoryAccess?: string }).memoryAccess;
  assert.equal(switchOf(), undefined);
  // The revoked key itself is turned away, whatever the switch said.
  assert.equal(await outcome(call(s.ctx, sync.memorySince, { key: made.key, after: 0 })), 'auth');
  assert.equal(await outcome(call(s.ctx, sync.offerMemory, { key: made.key, runnerId: MINI, files: [] })), 'auth');
  assert.match(await refusal(call(s.ctx, sync.setRunnerMemoryAccess, { key: OWNER, runnerId: MINI, access: 'on' })), /no key of its own/, 'and with no live key there is nothing to switch');
});

test("a key revoked from the audit loses its memory switch like one revoked by hand", async () => {
  const s = await setup();
  await call(s.ctx, sync.putMemory, { key: OWNER, files: FILES });
  assert.equal((await call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 })).rows.length, 2);
  const listed = (await call(s.ctx, sync.audit, { key: OWNER, section: 'runnerKeys' })).rows as { kind: string; id: string; version: string; runnerId: string }[];
  const row = listed.find((r) => r.runnerId === MINI)!;
  assert.equal(await call(s.ctx, sync.auditRemove, { key: OWNER, rows: [{ kind: row.kind, id: row.id, version: row.version }] }), 1);
  assert.equal((s.rows('runners').find((r) => (r as unknown as { runnerId: string }).runnerId === MINI) as unknown as { memoryAccess?: string }).memoryAccess, undefined);
  assert.equal(await outcome(call(s.ctx, sync.memorySince, { key: MINI_KEY, after: 0 })), 'auth');
  // A key made for that id afterwards starts from never chosen.
  const made = await call(s.ctx, sync.addRunnerKey, { key: OWNER, runnerId: MINI, name: 'mac-mini', ownerRunnerId: 'm5m5m5m5m5m5' });
  assert.deepEqual(await call(s.ctx, sync.memorySince, { key: made.key, after: 0 }), { rows: [], more: false, seq: 0, access: 'unset' });
});
