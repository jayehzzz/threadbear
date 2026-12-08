// Starts a throwaway local Convex backend (convex-local-backend) on free dynamic
// loopback ports, deploys convex/, seeds story states via seed-convex.ts, and
// cleans everything up in stop(). Shared by capture-web.mjs and capture-android.mjs.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { drainStoryCommands, makeConvexPost, seedConvex } from './seed-convex.ts';

export function findConvexLocalBackend(env = process.env) {
  if (env.THREADBEAR_CONVEX_BIN && fs.existsSync(env.THREADBEAR_CONVEX_BIN)) {
    return env.THREADBEAR_CONVEX_BIN;
  }
  const root = path.join(os.homedir(), '.cache', 'convex', 'binaries');
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root).sort();
  for (let i = dirs.length - 1; i >= 0; i--) {
    const candidate = path.join(root, dirs[i], 'convex-local-backend');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function backendPathWithNode24(envPath = process.env.PATH ?? '') {
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  if (!fs.existsSync(nvmDir)) return envPath;
  for (const major of [24, 22]) {
    const matches = fs
      .readdirSync(nvmDir)
      .filter((d) => d.startsWith(`v${major}.`))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const pick = matches.at(-1);
    if (pick) return `${path.join(nvmDir, pick, 'bin')}:${envPath}`;
  }
  return envPath;
}

async function waitForUrl(url, timeoutMs, proc, logPath) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (proc.exitCode !== null) {
      const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-2000) : '';
      throw new Error(`convex-local-backend exited early (${proc.exitCode}):\n${tail}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

export async function startLocalConvex(repoRoot, { empty = false, serveCommands = false } = {}) {
  const bin = findConvexLocalBackend();
  if (!bin) {
    throw new Error(
      `No convex-local-backend found in ~/.cache/convex/binaries. Run 'npx convex dev --local' once or set THREADBEAR_CONVEX_BIN.`,
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-stories-convex-'));
  const dataDir = path.join(workDir, 'convex');
  fs.mkdirSync(dataDir, { recursive: true });

  const port = await freePort();
  const sitePort = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const siteUrl = `http://127.0.0.1:${sitePort}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const key = `stories-${crypto.randomBytes(12).toString('hex')}`;
  const instanceName = `threadbear-stories-${process.pid}`;
  const logPath = path.join(dataDir, 'backend.log');
  const logFd = fs.openSync(logPath, 'w');

  const child = spawn(
    bin,
    [
      '--instance-name',
      instanceName,
      '--instance-secret',
      secret,
      '--port',
      String(port),
      '--site-proxy-port',
      String(sitePort),
      '--convex-origin',
      url,
      '--convex-site',
      siteUrl,
      'db.sqlite3',
    ],
    {
      cwd: dataDir,
      env: { ...process.env, PATH: backendPathWithNode24(process.env.PATH) },
      stdio: ['ignore', logFd, logFd],
    },
  );
  fs.closeSync(logFd);

  let responderTimer = null;
  let stopped = false;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (responderTimer) clearInterval(responderTimer);
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  };

  try {
    await waitForUrl(`${url}/version`, 30_000, child, logPath);

    const keygen = spawnSync(
      bin,
      ['keygen', 'admin-key', '--instance-name', instanceName, '--instance-secret', secret],
      { encoding: 'utf8' },
    );
    if (keygen.status !== 0) {
      throw new Error(`convex-local-backend keygen failed: ${keygen.stderr}`);
    }
    const adminKey = keygen.stdout.trim();
    const localEnvFile = path.join(workDir, 'local.env');
    fs.writeFileSync(
      localEnvFile,
      `CONVEX_SELF_HOSTED_URL=${url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=${adminKey}\n`,
      { mode: 0o600 },
    );
    const deployEnv = {
      ...process.env,
      PATH: backendPathWithNode24(process.env.PATH),
      CONVEX_SELF_HOSTED_URL: url,
      CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
    };
    delete deployEnv.CONVEX_DEPLOYMENT;
    delete deployEnv.CONVEX_URL;
    delete deployEnv.CONVEX_DEPLOY_KEY;

    const convexBin = path.join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'convex.cmd' : 'convex');
    const cmd = fs.existsSync(convexBin) ? convexBin : 'npx';
    const prefix = cmd === 'npx' ? ['convex'] : [];

    // Pass --env-file pointing to our throwaway local.env so a checkout's .env.local
    // (which sets CONVEX_DEPLOYMENT) never collides with CONVEX_SELF_HOSTED_URL.
    const deploy = spawnSync(cmd, [...prefix, 'deploy', '-y', '--env-file', localEnvFile], {
      cwd: repoRoot,
      env: deployEnv,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    if (deploy.status !== 0) {
      throw new Error(`convex deploy failed:\n${deploy.stderr}\n${deploy.stdout}`);
    }

    // `convex env set` requires package.json with convex in cwd and reads .env.local from cwd,
    // so run it from workDir with a copy of package.json and no .env.local.
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(workDir, 'package.json'));
    for (const [envName, envVal] of [
      ['RUNNER_KEY', key],
      ['PUSH_RELAY', 'off'],
    ]) {
      const r = spawnSync(cmd, [...prefix, 'env', 'set', envName, envVal], {
        cwd: workDir,
        env: deployEnv,
        encoding: 'utf8',
      });
      if (r.status !== 0) {
        throw new Error(`convex env set ${envName} failed: ${r.stderr}\n${r.stdout}`);
      }
    }

    const seed = await seedConvex(url, key, { empty });

    if (serveCommands) {
      const post = makeConvexPost(url);
      let draining = false;
      responderTimer = setInterval(() => {
        if (draining || stopped) return;
        draining = true;
        void drainStoryCommands(post, key, seed.runnerId).catch(() => {}).finally(() => {
          draining = false;
        });
      }, 250);
      responderTimer.unref();
    }

    return { url, port, key, seed, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
