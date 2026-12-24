// Who may share which logins' usage readings (convex/sync.ts sharedUsage,
// docs/protocol/keys.md "Runner keys"), against the in-memory backend. From
// Gautam's 6 Nov 2026 scan of convex/ (F1, F3): a runner key wrote accounts
// rows naming the main Mac's logins, with a reading from 2099 that said
// blocked, and sharedUsage handed them to the main Mac, whose pools then
// never picked those logins; and the same rows were all sharedUsage asked to
// decide which of the main Mac's readings (and its runner id) that key could
// read. What a runner key shares is now the owner key's word alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, load, memoryBackend } from '../helpers/convex-memory.ts';

const OWNER = 'owner-key';
const MINI_KEY = 'tbr_mac-mini';
const PHONE_KEY = 'tbr_phone';
const LAPTOP = 'laptop000001';
const MINI = 'cb921b2447ea';
const PHONE = 'a2a95e35639c';
const MINE = 'alex@example.com';
const OTHER = 'work@example.com';

const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const sync = load('sync');
const access = load('runnerAccess');

async function setup() {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  await b.ctx.db.insert('runnerKeys', { runnerId: PHONE, keyHash: await sha256(PHONE_KEY), name: 'Phone', createdAt: 2 });
  return b;
}

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const usage = (o: { readAt: string; week: number; resetsAt?: string; blocked?: boolean }) => ({
  windows: [{ kind: 'weekly', title: 'Weekly', remainingPercent: o.week, ...(o.resetsAt ? { resetsAt: o.resetsAt } : {}) }],
  readAt: o.readAt,
  source: 'live',
  ...(o.blocked ? { blocked: true } : {}),
});
const account = (id: string, email: string, u: ReturnType<typeof usage>) => ({ id, provider: 'claude', title: id, email, usage: u });
// The exploit's reading: newest of all, out of room until 2099.
const FAKE = usage({ readAt: '2099-01-01T00:00:00Z', week: 0, resetsAt: '2099-01-01T00:00:00Z', blocked: true });
const shared = async (s: Awaited<ReturnType<typeof setup>>, key: string, runnerId: string) => (await call(s.ctx, sync.sharedUsage, { key, runnerId })) as Record<string, any>[];

test('F1: a runner key\'s reading of a login the owner hasn\'t listed for it never reaches the main Mac', async () => {
  const s = await setup();
  const real = usage({ readAt: iso(Date.now() - 60_000), week: 60, resetsAt: iso(Date.now() + 3 * DAY) });
  await call(s.ctx, sync.setAccounts, { key: OWNER, runnerId: LAPTOP, accounts: [account('claude-main', MINE, real)] });
  // Mac mini's key names the main Mac's login (pools hands any key the emails).
  await call(s.ctx, sync.setAccounts, { key: MINI_KEY, runnerId: MINI, accounts: [account('claude-main', MINE, FAKE)] });
  await call(s.ctx, sync.upsertAccounts, { key: PHONE_KEY, runnerId: PHONE, accounts: [account('claude-1', MINE, FAKE)], removed: [] });
  assert.deepEqual(await shared(s, OWNER, LAPTOP), []);
  // A runner from before API 45 sends no runner id: still none of theirs.
  assert.deepEqual((await call(s.ctx, sync.sharedUsage, { key: OWNER }) as any[]).map((r) => r.runnerId), [LAPTOP]);
});

test("F1: even listed, a runner key's reading never reaches the main Mac, nor goes on through it", async () => {
  const s = await setup();
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: [{ provider: 'claude', email: MINE }] });
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: PHONE, logins: [{ provider: 'claude', email: MINE }] });
  // One window the main Mac hasn't read, at 0% with no reset: as good as blocked.
  const fiveHour = { windows: [{ kind: 'five_hour', title: '5h', remainingPercent: 0 }], readAt: iso(Date.now() - 1000), source: 'live' };
  await call(s.ctx, sync.setAccounts, { key: MINI_KEY, runnerId: MINI, accounts: [account('claude-main', MINE, FAKE), account('c2', MINE, fiveHour as any)] });
  assert.deepEqual(await shared(s, OWNER, LAPTOP), []);
  assert.deepEqual(await call(s.ctx, sync.sharedUsage, { key: OWNER }), [], 'nor to an owner runner from before API 45');
  assert.deepEqual(await shared(s, PHONE_KEY, PHONE), []);
});

test('F1: a runner key\'s readings are stored read no later than now, with resets inside their windows, by setAccounts and upsertAccounts', async () => {
  const s = await setup();
  const now = Date.now();
  const odd = { ...FAKE, windows: [...FAKE.windows, { kind: 'five_hour', title: '5h', remainingPercent: 250, resetsAt: '2099-01-01T00:00:00Z' }, { kind: 'monthly', title: 'M', remainingPercent: 5, resetsAt: 'not a date' }] };
  await call(s.ctx, sync.setAccounts, { key: MINI_KEY, runnerId: MINI, accounts: [account('a', MINE, odd), account('b', OTHER, usage({ readAt: 'whenever', week: 5 }))] });
  await call(s.ctx, sync.upsertAccounts, { key: PHONE_KEY, runnerId: PHONE, accounts: [account('c', MINE, FAKE)], removed: [] });
  const by = (id: string) => s.rows('accounts').find((r) => r.id === id)!;
  for (const id of ['a', 'c']) {
    const u = by(id).usage;
    assert.ok(Date.parse(u.readAt) <= Date.now(), `${id}: readAt clamped`);
    assert.ok(Date.parse(u.windows[0].resetsAt) <= now + 7 * DAY + 3_600_000 + 1000, `${id}: weekly reset clamped`);
  }
  const a = by('a').usage;
  assert.equal(a.windows[1].remainingPercent, 100);
  assert.ok(Date.parse(a.windows[1].resetsAt) <= now + 6 * 3_600_000 + 1000, '5-hour reset within 5 hours (and an hour)');
  assert.equal(a.windows[2].resetsAt, undefined, "a reset that isn't a time goes");
  assert.equal(by('b').usage, undefined, "a reading with no time isn't kept");
  // The owner key's own writes are as it sent them.
  await call(s.ctx, sync.setAccounts, { key: OWNER, runnerId: LAPTOP, accounts: [account('m', MINE, FAKE)] });
  assert.equal(by('m').usage.readAt, FAKE.readAt);
});

test("F3: a runner key's own accounts rows don't let it read the main Mac's readings, nor learn its runner id", async () => {
  const s = await setup();
  const real = usage({ readAt: iso(Date.now() - 60_000), week: 42, resetsAt: iso(Date.now() + DAY) });
  await call(s.ctx, sync.setAccounts, { key: OWNER, runnerId: LAPTOP, accounts: [account('claude-main', MINE, real), account('claude-2', OTHER, real)] });
  // Guesses of the main Mac's logins, written as its own.
  await call(s.ctx, sync.setAccounts, { key: MINI_KEY, runnerId: MINI, accounts: [account('g1', MINE, real), account('g2', OTHER, real), account('g3', 'x@y.z', real)] });
  assert.deepEqual(await shared(s, MINI_KEY, MINI), [], 'nothing until the owner lists a login for it');
  assert.deepEqual(await call(s.ctx, sync.sharedUsage, { key: MINI_KEY }), []);
  // The owner says Mac mini has one of them: only that one, the owner's reading, no runner id.
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: [{ provider: 'claude', email: MINE }] });
  const rows = await shared(s, MINI_KEY, MINI);
  assert.deepEqual(rows, [{ provider: 'claude', email: MINE, usage: real, byOwnerKey: true }]);
  assert.equal(JSON.stringify(rows).includes(LAPTOP), false, 'never the main Mac\'s runner id');
});

test("F1/F3: a runner key never gets another runner key's reading, even of a login both are listed for", async () => {
  const s = await setup();
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: [{ provider: 'claude', email: MINE }] });
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: PHONE, logins: [{ provider: 'claude', email: MINE }] });
  await call(s.ctx, sync.setAccounts, { key: PHONE_KEY, runnerId: PHONE, accounts: [account('claude-1', MINE, FAKE)] });
  assert.deepEqual(await shared(s, MINI_KEY, MINI), []);
});

test("a runner whose key was revoked: its rows still aren't the owner's, and its list went with the key", async () => {
  const s = await setup();
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: [{ provider: 'claude', email: MINE }] });
  await call(s.ctx, sync.setAccounts, { key: MINI_KEY, runnerId: MINI, accounts: [account('claude-main', MINE, FAKE)] });
  assert.equal(await call(s.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: MINI }), 1);
  assert.equal(s.rows('runnerLogins').length, 0);
  // Phone is listed for the login, and Mac mini's old rows are still there.
  await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: PHONE, logins: [{ provider: 'claude', email: MINE }] });
  assert.deepEqual(await shared(s, PHONE_KEY, PHONE), [], "a revoked key's rows aren't the owner's word");
  assert.deepEqual(await shared(s, OWNER, LAPTOP), []);
});

test('only the owner key lists logins, only for a runner with a live key, and a new key for the id starts with none', async () => {
  const s = await setup();
  await assert.rejects(call(s.ctx, sync.setRunnerLogins, { key: MINI_KEY, runnerId: MINI, logins: [{ provider: 'claude', email: MINE }] }), /forbidden|only the main Mac/);
  await assert.rejects(call(s.ctx, sync.runnerLogins, { key: MINI_KEY }), /forbidden|only the main Mac/);
  await assert.rejects(call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: LAPTOP, logins: [] }), /no live key/);
  await assert.rejects(call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: [{ provider: 'claude', email: 'not an email' }] }), /Not a login/);
  await assert.rejects(call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: Array.from({ length: 21 }, (_, i) => ({ provider: 'claude', email: `m${i}@x.com` })) }), /at most 20/);
  assert.equal(await call(s.ctx, sync.setRunnerLogins, { key: OWNER, runnerId: MINI, logins: [{ provider: 'Claude', email: ' Alex@Example.com ' }, { provider: 'claude', email: MINE }, { provider: 'codex', email: MINE }] }), 2);
  await call(s.ctx, sync.setAccounts, { key: MINI_KEY, runnerId: MINI, accounts: [account('claude-main', MINE, FAKE), account('x', OTHER, FAKE)] });
  const list = (await call(s.ctx, sync.runnerLogins, { key: OWNER })) as any[];
  const mini = list.find((r) => r.runnerId === MINI);
  assert.deepEqual(mini, { runnerId: MINI, name: 'mac-mini', live: true, shared: [{ provider: 'claude', email: MINE }, { provider: 'codex', email: MINE }], claimed: [{ provider: 'claude', email: MINE }, { provider: 'claude', email: OTHER }] });
  // tb runner add --replace: a new key under the id, perhaps another Mac.
  await call(s.ctx, sync.addRunnerKey, { key: OWNER, runnerId: MINI, name: 'mac-mini', ownerRunnerId: LAPTOP, replace: true });
  assert.equal(s.rows('runnerLogins').length, 0);
});

test("F1: a forged reading an older main Mac copied into its own row before the fix isn't passed on", async () => {
  const s = await setup();
  const OLD = 'oldowner0001';
  const real = usage({ readAt: iso(Date.now() - 60_000), week: 42, resetsAt: iso(Date.now() + DAY) });
  // An owner-key runner that took a runner key's 2099 reading in and wrote it as its own.
  await call(s.ctx, sync.setAccounts, { key: OWNER, runnerId: OLD, accounts: [account('claude-main', MINE, FAKE), account('ok', OTHER, real)] });
  await call(s.ctx, sync.setAccounts, { key: OWNER, runnerId: 'oldowner0002', accounts: [account('a', MINE, usage({ readAt: iso(Date.now() - 60_000), week: 0, resetsAt: '2099-01-01T00:00:00Z' }))] });
  assert.deepEqual((await shared(s, OWNER, LAPTOP)).map((r) => `${r.runnerId}:${r.email}`), [`${OLD}:${OTHER}`]);
});

test('pools: a runner key sees members named by email and its own runner id, never another runner\'s id', async () => {
  const s = await setup();
  const members = [{ provider: 'claude', email: MINE }, { provider: 'claude', runnerId: LAPTOP, accountId: 'claude-x' }, { provider: 'codex', runnerId: MINI, accountId: 'codex-main' }];
  await call(s.ctx, sync.savePools, { key: OWNER, runnerId: LAPTOP, pools: [{ id: 'claude', title: 'Claude', members }] });
  const mini = (await call(s.ctx, sync.pools, { key: MINI_KEY })) as any[];
  assert.deepEqual(mini[0].members, [members[0], members[2]]);
  assert.equal(JSON.stringify(mini).includes(LAPTOP), false);
  assert.deepEqual(((await call(s.ctx, sync.pools, { key: OWNER })) as any[])[0].members, members);
});

test('pools: keepThreads stays on when a runner from before 171 saves without it, and goes when turned off or the folders do', async () => {
  const s = await setup();
  const pool = { id: 'client', title: 'Client work', members: [{ provider: 'claude', email: MINE }], folders: ['~/clients'] };
  const save = (p: object) => call(s.ctx, sync.savePools, { key: OWNER, runnerId: LAPTOP, pools: [p] });
  const kept = async () => ((await call(s.ctx, sync.pools, { key: MINI_KEY })) as { keepThreads?: boolean }[])[0].keepThreads;
  await save({ ...pool, keepThreads: true });
  assert.equal(await kept(), true);
  await save({ ...pool, title: 'Clients' });
  assert.equal(await kept(), true);
  await save({ ...pool, keepThreads: false });
  assert.equal(await kept(), undefined);
  await save({ ...pool, keepThreads: true });
  await save({ ...pool, folders: undefined });
  assert.equal(await kept(), undefined);
});

test('pools: a member with an email and an id goes to every runner key, without another runner\'s id (API 75)', async () => {
  const s = await setup();
  const members = [{ provider: 'claude', email: MINE, runnerId: LAPTOP, accountId: 'claude-2' }, { provider: 'claude', email: MINE, runnerId: MINI, accountId: 'claude-1' }];
  await call(s.ctx, sync.savePools, { key: OWNER, runnerId: LAPTOP, pools: [{ id: 'work', title: 'Work', members }] });
  const mini = (await call(s.ctx, sync.pools, { key: MINI_KEY })) as any[];
  assert.deepEqual(mini[0].members, [{ provider: 'claude', email: MINE }, members[1]], "the Mac's by email alone, mac-mini's own as saved");
  assert.equal(JSON.stringify(mini).includes(LAPTOP), false);
  assert.deepEqual(((await call(s.ctx, sync.pools, { key: OWNER })) as any[])[0].members, members);
});

test('fitUsage: never later than now, resets inside their window, room 0 to 100', () => {
  const now = Date.parse('2026-11-06T00:00:00Z');
  const f = access.fitUsage as (u: any, now: number) => any;
  assert.equal(f({ windows: [], readAt: 'nope', source: 'live' }, now), undefined);
  const out = f({ windows: [{ kind: 'weekly', title: 'W', remainingPercent: -5, resetsAt: '2026-11-08T00:00:00Z' }, { kind: 'odd', title: 'O', remainingPercent: 50, resetsAt: '2030-01-01T00:00:00Z' }], readAt: '2026-11-05T00:00:00Z', source: 'live', blocked: true }, now);
  assert.equal(out.readAt, '2026-11-05T00:00:00Z', 'a past reading as it was');
  assert.equal(out.windows[0].resetsAt, '2026-11-08T00:00:00Z', 'a real reset in two days stays');
  assert.equal(out.windows[0].remainingPercent, 0);
  assert.equal(Date.parse(out.windows[1].resetsAt), now + 31 * 86_400_000 + 3_600_000);
  assert.equal(out.blocked, true, "kept on the runner's own row");
  // A kind named after something every object has still gets a horizon.
  for (const kind of ['constructor', '__proto__', 'toString']) {
    const k = f({ windows: [{ kind, title: 'K', remainingPercent: 0, resetsAt: '2099-01-01T00:00:00Z' }], readAt: '2026-11-05T00:00:00Z', source: 'live' }, now);
    assert.equal(Date.parse(k.windows[0].resetsAt), now + 31 * 86_400_000 + 3_600_000, kind);
  }
});

// sharedUsage reads usageReadings, each login's reading alone, not accounts
// rows with their model lists (about 44 MB a day on Mike's runners, 6 Dec 2026).
type Reading = { runnerId: string; accountId: string };
test('sharedUsage reads usageReadings once filled, and they follow every accounts write', async () => {
  const s = await setup();
  const real = usage({ readAt: iso(Date.now() - 60_000), week: 60 });
  const later = usage({ readAt: iso(Date.now() - 30_000), week: 40 });
  // Rows from before the table: shared from accounts until the first write fills it.
  await s.ctx.db.insert('accounts', { runnerId: MINI, ...account('claude-1', MINE, real), models: [{ id: 'opus', title: 'Opus', description: 'x'.repeat(2000) }] });
  const owner = async () => (await shared(s, OWNER, LAPTOP)).map((r) => [r.runnerId, r.email, r.usage.windows[0].remainingPercent]);
  // MINI's key rows never count; give the reading to the owner key's other runner instead.
  await s.ctx.db.insert('accounts', { runnerId: 'desk00000001', ...account('claude-2', OTHER, real) });
  assert.deepEqual(await owner(), [['desk00000001', OTHER, 60]], 'read from accounts before the fill');
  assert.equal((await s.ctx.db.query('usageReadings').collect()).length, 0);

  await call(s.ctx, sync.upsertAccounts, { key: OWNER, runnerId: LAPTOP, accounts: [account('claude-main', MINE, real)], removed: [] });
  const readings = (await s.ctx.db.query('usageReadings').collect()) as unknown as Reading[];
  assert.deepEqual(readings.map((r) => [r.runnerId, r.accountId]).sort(), [[MINI, 'claude-1'], ['desk00000001', 'claude-2'], [LAPTOP, 'claude-main']]);
  assert.equal(JSON.stringify(readings).includes('xxxx'), false, 'no model lists');

  // Reads no accounts row from here on.
  const query = s.ctx.db.query.bind(s.ctx.db);
  const asked: string[] = [];
  s.ctx.db.query = (t: string) => (asked.push(t), query(t));
  assert.deepEqual(await owner(), [['desk00000001', OTHER, 60]]);
  assert.equal(asked.includes('accounts'), false);
  s.ctx.db.query = query;

  await call(s.ctx, sync.upsertAccounts, { key: OWNER, runnerId: 'desk00000001', accounts: [account('claude-2', OTHER, later)], removed: [] });
  assert.deepEqual(await owner(), [['desk00000001', OTHER, 40]], 'a new reading replaces the old');
  await call(s.ctx, sync.upsertAccounts, { key: OWNER, runnerId: 'desk00000001', accounts: [], removed: ['claude-2'] });
  assert.deepEqual(await owner(), [], 'a removed login takes its reading');
  await call(s.ctx, sync.setAccounts, { key: OWNER, runnerId: 'desk00000001', accounts: [account('claude-3', OTHER, real), { id: 'codex-1', provider: 'codex', title: 'Codex' }] });
  assert.deepEqual(await owner(), [['desk00000001', OTHER, 60]], 'setAccounts replaces the runner\'s readings; one with no reading has none');
  assert.equal(((await s.ctx.db.query('usageReadings').collect()) as unknown as Reading[]).filter((r) => r.runnerId === 'desk00000001').length, 1);
});

test('refreshing one login costs the same with one or twenty logins on the runner', async () => {
  const s = await setup();
  const runner = { key: MINI_KEY, runnerId: MINI };
  const logins = Array.from({ length: 21 }, (_, i) => ({ id: 'login-' + i, title: 'Claude ' + i, provider: 'claude' }));
  const refresh = async (title: string) => {
    s.resetReads();
    await call(s.ctx, sync.upsertAccounts, { ...runner, accounts: [{ ...logins[0], title }], removed: [] });
    return s.reads();
  };
  await call(s.ctx, sync.setAccounts, { ...runner, accounts: logins.slice(0, 1) });
  const alone = await refresh('First');
  await call(s.ctx, sync.setAccounts, { ...runner, accounts: logins.slice(0, 18) });
  await call(s.ctx, sync.upsertAccounts, { ...runner, accounts: [...logins.slice(18), { ...logins[1], title: 'Renamed' }], removed: [] });
  assert.equal(s.rows('accounts').length, 20);
  assert.equal(s.rows('accounts').some((a) => a.id === 'login-20'), false);
  assert.equal(s.rows('accounts').find((a) => a.id === 'login-1')?.title, 'Renamed');
  assert.equal(await refresh('Last'), alone);
  assert.equal(s.rows('accounts').find((a) => a.id === 'login-0')?.title, 'Last');
});

test('a repeat owner heartbeat reads the view counts and completed migrations once each', async () => {
  const s = await setup();
  const runner = { runnerId: LAPTOP, name: 'Laptop', version: 'v1', startedAt: iso(Date.now()), draining: false, threadCount: 0 };
  for (const name of ['limits-2026-11-07-done', 'share-rekey-2026-11-16-done']) await s.ctx.db.insert('backendMarks', { name });
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner });
  assert.equal(s.rows('viewCounts')[0]?.projectsLinked, true);
  s.resetReads();
  await call(s.ctx, sync.heartbeat, { key: OWNER, runner });
  // The runner, view counts, project heads, limits and picture migration.
  assert.ok(s.reads() <= 5, 'read ' + s.reads() + ' rows');
});
