// Retrying transient runner stalls, handovers and 4503s in connectTb, and
// tb red-watch not touching the runner on quiet polls (tb-connect.ts, cli.ts).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { tmpDir } from '../helpers/tmp.ts';
import { ensureHome, loadConfig, paths, readToken, runnerUrl } from '../../src/config.ts';
import { RpcClientError, RunnerClient } from '../../src/client.ts';
import { acquireLock } from '../../src/lock.ts';
import { AUTH_VERSION, authProof, newNonce, proofMatches, RunnerNotProvedError } from '../../src/rpc-auth.ts';
import { connectTb, runnerStartingOrDraining } from '../../src/tb-connect.ts';

function makeConfig(port = 48797) {
  const home = tmpDir('tb-connect-');
  ensureHome(home);
  const cfg = loadConfig({ HOME: home, THREADBEAR_HOME: home, THREADBEAR_PORT: String(port) });
  return { home, cfg, url: runnerUrl(cfg, { THREADBEAR_HOME: home, THREADBEAR_PORT: String(port) }) };
}

function fakeClient(opts: { helloErr?: () => Error; closeCode?: number; deferredCloseCode?: number } = {}) {
  let closed = false;
  let helloCalls = 0;
  const client = {
    closeInfo: undefined as { code: number; reason: string } | undefined,
    call: async (method: string) => {
      if (method === 'hello') {
        helloCalls++;
        if (opts.helloErr) {
          if (opts.closeCode !== undefined) client.closeInfo = { code: opts.closeCode, reason: '' };
          throw opts.helloErr();
        }
        return { ok: true };
      }
      throw new Error(`unexpected method ${method}`);
    },
    waitClosed: async () => {
      if (client.closeInfo) return client.closeInfo;
      if (opts.deferredCloseCode !== undefined) {
        await new Promise<void>((r) => setImmediate(r));
        client.closeInfo = { code: opts.deferredCloseCode, reason: '' };
        return client.closeInfo;
      }
      return new Promise<{ code: number; reason: string }>(() => {});
    },
    close: () => {
      closed = true;
    },
  };
  return { client: client as unknown as RunnerClient, isClosed: () => closed, helloCalls: () => helloCalls };
}

describe('connectTb transient retries', () => {
  test('retries auth proof timeout and succeeds once the runner answers', async () => {
    const { cfg, url } = makeConfig();
    let now = 1_000;
    let attempts = 0;
    const sleeps: number[] = [];
    const ok = fakeClient();
    const got = await connectTb(
      cfg,
      url,
      { hello: true, retryMs: 25_000, retryDelayMs: 500 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        connect: async () => {
          attempts++;
          if (attempts < 3) {
            now += 5_000;
            throw new RunnerNotProvedError("The runner didn't prove itself in time.", { timedOut: true });
          }
          return ok.client;
        },
      },
    );
    assert.equal(got, ok.client);
    assert.equal(attempts, 3);
    assert.equal(ok.helloCalls(), 1);
    assert.deepEqual(sleeps, [500, 1000]);
  });

  test('fails at once on non-timeout auth errors (wrong proof, 4401, 4403, RPC error)', async () => {
    const { cfg, url } = makeConfig();
    const fatal: Error[] = [
      new RunnerNotProvedError("The runner's proof was wrong, so it isn't the runner."),
      new RunnerNotProvedError("The runner didn't send an auth challenge."),
      new Error("the runner didn't accept the token"),
      new Error('connection closed (4403): under another runner'),
      new RpcClientError(-32602, 'bad params'),
    ];
    for (const err of fatal) {
      let attempts = 0;
      let restartChecks = 0;
      await assert.rejects(
        connectTb(
          cfg,
          url,
          { retryMs: 10_000, retryDelayMs: 50 },
          {
            restarting: () => {
              restartChecks++;
              return true;
            },
            sleep: async () => {},
            connect: async () => {
              attempts++;
              throw err;
            },
          },
        ),
        (got) => got === err,
      );
      assert.equal(attempts, 1, `should not retry: ${err.message}`);
      assert.equal(restartChecks, 0, `should not inspect runner state for: ${err.message}`);
    }
  });

  test('retries 503 and transient close codes (1001, 1006, 4503) without checking runner state', async () => {
    const { cfg, url } = makeConfig();
    const transient = [
      new Error('Unexpected server response: 503'),
      new Error('connection closed (1001)'),
      new Error('connection closed (1006)'),
      new Error("connection closed (4503): the runner couldn't tell which process this is; try again"),
    ];
    for (const err of transient) {
      let attempts = 0;
      let restartChecks = 0;
      const ok = fakeClient();
      const got = await connectTb(
        cfg,
        url,
        { retryMs: 5_000, retryDelayMs: 10 },
        {
          restarting: () => {
            restartChecks++;
            return false;
          },
          sleep: async () => {},
          connect: async () => {
            attempts++;
            if (attempts === 1) throw err;
            return ok.client;
          },
        },
      );
      assert.equal(got, ok.client);
      assert.equal(attempts, 2, `should retry: ${err.message}`);
      assert.equal(restartChecks, 0, `should not inspect runner state for: ${err.message}`);
    }
  });

  test('retries ECONNREFUSED only when this home has a starting or draining runner', async () => {
    const { cfg, url } = makeConfig();
    const refused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:48797'), { code: 'ECONNREFUSED' });

    // Stopped runner: fails immediately without waiting.
    let stoppedAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { retryMs: 10_000, retryDelayMs: 100 },
        {
          restarting: () => false,
          sleep: async () => {},
          connect: async () => {
            stoppedAttempts++;
            throw refused();
          },
        },
      ),
      /ECONNREFUSED/,
    );
    assert.equal(stoppedAttempts, 1);

    // Different URL: never uses cfg.home's runner state to retry ECONNREFUSED.
    let otherUrlAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        'ws://127.0.0.1:59999/rpc',
        { retryMs: 10_000, retryDelayMs: 100 },
        {
          restarting: () => true,
          sleep: async () => {},
          connect: async () => {
            otherUrlAttempts++;
            throw refused();
          },
        },
      ),
      /ECONNREFUSED/,
    );
    assert.equal(otherUrlAttempts, 1);

    // Own runner starting up / handing over: retries until it listens.
    let restartAttempts = 0;
    const ok = fakeClient();
    const got = await connectTb(
      cfg,
      url,
      { retryMs: 10_000, retryDelayMs: 100 },
      {
        restarting: () => true,
        sleep: async () => {},
        connect: async () => {
          restartAttempts++;
          if (restartAttempts < 3) throw refused();
          return ok.client;
        },
      },
    );
    assert.equal(got, ok.client);
    assert.equal(restartAttempts, 3);
  });

  test('with hello: true, retries 4503 and closes each failed client; fails fast on 4403', async () => {
    const { cfg, url } = makeConfig();
    const first = fakeClient({
      closeCode: 4503,
      helloErr: () => new Error("connection closed (4503): the runner couldn't tell which process this is; try again"),
    });
    const second = fakeClient();
    let attempts = 0;
    const got = await connectTb(
      cfg,
      url,
      { hello: true, retryMs: 5_000, retryDelayMs: 10 },
      {
        sleep: async () => {},
        connect: async () => (++attempts === 1 ? first.client : second.client),
      },
    );
    assert.equal(got, second.client);
    assert.equal(attempts, 2);
    assert.equal(first.isClosed(), true);
    assert.equal(second.isClosed(), false);

    // 4403 (foreign runner): closed and not retried.
    const foreign = fakeClient({
      closeCode: 4403,
      helloErr: () => new Error("connection closed (4403): this is under a thread of another runner on this machine"),
    });
    let foreignAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { hello: true, retryMs: 5_000, retryDelayMs: 10 },
        {
          sleep: async () => {},
          connect: async () => {
            foreignAttempts++;
            return foreign.client;
          },
        },
      ),
      /4403/,
    );
    assert.equal(foreignAttempts, 1);
    assert.equal(foreign.isClosed(), true);

    // Permanent 4503 stops after 3 attempts instead of burning the whole retryMs budget.
    let permAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { hello: true, retryMs: 25_000, retryDelayMs: 10 },
        {
          sleep: async () => {},
          connect: async () => {
            permAttempts++;
            return fakeClient({
              closeCode: 4503,
              helloErr: () => new Error("connection closed (4503): the runner couldn't tell which process this is; try again"),
            }).client;
          },
        },
      ),
      /4503/,
    );
    assert.equal(permAttempts, 3);
  });

  test('with hello: true, waits for close code when socket is already CLOSING (state 2)', async () => {
    const { cfg, url } = makeConfig();
    const closing4503 = fakeClient({
      deferredCloseCode: 4503,
      helloErr: () => new Error('connection not open (state 2)'),
    });
    const ok = fakeClient();
    let attempts = 0;
    const got = await connectTb(
      cfg,
      url,
      { hello: true, retryMs: 5_000, retryDelayMs: 10 },
      {
        sleep: async () => {},
        connect: async () => (++attempts === 1 ? closing4503.client : ok.client),
      },
    );
    assert.equal(got, ok.client);
    assert.equal(attempts, 2);
    assert.equal(closing4503.isClosed(), true);

    // A deferred 4403 still fails immediately without retrying.
    const closing4403 = fakeClient({
      deferredCloseCode: 4403,
      helloErr: () => new Error('connection not open (state 2)'),
    });
    let foreignAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { hello: true, retryMs: 5_000, retryDelayMs: 10 },
        {
          sleep: async () => {},
          connect: async () => {
            foreignAttempts++;
            return closing4403.client;
          },
        },
      ),
      /state 2/,
    );
    assert.equal(foreignAttempts, 1);
    assert.equal(closing4403.isClosed(), true);
  });

  test('bounds authTimeoutMs and helloTimeoutMs by remaining retryMs and never sleeps past deadline', async () => {
    const { cfg, url } = makeConfig();
    let now = 0;
    const seenAuthTimeouts: (number | undefined)[] = [];
    const sleeps: number[] = [];
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { retryMs: 7_000, retryDelayMs: 500, authTimeoutMs: 5_000 },
        {
          now: () => now,
          sleep: async (ms) => {
            sleeps.push(ms);
            now += ms;
          },
          connect: async (_u, _t, opts) => {
            seenAuthTimeouts.push(opts.authTimeoutMs);
            now += opts.authTimeoutMs ?? 5_000;
            throw new RunnerNotProvedError("The runner didn't prove itself in time.", { timedOut: true });
          },
        },
      ),
      /prove itself in time/,
    );
    // Attempt 1 gets 5000 ms (leaves 2000 > 500), sleeps 500 (leaves 1500),
    // attempt 2 is bounded to 1500 ms (leaves 0 <= 1000) and stops without sleeping.
    assert.deepEqual(seenAuthTimeouts, [5_000, 1_500]);
    assert.deepEqual(sleeps, [500]);

    // Hello timeout is bounded by retryMs when retryMs < helloTimeoutMs.
    const stalledHello = {
      closeInfo: undefined,
      call: () => new Promise(() => {}),
      close: () => {},
    } as unknown as RunnerClient;
    const t0 = performance.now();
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { hello: true, retryMs: 120, retryDelayMs: 20, helloTimeoutMs: 15_000 },
        { connect: async () => stalledHello },
      ),
      /hello in time/,
    );
    assert.ok(performance.now() - t0 < 1_000, 'bounded hello must not wait 15 s');
  });

  test('stops retrying when retryMs is exhausted (including retryMs: 0)', async () => {
    const { cfg, url } = makeConfig();
    let zeroAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { retryMs: 0 },
        {
          connect: async () => {
            zeroAttempts++;
            throw new RunnerNotProvedError("The runner didn't prove itself in time.", { timedOut: true });
          },
        },
      ),
      /prove itself in time/,
    );
    assert.equal(zeroAttempts, 1);

    let now = 0;
    let timedAttempts = 0;
    await assert.rejects(
      connectTb(
        cfg,
        url,
        { retryMs: 10_000, retryDelayMs: 500 },
        {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          connect: async () => {
            timedAttempts++;
            now += 5_000;
            throw new RunnerNotProvedError("The runner didn't prove itself in time.", { timedOut: true });
          },
        },
      ),
      /prove itself in time/,
    );
    assert.equal(timedAttempts, 2);
  });

  test('runnerStartingOrDraining tracks a live runner.pid lock', () => {
    const { home } = makeConfig();
    assert.equal(runnerStartingOrDraining(home), false);
    const lock = acquireLock(paths.run(home));
    assert.ok('release' in lock);
    try {
      assert.equal(runnerStartingOrDraining(home), true);
    } finally {
      lock.release();
    }
    assert.equal(runnerStartingOrDraining(home), false);
  });

  test('real WebSocket: retries when the first handshake stalls past authTimeoutMs', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const port = (wss.address() as { port: number }).port;
    const { cfg, home, url } = makeConfig(port);
    const token = readToken(home);
    let conns = 0;
    wss.on('connection', (ws) => {
      const n = ++conns;
      if (n === 1) return; // Simulate a stalled runner that never sends auth.challenge.
      const nonce = newNonce();
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'auth.challenge', params: { version: AUTH_VERSION, nonce, port } }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id?: string | number; method?: string; params?: { nonce?: string; proof?: string } };
        if (msg.method === 'auth.prove' && msg.params?.nonce) {
          const channel = { server: 'primary' as const, port };
          assert.ok(proofMatches(authProof(token, 'client', nonce, msg.params.nonce, channel), msg.params.proof));
          const proof = authProof(token, 'runner', nonce, msg.params.nonce, channel);
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { proof } }));
        } else if (msg.method === 'hello') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
        }
      });
    });
    try {
      const client = await connectTb(cfg, url, { hello: true, authTimeoutMs: 120, retryMs: 5_000, retryDelayMs: 20 });
      try {
        assert.equal(conns, 2);
      } finally {
        client.close();
      }
    } finally {
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => wss.close(r));
    }
  });
});

describe('tb red-watch lazy runner connection', () => {
  test('exits 0 without contacting the runner when watched workflows are green', async () => {
    const repo = tmpDir('tb-red-watch-repo-');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    fs.mkdirSync(path.join(repo, '.github/workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.github/workflows/desktop.yml'),
      '# tb land: hold while red\nname: Desktop app\non:\n  push:\n    branches: [main]\njobs:\n  build:\n    runs-on: ubuntu-24.04\n',
    );
    // Fresh cached green verdict so watchRed needs neither gh nor the runner.
    const gateDir = path.join(repo, '.git', 'threadbear-land-gate');
    fs.mkdirSync(gateDir, { recursive: true });
    fs.writeFileSync(path.join(gateDir, 'desktop.yml.json'), JSON.stringify({ at: Date.now(), verdict: { state: 'green' } }));

    // Empty THREADBEAR_HOME with a dead port: connecting to the runner would fail with exit 2.
    const home = tmpDir('tb-red-watch-home-');
    const cli = path.join(import.meta.dirname, '../../src/cli.ts');
    const res = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, 'red-watch', '--quiet'], {
        cwd: repo,
        env: {
          ...process.env,
          THREADBEAR_HOME: home,
          THREADBEAR_PORT: '1',
          THREADBEAR_URL: '',
          THREADBEAR_THREAD_ID: '',
          THREADBEAR_THREAD_KEY: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.once('exit', (code) => resolve({ code, out }));
    });
    assert.equal(res.code, 0, res.out);
    assert.equal(res.out, '');
  });
});
