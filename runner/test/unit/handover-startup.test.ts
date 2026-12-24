// The real runner entry point taking over from a draining runner that hands
// its threads across while this one is still starting: main.ts's own
// `adopt`, which the Peers tests' made-up runners can't show (it read a
// variable declared further down, and every such thread was lost to the app
// until a restart). No CLI is ever spawned: claudePath points nowhere.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { makeHarness } from '../helpers/fakes.ts';
import { patiently } from '../helpers/patience.ts';
import { readToken } from '../../src/config.ts';
import { RunnerClient } from '../../src/client.ts';
import { RpcServer } from '../../src/rpc.ts';
import { writeDrainInfo } from '../../src/handover.ts';
import { ErrorCode } from '../../src/protocol.ts';
import { nullLogger } from '../../src/log.ts';

// The real runner on `home`, and what it's said and logged.
function startRunner(t: TestContext, home: string, more: () => string = () => '') {
  let out = '';
  const proc = spawn(process.execPath, ['src/main.ts'], {
    cwd: path.join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      THREADBEAR_HOME: home,
      THREADBEAR_PORT: '0',
      THREADBEAR_LOG: path.join(home, 'runner.log'),
      THREADBEAR_CLAUDE_PATH: path.join(home, 'no-claude'),
      THREADBEAR_ACCOUNTS_DIR: path.join(home, 'no-accounts'),
      THREADBEAR_CLAUDE_MAIN_DIR: path.join(home, 'no-main'),
      THREADBEAR_CLAUDE_MAIN_JSON: path.join(home, 'no-main.json'),
      THREADBEAR_CODEX_MAIN_DIR: path.join(home, 'no-codex-main'),
      THREADBEAR_TOKEN_STATS_LIMITS: path.join(home, 'no-limits.json'),
      THREADBEAR_CLI_UPDATES: 'off',
      THREADBEAR_SUPERVISED: '',
      THREADBEAR_DEV_RUNNER: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => proc.kill('SIGKILL'));
  proc.stdout.on('data', (d) => (out += d));
  proc.stderr.on('data', (d) => (out += d));
  const logged = () => {
    try {
      return fs.readFileSync(path.join(home, 'runner.log'), 'utf8');
    } catch {
      return '(no log yet)\n';
    }
  };
  // How far it got, said by whichever wait runs out (each well inside the
  // test's own limit, which would say nothing): "started in" has the
  // milliseconds to each step.
  const reached = async (what: string, cond: () => boolean) => {
    await patiently(cond, 20, 60_000);
    const last = logged().split('\n').filter((l) => !/a thread came across|adopted a thread/.test(l)).slice(-25).join('\n');
    assert.ok(cond(), `never ${what}. ${more()}exit code ${proc.exitCode}, signal ${proc.signalCode}\n${out}\n${last}`);
  };
  const listening = async () => {
    await reached('listening', () => /listening on (\d+)/.test(out));
    const url = `ws://127.0.0.1:${/listening on (\d+)/.exec(out)![1]}/rpc`;
    return async () => {
      const client = await RunnerClient.connect(url, readToken(home));
      t.after(() => client.close());
      return client;
    };
  };
  return { logged, reached, listening };
}
const listed = async (client: RunnerClient) => (await client.call<{ threads: { id: string }[] }>('threads.list', { include: ['inbox', 'snoozed', 'archived'] })).threads.map((x) => x.id).sort();

// How many are handed over before the new runner has connected.
const EARLY = 3;

test('threads handed over all through startup are taken in by the real runner', { timeout: 240_000 }, async (t) => {
  const h = makeHarness();
  const { home } = h;
  const token = readToken(home);
  const ids: string[] = [];
  // Each mid-turn, so the older runner keeps it till its turn ends.
  for (let i = 0; i < 40; i++) {
    ids.push(h.runner.create({ text: `Thread ${i}`, accountId: 'claude-3' }).thread.id);
    h.adapter.last.init();
  }
  const turns = [...h.adapter.sessions];
  // The older runner: a process that reads as one, and its drain port here.
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'main.ts'], { stdio: 'ignore' });
  t.after(() => old.kill('SIGKILL'));
  const left = new Set(ids);
  await h.runner.beginDrain(ids, {
    onHandedOver: (threadId) => {
      left.delete(threadId);
      h.runner.publish({ method: 'drain.handedOver', params: { threadId } });
    },
  });
  // The new runner is still connecting until its last thread's subscribe is
  // answered: that waits until a few turns have ended and been handed over
  // (it can be listening sooner than one takes). The rest end every few ms
  // as it starts.
  let timer: NodeJS.Timeout | undefined;
  const subscribed = new Set<string>();
  const backlog = h.runner.backlog.bind(h.runner);
  h.runner.backlog = (threadId, afterSeq) => {
    const r = backlog(threadId, afterSeq);
    subscribed.add(threadId);
    if (subscribed.size < ids.length || timer) return r;
    timer = setInterval(() => turns.shift()?.result('completed'), 15);
    // The server answers once a promise settles, as for any slow call.
    return patiently(() => ids.length - left.size >= EARLY).then(() => r) as unknown as typeof r;
  };
  const drain = new RpcServer({
    host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, onlyOwn: true,
    methods: {
      'drain.hello': () => ({ pid: old.pid, version: 'old', threads: ids }),
    },
  });
  t.after(() => (clearInterval(timer), drain.close()));
  const { port } = await drain.listen();
  writeDrainInfo(home, { pid: old.pid!, port, version: 'old', since: new Date().toISOString(), threads: ids, auth: 'challenge' });
  const { logged, reached, listening } = startRunner(t, home, () => `${left.size} threads still on the older runner, ${cameAcross()} of ${ids.length} came across, `);
  const cameAcross = () => logged().match(/a thread came across/g)?.length ?? 0;
  const connect = await listening();
  const inTime = ids.length - left.size;
  await reached('let go of by the older runner', () => !left.size);
  const client = await connect();
  await reached('all taken in', () => cameAcross() === ids.length);
  assert.doesNotMatch(logged(), /could not take in|a step of taking in/);
  assert.ok(inTime >= EARLY, `some while it started (${inTime})`);
  // Its own now: an older runner's are listed too, but its drain port has let go of them all.
  assert.deepEqual(await listed(client), [...ids].sort());
});

test("a thread whose record can't be read as the real runner starts is said to be on its way, and is taken in once it can", { timeout: 240_000 }, async (t) => {
  const h = makeHarness();
  const [bad, fine] = ['one', 'two'].map((text) => h.runner.create({ text, accountId: 'claude-3' }).thread.id) as [string, string];
  h.adapter.last.init();
  await h.runner.beginDrain([], { onHandedOver: () => {}, backgroundMs: 0 });
  // A folder in its place can't be read, whoever runs this.
  const file = path.join(h.home, 'threads', bad, 'thread.json');
  fs.renameSync(file, `${file}.was`);
  fs.mkdirSync(file);
  const { reached, listening, logged } = startRunner(t, h.home);
  const client = await (await listening())();
  assert.deepEqual(await listed(client), [fine]);
  await assert.rejects(client.call('threads.send', { threadId: bad, text: 'hi' }), (e: { code: number; message: string }) => e.code === ErrorCode.busy && /still on its way/.test(e.message));
  fs.rmdirSync(file);
  fs.renameSync(`${file}.was`, file);
  await reached('taken in', () => logged().includes('adopted a thread'));
  assert.deepEqual(await listed(client), [bad, fine].sort());
});
