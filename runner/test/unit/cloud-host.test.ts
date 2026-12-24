// The owner's cloud runner on Fly (convex/cloudHost.ts, cloudHostMachine.ts,
// cloudFly.ts), from being asked for to being deleted, against a pretend
// Fly. What matters most: a setup that goes wrong leaves nothing on Fly
// being billed, and its keys are never where they could be read.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { call, load, memoryBackend, outcome } from '../helpers/convex-memory.ts';
import { actionCtx, later, OWNER, SEAL_KEY } from '../helpers/box-backend.ts';

const cloudHost = load('cloudHost');
const cloudRunner = load('cloudRunner');
const machinesModule = load('machines');
const sync = load('sync');
const { destroy, provision } = load('cloudFly');

const KEY = 'tbr_' + 'a'.repeat(64);
const URL_ = 'https://happy-otter-1.convex.cloud';
const FLY = 'FlyV1 fm2_appkey';
const RUNNER = 'cloud-1a2b3c4d';
const APP = 'threadbear-abc';
const spec = { app: APP, region: 'syd', runnerId: RUNNER, url: URL_, commit: 'a'.repeat(40), disk: 'tb_' + 'd'.repeat(20) };
// Rows and Fly's answers, looked into freely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the loaded backend modules aren't typed either
type Thing = Record<string, any>;

// Fly's machines, volumes and apps. `answer` can refuse a request, or do it and lose the answer.
function pretendFly() {
  const s = {
    app: true, machines: [] as Thing[], volumes: [] as Thing[], seen: [] as string[],
    answer: (_line: string): number | 'lost' | undefined => undefined,
    request: (async (url: string, init: RequestInit) => {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + FLY);
      assert.equal(init.redirect, 'error');
      const path = new URL(url).pathname.replace(`/v1/apps/${APP}`, '');
      const method = init.method ?? 'GET';
      const line = `${method} ${path.split('/')[1] ?? 'app'}`;
      s.seen.push(line);
      const how = s.answer(line);
      if (typeof how === 'number') return new Response(`secret ${FLY}`, { status: how });
      const out = handle(method, path, init.body ? JSON.parse(String(init.body)) : undefined);
      if (how === 'lost') throw new TypeError('socket hang up');
      return out;
    }) as typeof fetch,
  };
  let disks = 0;
  const handle = (method: string, path: string, body?: Thing): Response => {
    if (!s.app) return new Response('', { status: 404 });
    const [, kind, id] = path.split('/');
    if (!kind) return method === 'DELETE' ? ((s.app = false), Response.json({}, { status: 202 })) : Response.json({});
    const list = kind === 'machines' ? s.machines : s.volumes;
    const one = list.find((x) => x.id === id);
    if (id && !one) return new Response('', { status: 404 });
    if (method === 'GET') return Response.json(one ?? list);
    if (method === 'POST' && one) return Response.json(Object.assign(one, { state: 'started' }));
    if (method === 'POST') {
      const made = { ...body, id: kind === 'machines' ? 'abcdef0123456' : `vol_${++disks}`, state: kind === 'machines' ? 'started' : 'created' };
      list.push(made);
      return Response.json(made);
    }
    list.splice(list.findIndex((x) => x.id === id), 1);
    return Response.json({});
  };
  return s;
}

async function setup(t: TestContext) {
  Object.assign(process.env, { RUNNER_KEY: OWNER, BOX_SEAL_KEY: SEAL_KEY, CONVEX_CLOUD_URL: URL_ });
  const b = memoryBackend();
  const a = actionCtx(b);
  const fly = pretendFly();
  const real = globalThis.fetch;
  globalThis.fetch = fly.request;
  t.after(() => { globalThis.fetch = real; });
  const args = { key: OWNER, flyKey: FLY, runnerId: RUNNER, name: 'Cloud', ownerRunnerId: 'm5', app: APP, org: 'Personal', region: 'syd', commit: spec.commit, keyExpiresAt: Date.now() + 300 * 86_400_000 };
  const ask = (over: Thing = {}) => call(a, cloudHost.setUpCloud, { ...args, ...over });
  const jobs = b.scheduled as { fn: string; args: Thing }[];
  // Runs what's been scheduled, and what that schedules.
  const run = async () => {
    for (let n = 0; n < 20 && jobs.length; n++) {
      const job = jobs.shift()!;
      const name = job.fn.split('.').at(-1)!;
      if (job.fn.includes('cloudHost')) await call(['provision', 'destroy'].includes(name) ? a : b.ctx, cloudHost[name], job.args);
    }
  };
  // The state machine's timers due within `ms`, then what they start.
  const pass = (ms: number) => later(ms, async () => {
    for (const timer of b.pendingTimers().filter((x: { at: number }) => x.at <= Date.now())) {
      await call(b.ctx, machinesModule.deliver, timer.args);
      b.timerRan(timer.id);
    }
    await run();
  });
  const row = () => b.rows('cloudHosts')[0];
  const state = (): string | undefined => row()?.hostState.kind;
  const bootToken = (): string => fly.machines[0]!.config.env.RUNNER_BOOT_TOKEN;
  // As fly-runner.sh does it: the key is the machine's own.
  const exchange = async (key = KEY, token = bootToken()): Promise<string> => (await call(b.ctx, cloudHost.exchange, { bootToken: token, keyHash: crypto.createHash('sha256').update(key).digest('hex') }), key);
  const beat = (key: string, runnerId = RUNNER) => call(b.ctx, sync.heartbeat, { key, runner: { runnerId, name: 'Cloud', version: 'v', draining: false, threadCount: 0, startedAt: new Date().toISOString() } });
  const seen = async () => (await call(b.ctx, cloudHost.cloud, { key: OWNER })).runner;
  return { ...b, a, fly, ask, jobs, run, pass, row, state, bootToken, exchange, beat, seen };
}

test('set up, checked in, then deleted: one machine and disk, and nothing left', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  assert.equal(s.state(), 'booting');
  assert.equal(s.fly.volumes[0]!.encrypted, true);
  const { config } = s.fly.machines[0]!;
  assert.deepEqual([config.services, config.auto_destroy, config.restart], [[], false, { policy: 'on-failure', max_retries: 3 }]);
  assert.equal('THREADBEAR_CLI_UPDATES' in config.env, false, 'left on, or it has no Codex');
  assert.match(atob(config.files[0].raw_value), /runner\/scripts\/fly-runner\.sh/);
  assert.equal(JSON.stringify(config).includes('fm2_'), false, "the app's Fly key never goes to the machine");

  const key = await s.exchange();
  assert.ok((await s.beat(key)).cloudIdle, 'it can sleep from its first heartbeat');
  assert.equal(s.state(), 'ready');
  assert.equal(await outcome(s.exchange()), 'auth', 'the boot token is spent');
  assert.deepEqual([(await s.seen()).state, (await s.seen()).org], ['ready', 'Personal']);
  assert.equal(await outcome(s.ask({ runnerId: 'cloud-2' })), 'conflict');

  assert.equal(await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: 'another' }), false);
  assert.equal(await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER }), true);
  await s.run();
  assert.equal(await outcome(s.beat(key)), 'auth', 'its key stops at once');
  assert.equal(s.state(), 'removing', "gone only once Fly's list says so");
  await s.pass(2 * 60_000);
  assert.deepEqual([s.row(), s.fly.machines, s.fly.volumes, s.fly.app], [undefined, [], [], false]);
  await s.ask({ runnerId: 'cloud-2' });
});

test('a second Cloud is Cloud too, not one with its id after it, while the first still has its name', async (t) => {
  const s = await setup(t);
  const second = 'cloud-5e6f7a8b';
  const names = () => Object.fromEntries(s.rows('runners').map((r: Thing) => [r.runnerId, r.name]));
  await s.ask();
  await s.run();
  await s.beat(await s.exchange());
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  await s.run();
  await s.pass(2 * 60_000);
  assert.equal(names()[RUNNER], 'Cloud', 'its threads still say where they ran');
  s.fly.app = true;
  await s.ask({ runnerId: second });
  await s.run();
  const key = await s.exchange('tbr_' + 'c'.repeat(64));
  await s.beat(key, second);
  assert.equal(names()[second], 'Cloud');
});

test('neither key can be read from the row, the jobs, an answer or an error', async (t) => {
  const s = await setup(t);
  s.fly.answer = (line) => (line === 'POST volumes' ? 403 : undefined);
  await s.ask();
  const jobs = JSON.stringify(s.jobs);
  const row = JSON.stringify(s.rows('cloudHosts'));
  await s.run();
  for (const minutes of [2, 5]) await s.pass(minutes * 60_000);
  const said = await s.seen();
  assert.equal(said.state, 'failed');
  assert.match(said.error, /no longer accepts the key/);
  for (const text of [jobs, row, JSON.stringify(said), JSON.stringify(s.rows('cloudHosts'))]) assert.doesNotMatch(text, /fm2_|tbc_|appkey/);
});

test('a lost answer is tried again, and finds what was made', async (t) => {
  for (const lost of ['POST volumes', 'POST machines']) {
    const s = await setup(t);
    let once = true;
    s.fly.answer = (line) => (line === lost && once ? ((once = false), 'lost') : undefined);
    await s.ask();
    await s.run();
    assert.equal(s.state(), 'creating');
    await s.pass(91_000);
    assert.equal(s.state(), 'booting');
    assert.deepEqual([s.fly.machines.length, s.fly.volumes.length], [1, 1]);
  }
});

test('one that never comes up is deleted, says why, and can be set up again', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await s.pass(16 * 60_000);
  assert.equal(s.state(), 'removing');
  await s.pass(20 * 60_000);
  assert.equal(s.state(), 'failed');
  assert.match((await s.seen()).error, /didn't check in/);
  assert.deepEqual([s.fly.machines, s.fly.volumes], [[], []]);
  s.fly.app = true;
  await s.ask({ runnerId: 'cloud-2' });
  assert.deepEqual(s.rows('cloudHosts').map((r: Thing) => [r.runnerId, r.hostState.kind]), [['cloud-2', 'creating']]);
});

test("cancelled while Fly is still making it: it isn't called gone until that try must be over", async (t) => {
  const s = await setup(t);
  await s.ask();
  s.jobs.length = 0; // the first try is still out there
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  await s.run();
  assert.equal(s.state(), 'removing', 'Fly lists nothing, but it could yet make one');
  s.fly.app = true;
  await provision({ ...spec, disk: s.row().disk }, FLY, 'tbc_late', s.fly.request);
  for (const minutes of [2, 5, 10, 20]) await s.pass(minutes * 60_000);
  assert.deepEqual([s.row(), s.fly.machines, s.fly.volumes], [undefined, [], []]);
});

test('Fly being down never ends a deletion', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  s.fly.answer = () => 503;
  for (const minutes of [2, 6, 15, 40, 120, 240]) await s.pass(minutes * 60_000);
  assert.equal(s.state(), 'removing');
  s.fly.answer = () => undefined;
  await s.pass(10 * 3600_000);
  await s.pass(20 * 3600_000);
  assert.equal(s.row(), undefined);
});

test("a key Fly won't take any more leaves the owner a way out, and only then", async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  const remove = (gone?: true) => call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER, ...(gone ? { gone } : {}) });
  await remove();
  await remove(true);
  assert.equal(s.state(), 'removing', 'Fly still takes the key, so Fly is asked');
  s.fly.answer = () => 401;
  await s.run();
  assert.deepEqual([(await s.seen()).state, (await s.seen()).refused, (await s.seen()).app], ['removing', true, APP]);
  await remove();
  await s.run();
  assert.equal(s.state(), 'removing', 'asking to delete it again is not saying it is gone');
  await remove(true);
  await s.run();
  assert.equal(s.row(), undefined);
});

test('a lost exchange can be asked again, late or not, and nobody else can take its place', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await s.exchange();
  await s.exchange();
  assert.equal(await outcome(s.exchange('tbr_' + 'b'.repeat(64))), 'auth', 'another key on the same token');
  assert.equal(await outcome(s.exchange(KEY, 'tbc_' + '0'.repeat(64))), 'auth');
  await s.beat(KEY);
  assert.equal(s.state(), 'ready');
  assert.equal(s.rows('runnerKeys').filter((k: Thing) => !k.revokedAt).length, 1);
});

test("a copy of the data on another deployment can't touch the machine", async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await s.beat(await s.exchange());
  process.env.CONVEX_CLOUD_URL = 'https://a-copy-2.convex.cloud';
  s.fly.seen.length = 0;
  assert.equal(await cloudHost.openGrant(s.a), null);
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  await s.run();
  assert.deepEqual(s.fly.seen, []);
  assert.equal(s.row(), undefined, 'the copy can let go of it');
  await s.ask({ runnerId: 'cloud-3' });
  process.env.CONVEX_CLOUD_URL = 'http://127.0.0.1:3210';
  assert.equal(await outcome(s.ask({ runnerId: 'cloud-2' })), 'config', 'nor is one made that could never reach home');
});

test('two tries that start together: one asks Fly, so there is one disk', async (t) => {
  const s = await setup(t);
  await s.ask();
  const hostId = s.row()!._id;
  await Promise.all([call(s.a, cloudHost.provision, { hostId }), call(s.a, cloudHost.provision, { hostId })]);
  assert.deepEqual([s.state(), s.fly.volumes.length, s.fly.machines.length], ['booting', 1, 1]);
});

test("its key is revoked even when its row has gone first, and a changed seal key isn't a dead end", async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await s.beat(await s.exchange());
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  const drop = s.jobs.find((j) => j.fn.endsWith('dropKey'))!;
  await s.ctx.db.delete(s.row()!._id);
  await call(s.ctx, cloudHost.dropKey, drop.args);
  assert.equal(await outcome(s.beat(KEY)), 'auth');

  const other = await setup(t);
  await other.ask();
  process.env.BOX_SEAL_KEY = Buffer.alloc(32, 9).toString('base64');
  await call(other.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  await other.run();
  assert.equal((await other.seen()).refused, true);
});

test("it isn't gone while Fly won't delete the app, as a late disk would be left in it", async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  s.fly.answer = (line) => (line === 'DELETE app' ? 500 : undefined);
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  await s.run();
  for (const minutes of [2, 6, 12]) await s.pass(minutes * 60_000);
  assert.deepEqual([s.state(), s.fly.machines, s.fly.volumes], ['removing', [], []]);
  s.fly.volumes.push({ id: 'vol_late', name: s.row()!.disk, state: 'created', encrypted: true });
  s.fly.answer = () => undefined;
  for (const hours of [2, 4, 6]) await s.pass(hours * 3600_000);
  assert.deepEqual([s.row(), s.fly.volumes, s.fly.app], [undefined, [], false]);
});

test("only the owner key sets one up or deletes it, and a key's place is checked before anything is made", async (t) => {
  const s = await setup(t);
  assert.notEqual(await outcome(s.ask({ key: 'tbr_nope' })), 'ok');
  for (const over of [{ app: '../other' }, { region: 'Sydney' }, { commit: 'main' }, { flyKey: 'fo1_whole_account' }, { runnerId: 'Bad_Id' }, { keyExpiresAt: Date.now() }]) assert.equal(await outcome(s.ask(over)), 'badArgs');
  assert.equal(await outcome(s.ask({ runnerId: 'm5' })), 'badArgs', "the main Mac's own id");
  for (let i = 0; i < 4; i++) await call(s.ctx, sync.addRunnerKey, { key: OWNER, runnerId: `r${i}`, name: 'x', ownerRunnerId: 'm5' });
  assert.equal(await outcome(s.ask()), 'tooMany');
  assert.deepEqual([s.fly.seen, s.rows('cloudHosts')], [[], []]);
});

test('waking opens the key for the one machine, and only once it has checked in', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  assert.equal(await cloudHost.openGrant(s.a), null);
  await s.beat(await s.exchange());
  const g = await cloudHost.openGrant(s.a);
  assert.deepEqual([g.token, g.machineId, g.runnerId], [FLY, 'abcdef0123456', RUNNER]);
  await s.ctx.db.insert('threads', { threadId: 'B', runnerId: RUNNER } as never);
  s.fly.machines[0]!.state = 'stopped';
  const commandId = await call(s.ctx, load('relay').queueCommand, { key: OWNER, runnerId: RUNNER, threadId: 'B', kind: 'send', args: { text: 'hi' } });
  s.fly.seen.length = 0;
  await call(s.a, cloudRunner.wake, { commandId, machineId: g.machineId, keyId: g.keyId });
  assert.deepEqual([s.fly.seen, s.fly.machines[0]!.state], [['GET machines', 'POST machines'], 'started']);
});

test("something else in the app is left alone, and isn't used", async () => {
  const fly = pretendFly();
  fly.machines.push({ id: 'theirs', name: 'web', state: 'started', config: {} });
  await assert.rejects(provision(spec, FLY, 'tbc_x', fly.request), /something else in it/);
  assert.equal(await destroy(spec, FLY, fly.request), true);
  assert.deepEqual([fly.machines.length, fly.app, fly.seen.some((l) => !l.startsWith('GET'))], [1, true, false]);
});

test('Fly not knowing the app yet is not an empty app: no disk is made until it does', async (t) => {
  const s = await setup(t);
  s.fly.answer = (line) => (line === 'GET volumes' ? 404 : undefined);
  await s.ask();
  await s.run();
  assert.deepEqual([s.state(), s.fly.volumes], ['creating', []]);
  s.fly.answer = () => undefined;
  await s.pass(91_000);
  assert.deepEqual([s.state(), s.fly.volumes.length], ['booting', 1]);
});

test('a second disk, from a first that was made but not listed in time, is deleted', async () => {
  const fly = pretendFly();
  fly.volumes.push({ id: 'vol_other', name: spec.disk, state: 'created', encrypted: true }, { id: 'vol_spare', name: spec.disk, state: 'created', encrypted: true });
  const made = await provision(spec, FLY, 'tbc_x', fly.request);
  assert.deepEqual([made.machineId, fly.machines[0]!.config.mounts[0].volume, fly.volumes.map((v) => v.id)], ['abcdef0123456', 'vol_other', ['vol_other']]);
  fly.volumes.unshift({ id: 'vol_late', name: spec.disk, state: 'created', encrypted: true });
  let lists = 0;
  fly.answer = (line) => (line === 'GET volumes' && ++lists === 2 ? 503 : undefined);
  await assert.rejects(provision(spec, FLY, 'tbc_x', fly.request), (e: { passing?: boolean }) => e.passing === true, 'not called made while a spare could be left');
  await provision(spec, FLY, 'tbc_x', fly.request);
  assert.deepEqual(fly.volumes.map((v) => v.id), ['vol_other'], "the machine's own is kept");
});

test("Fly saying it will delete the app isn't it being gone", async () => {
  const fly = pretendFly();
  const slow = (async (url: string, init: RequestInit) => (init.method === 'DELETE' ? Response.json({}, { status: 202 }) : fly.request(url, init))) as typeof fetch;
  assert.equal(await destroy(spec, FLY, slow), false);
  let deleted = false;
  const away = (async (url: string, init: RequestInit) => (deleted ? new Response('', { status: 403 }) : ((deleted = init.method === 'DELETE'), slow(url, init)))) as typeof fetch;
  assert.equal(await destroy(spec, FLY, away), false, 'nor is it a key Fly has stopped taking');
  assert.equal(await destroy(spec, FLY, fly.request), true);
});

test('a failed one is put away whatever is said about it, and on a copy too', async (t) => {
  for (const copy of [false, true]) {
    const s = await setup(t);
    await s.ask();
    await s.run();
    await s.pass(16 * 60_000);
    for (const minutes of [20, 40, 80]) await s.pass(minutes * 60_000);
    assert.equal(s.state(), 'failed');
    if (copy) process.env.CONVEX_CLOUD_URL = 'https://a-copy-2.convex.cloud';
    await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER, gone: true });
    await s.run();
    assert.equal(s.row(), undefined);
  }
});

test('a key given to that runner since is not the one that ends', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await s.beat(await s.exchange());
  const { keyId } = s.row()!;
  await s.ctx.db.patch(keyId, { revokedAt: 1 });
  await s.ctx.db.insert('runnerKeys', { ...(await s.ctx.db.get(keyId)), _id: undefined, _creationTime: undefined, keyHash: 'new', revokedAt: undefined } as never);
  await call(s.ctx, cloudHost.dropKey, { runnerId: RUNNER, keyId });
  assert.equal(s.rows('runnerKeys').filter((k: Thing) => !k.revokedAt).length, 1);
});

test("its key can't be revoked or replaced from under it, which would keep it awake", async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  const revoke = () => outcome(call(s.ctx, sync.revokeRunnerKey, { key: OWNER, runnerId: RUNNER }));
  assert.equal(await revoke(), 'conflict');
  assert.equal(await outcome(call(s.ctx, sync.addRunnerKey, { key: OWNER, runnerId: RUNNER, name: 'x', ownerRunnerId: 'm5', replace: true })), 'conflict');
  await s.beat(await s.exchange());
  assert.equal(await revoke(), 'conflict');
  const listed = (await call(s.ctx, sync.audit, { key: OWNER, section: 'runnerKeys' })).rows.map(({ kind, id, version }: Thing) => ({ kind, id, version }));
  assert.equal(listed.length, 1);
  assert.equal(await outcome(call(s.ctx, sync.auditRemove, { key: OWNER, rows: listed })), 'conflict');
  await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: RUNNER });
  assert.equal(await revoke(), 'ok');
});

test("cancelled before its machine asked for a key: its place among the keys is free again", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 6; i++) {
    s.fly.app = true;
    await s.ask({ runnerId: `cloud-${i}` });
    await call(s.ctx, cloudHost.removeCloud, { key: OWNER, runnerId: `cloud-${i}` });
    await s.run();
    for (const minutes of [2, 5, 10, 20]) await s.pass((i * 60 + minutes) * 60_000);
    assert.equal(s.row(), undefined);
  }
  assert.equal(s.rows('runnerKeys').filter((k: Thing) => !k.revokedAt).length, 0);
});

test('revoked before its machine is up: the machine gets no key', async (t) => {
  const s = await setup(t);
  await s.ask();
  await s.run();
  await s.ctx.db.patch(s.row()!.keyId, { revokedAt: 1 });
  assert.equal(await outcome(s.exchange()), 'auth');
  assert.equal(s.rows('runnerKeys').filter((k: Thing) => !k.revokedAt).length, 0);
});

test("a step that overran doesn't end the next one's turn", async (t) => {
  const s = await setup(t);
  await s.ask();
  const hostId = s.row()!._id;
  const { lease } = await call(s.ctx, cloudHost.begin, { hostId, state: 'creating' });
  await call(s.ctx, cloudHost.report, { hostId, lease: lease - 1, event: { type: 'FAILED', error: 'late' } });
  assert.equal(s.state(), 'creating', 'nor has a say in how it went');
  assert.equal(await call(s.ctx, cloudHost.begin, { hostId, state: 'creating' }), null);
  await call(s.ctx, cloudHost.report, { hostId, lease });
  assert.ok(await call(s.ctx, cloudHost.begin, { hostId, state: 'creating' }));
});
