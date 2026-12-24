// Making and deleting a personal cloud runner on Fly (docs/cloud-runner.md):
// one machine and one encrypted disk in an app with nothing else in it.
// Each looks at what's there first, so doing either again is safe. No
// Convex imports: cloudHost.ts's actions run these.
import { crashPolicy, matchesMachine, type CloudTarget } from './cloudControl';

const image = 'node:24-bookworm@sha256:2d5b39aa633d9bf2eab1c6fcff0d76f19f9780a26a51b2619f7c7c65abbacb3d';
export const CALL_MS = 20_000;

// All a machine is made with: put the release on the disk, then hand over to
// its own runner/scripts/fly-runner.sh, which can change with each release.
const boot = `set -euo pipefail
umask 077
mountpoint -q /data || { echo "Missing persistent disk"; exit 1; }
if [[ $EUID == 0 ]]; then
  chown node:node /data
  exec setpriv --reuid=node --regid=node --init-groups bash "$0"
fi
export HOME=/data
release="/data/release-$RUNNER_COMMIT"
if [[ ! -d "$release" ]]; then
  rm -rf /data/install.*
  staging=$(mktemp -d /data/install.XXXXXX)
  trap 'rm -rf -- "$staging"' EXIT
  curl -fsSL --retry 2 --max-time 120 "https://codeload.github.com/mikecann/threadbear/tar.gz/$RUNNER_COMMIT" |
    tar -xz --strip-components=1 -C "$staging"
  (cd "$staging/runner" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  mv "$staging" "$release"
  trap - EXIT
fi
exec bash "$release/runner/scripts/fly-runner.sh"
`;

export type HostSpec = { app: string; region: string; runnerId: string; url: string; commit: string; disk: string };
type Volume = { id: string; name: string; state: string; encrypted: boolean };
type Machine = { id: string; state: string; config?: { metadata?: Record<string, string>; mounts?: { volume: string }[] } };

/** Fly said no, by its status alone: its own words can quote what it was sent. */
export class FlyRefusal extends Error {
  // Asking again could go differently.
  passing: boolean;
  // It's the app's key Fly won't take.
  key: boolean;
  constructor(message: string, why: { passing?: boolean; key?: boolean } = {}) {
    super(message);
    this.passing = why.passing ?? false;
    this.key = why.key ?? false;
  }
}

function refusal(status: number): FlyRefusal {
  if (status === 401 || status === 403) return new FlyRefusal('Fly no longer accepts the key for this app. Connect Fly again.', { key: true });
  if (status === 402) return new FlyRefusal('Fly needs a way to pay for that organization.');
  // 404 for something being made: the app is so new that this part of Fly hasn't heard of it.
  return new FlyRefusal(`Fly answered ${status}.`, { passing: [404, 408, 409, 412, 429].includes(status) || status >= 500 });
}

const notAlone = () => new FlyRefusal("Its Fly app has something else in it, so it wasn't used.");

async function ask<T>(s: { app: string }, token: string, method: string, path: string, request: typeof fetch, body?: object): Promise<T | null> {
  const r = await request(`https://api.machines.dev/v1/apps/${s.app}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(CALL_MS),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw refusal(r.status);
  return (await r.json().catch(() => ({}))) as T;
}

const LIVE = (m: { state: string }) => m.state !== 'destroyed' && m.state !== 'destroying';
const KEPT = (v: { state: string }) => !['destroyed', 'destroying', 'pending_destroy', 'scheduling_destroy'].includes(v.state);

export async function provision(s: HostSpec, token: string, bootToken: string, request: typeof fetch = fetch): Promise<{ machineId: string }> {
  const listed = await ask<Machine[]>(s, token, 'GET', '/machines', request);
  const disks = await ask<Volume[]>(s, token, 'GET', '/volumes', request);
  // Not the same as an empty list: a disk could be there, so none is made until Fly knows the app.
  if (!listed || !disks) throw refusal(404);
  const machines = listed.filter(LIVE);
  const volumes = disks.filter(KEPT);
  if (machines.length > 1 || (machines.length && !volumes.length) || volumes.some((v) => v.name !== s.disk || !v.encrypted)) throw notAlone();
  const volume = volumes.find((v) => v.id === machines[0]?.config?.mounts?.[0]?.volume) ?? volumes[0] ?? await ask<Volume>(s, token, 'POST', '/volumes', request, { name: s.disk, region: s.region, size_gb: 10, encrypted: true, auto_backup_enabled: false });
  // No id: an answer cut short, so it's looked for next time.
  if (!volume?.id) throw refusal(404);
  const target: Omit<CloudTarget, 'machineId'> = { app: s.app, runnerId: s.runnerId, url: s.url, disk: s.disk, keyId: '' };
  if (machines[0]) {
    if (!matchesMachine({ ...target, machineId: machines[0].id }, machines[0])) throw notAlone();
    await dropSpares(s, token, volume.id, request);
    return { machineId: machines[0].id };
  }
  const made = await ask<Machine>(s, token, 'POST', '/machines', request, {
    name: s.runnerId, region: s.region,
    config: {
      image, guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 2048 },
      metadata: { tb_runner: s.disk },
      mounts: [{ volume: volume.id, path: '/data' }],
      files: [{ guest_path: '/boot-runner.sh', raw_value: btoa(boot) }],
      // The boot token is worth nothing once the runner has checked in.
      env: { RUNNER_ID: s.runnerId, SYNC_URL: s.url, RUNNER_COMMIT: s.commit, RUNNER_BOOT_TOKEN: bootToken, THREADBEAR_SENTRY: 'off' },
      init: { cmd: ['bash', '/boot-runner.sh'] },
      // A crash after a take has no pending command to wake the runner.
      restart: crashPolicy, auto_destroy: false, services: [],
    },
  });
  if (!made?.id) throw refusal(404);
  await dropSpares(s, token, volume.id, request);
  return { machineId: made.id };
}

// A disk whose making got lost, and wasn't listed yet when the next was
// asked for. If it can't look now, the try is had again: nothing would come
// back to it later, and it's billed.
async function dropSpares(s: HostSpec, token: string, used: string, request: typeof fetch): Promise<void> {
  const volumes = await ask<Volume[]>(s, token, 'GET', '/volumes', request);
  if (!volumes) throw refusal(404);
  for (const v of volumes.filter((x) => KEPT(x) && x.name === s.disk && x.id !== used)) await ask(s, token, 'DELETE', `/volumes/${encodeURIComponent(v.id)}`, request);
}

/**
 * Deletes its machine and disk, then the app. True once the app itself has
 * gone, as a disk Fly was still making when it was last listed goes with
 * it. An app with something else in it is left: then it's true once neither
 * is listed.
 */
export async function destroy(s: { app: string; disk: string }, token: string, request: typeof fetch = fetch): Promise<boolean> {
  const gone = async () => (await ask(s, token, 'GET', '', request)) === null;
  if (await gone()) return true;
  const machines = await ask<Machine[]>(s, token, 'GET', '/machines', request);
  const volumes = await ask<Volume[]>(s, token, 'GET', '/volumes', request);
  if (!machines || !volumes) return false;
  const live = machines.filter(LIVE);
  const kept = volumes.filter(KEPT);
  const ours = live.filter((m) => m.config?.metadata?.tb_runner === s.disk);
  const disks = kept.filter((v) => v.name === s.disk);
  for (const m of ours) await ask(s, token, 'DELETE', `/machines/${encodeURIComponent(m.id)}?force=true`, request);
  for (const v of disks) await ask(s, token, 'DELETE', `/volumes/${encodeURIComponent(v.id)}`, request);
  if (ours.length || disks.length) return false;
  if (live.length || kept.length) return true;
  // Fly only says it will: it's gone when it says there's no such app.
  await ask(s, token, 'DELETE', '', request);
  try {
    return await gone();
  } catch (e) {
    // For a few seconds after, Fly turns the app's own key away instead. That isn't a dead key.
    if (e instanceof FlyRefusal && e.key) return false;
    throw e;
  }
}
