// Bind one personal runner to its Fly Machine. See docs/cloud-runner.md.
// Run only on the trusted provisioning host, with flyctl and Convex signed in.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { machineUrl, matchesMachine, readGrant, type CloudTarget } from '../../convex/cloudControl.ts';

const defaultSeconds = 14 * 86_400;
type Revision = { expiresAt: number; revision?: string };
type Enrollment = {
  url: string; keyId: string | null; configured: boolean;
  current: (Omit<CloudTarget, 'disk' | 'url'> & Revision) | null;
};

export function limitsFor(machineId: string, now: number, seconds: number) {
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > defaultSeconds) throw Error('Choose a lifetime between one minute and 14 days.');
  const start = Math.floor(now / 1000);
  return [
    { type: 'Machines', body: { machines: { [machineId]: 'rC' } } },
    { type: 'ValidityWindow', body: { not_before: start - 30, not_after: start + seconds } },
  ];
}

// flyctl prints one set of caveats per token, including the parent
// discharges. A later limit on the child cannot extend any of these.
export function grantDeadline(tokens: unknown, machineId: string, requested: number): number {
  const invalid = () => Error('flyctl could not verify the machine grant and its deadline.');
  if (!Array.isArray(tokens)) throw invalid();
  let scoped = false;
  let bounded = false;
  let until = requested;
  for (const token of tokens) {
    if (!Array.isArray(token?.caveats)) throw invalid();
    for (const { type, body } of token.caveats) {
      if (type === 'Machines' && body?.machines?.[machineId] === 'rC' && Object.keys(body.machines).length === 1) scoped = true;
      if (type !== 'ValidityWindow') continue;
      if (!Number.isSafeInteger(body?.not_after)) throw invalid();
      if (body.not_after === requested) bounded = true;
      until = Math.min(until, body.not_after);
    }
  }
  if (!scoped || !bounded) throw invalid();
  return until * 1000;
}

// The watch stops if another operator has changed or removed the enrollment.
export function renewal(target: CloudTarget, info: Enrollment, now: number, seconds: number, expected?: Revision | null, writing?: Revision): number {
  const c = info.current;
  // A timeout can come after Convex committed this exact write.
  const same = (r: Revision | null | undefined) => r !== undefined && r?.expiresAt === c?.expiresAt && r?.revision === c?.revision;
  if (target.url !== info.url || !info.keyId || target.keyId !== info.keyId
    || (info.configured && !c) || (expected !== undefined && !same(expected) && !same(writing))
    || (c && (c.app !== target.app || c.runnerId !== target.runnerId || c.keyId !== target.keyId || c.machineId !== target.machineId || c.volumeId !== target.volumeId))) {
    throw Error('Check the deployment, runner key and existing cloud runner. Leaving access unchanged.');
  }
  return c ? Math.max(0, c.expiresAt - seconds * 500 - now) : 0;
}

export function deploymentOf(url: string): string {
  const name = /^https:\/\/([a-z0-9-]+)(?:\.[a-z0-9-]+)?\.convex\.cloud$/.exec(url)?.[1];
  if (!name || ['prod', 'dev', 'local'].includes(name)) throw Error('Expected the full Convex deployment URL.');
  return name;
}

export class Offline extends Error {}

export async function retryOffline<T>(check: () => Promise<T>, pause: (ms: number) => Promise<void>): Promise<T> {
  let delay = 5_000;
  for (;;) {
    try {
      return await check();
    } catch (e) {
      if (!(e instanceof Offline)) throw e;
      await pause(delay);
      delay = Math.min(delay * 2, 300_000);
    }
  }
}

function cli(program: string, args: string[], env: NodeJS.ProcessEnv, input?: string): string {
  const r = spawnSync(program, args, { input, env, encoding: 'utf8', timeout: 45_000, stdio: ['pipe', 'pipe', 'pipe'] });
  // A failed CLI can echo its input. Do not forward its output or exception.
  if (r.status !== 0 && (r.error?.message.includes('ETIMEDOUT') || /fetch failed|timed out|network error|ECONN|EAI_AGAIN|ENOTFOUND|429|5[0-9][0-9] Server Error/i.test(r.stderr ?? ''))) throw new Offline('Network connection lost.');
  if (r.status !== 0) throw Error(program === 'flyctl' ? 'flyctl could not scope the grant. Check the app token and flyctl.' : 'Convex CLI failed. Check the selected deployment and login.');
  return r.stdout.trim();
}

async function main() {
  const [app, runnerId, machineId, volumeId, url, ...options] = process.argv.slice(2);
  const deployment = deploymentOf(url);
  const watch = options.includes('--watch');
  const ttl = options.find((s) => /^--seconds=\d+$/.test(s));
  if (options.some((s) => s !== '--watch' && s !== ttl)) {
    throw Error('Expected app, runner id, machine id, volume id and Convex URL, then optional --watch and --seconds=N.');
  }
  const seconds = ttl ? Number(ttl.slice('--seconds='.length)) : defaultSeconds;
  const { FLY_API_TOKEN, ...env } = process.env;
  if (!FLY_API_TOKEN) throw Error('Set FLY_API_TOKEN to a dedicated app token on the provisioning computer.');
  const executable = fileURLToPath(new URL('../../node_modules/convex/bin/main.js', import.meta.url));
  const convex = (args: string[], input?: string) => cli(process.execPath, [executable, ...args, '--deployment', deployment], env, input);
  const read = (): Enrollment => JSON.parse(convex(['run', 'cloudRunner:enrollment', JSON.stringify({ runnerId })]));
  const disk = 'tb_' + createHash('sha256').update(JSON.stringify([app, runnerId, url])).digest('hex').slice(0, 20);
  let target: CloudTarget | undefined;
  let expected: Revision | null | undefined;
  let writing: Revision | undefined;
  const check = async () => {
    const info = read();
    target ??= { app, runnerId, machineId, volumeId, url, disk, keyId: info.keyId ?? '' };
    const now = Date.now();
    const limits = limitsFor(machineId, now, seconds);
    const dueIn = renewal(target, info, now, seconds, expected, writing);
    expected = info.current;
    writing = undefined;
    if (!dueIn) {
      const token = cli('flyctl', ['tokens', 'attenuate'], { FLY_API_TOKEN, PATH: env.PATH, HOME: env.HOME }, JSON.stringify(limits));
      const requested = Math.floor(now / 1000) + seconds;
      const metadata = cli('flyctl', ['tokens', 'debug'], { FLY_API_TOKEN: token, PATH: env.PATH, HOME: env.HOME });
      let expiresAt: number;
      try {
        expiresAt = grantDeadline(JSON.parse(metadata), machineId, requested);
      } catch {
        throw Error('Could not verify the scoped permission with flyctl.');
      }
      if (expiresAt - Date.now() < 30_000 || (info.current && expiresAt <= info.current.expiresAt)) {
        throw Error('The app token cannot extend this grant. Renew it on the provisioning computer.');
      }
      const next = { expiresAt, revision: randomUUID() };
      const raw = JSON.stringify({ ...target, token, ...next });
      if (!readGrant(raw, url) || token === FLY_API_TOKEN || token === 'FlyV1 ' + FLY_API_TOKEN) throw Error('Invalid machine grant or target.');
      const r = await fetch(machineUrl(target), { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (!r || r.status === 429 || r.status >= 500) throw new Offline('Fly is unavailable.');
      if (!r.ok || !matchesMachine(target, await r.json())) throw Error('Check the private machine, volume and deployment. Leaving access unchanged.');
      const latest = read();
      renewal(target, latest, Date.now(), seconds, expected);
      writing = next;
      convex(['env', 'set', 'CLOUD_RUNNER_FLY'], raw);
      expected = next;
      writing = undefined;
    }
    if (!expected) throw Error('Could not verify enrollment.');
    const ms = renewal(target, read(), Date.now(), seconds, expected);
    console.log(runnerId, 'machine grant expires by', new Date(expected.expiresAt).toISOString());
    if (watch && !ms) throw Error('The app token expires before the next renewal. Use a longer-lived parent or reduce --seconds.');
    return ms;
  };
  if (!watch) return await check();
  for (;;) {
    const ms = await retryOffline(check, async (delay) => {
      console.warn('Renewal is offline. Trying again in', delay / 1000, 'seconds.');
      await wait(delay);
    });
    await wait(Math.max(1000, ms));
  }
}

if (import.meta.main) await main();
