// One normal runner per dedicated Fly app. See docs/cloud-runner.md.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crashPolicy, restartsAfterCrash } from '../../convex/cloudControl.ts';

const image = 'node:24-bookworm@sha256:2d5b39aa633d9bf2eab1c6fcff0d76f19f9780a26a51b2619f7c7c65abbacb3d';
type Spec = { app: string; region: string; runnerId: string; url: string; commit: string };
type Api = (path: string, body?: object) => Promise<unknown>;
type Volume = { id: string; name: string; region: string; state: string; encrypted: boolean; attached_machine_id?: string };
type Machine = {
  id: string; name: string; state: string;
  config: { metadata?: Record<string, string>; services?: unknown[]; mounts?: { volume: string; path: string }[]; restart?: { policy: string; max_retries?: number } };
};

export async function provisionRunner({ app, region, runnerId, url, commit }: Spec, api: Api) {
  if (!/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(app) || !/^[a-z0-9]{3}$/.test(region)
    || !/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(runnerId) || runnerId === 'any'
    || !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)?\.convex\.cloud$/.test(url)
    || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Expected app, region, runner id, Convex cloud URL and full commit SHA');

  const script = readFileSync(new URL('./fly-runner.sh', import.meta.url));
  const disk = 'tb_' + createHash('sha256').update(JSON.stringify([app, runnerId, url])).digest('hex').slice(0, 20);
  const [machines, volumes] = await Promise.all([api('machines'), api('volumes')]) as [Machine[], Volume[]];
  if (machines.length > 1 || volumes.length > 1) throw Error('Use a dedicated Fly app. Check for extra disks and machines.');
  const machine = machines[0];
  const volume = volumes[0];
  if (volume && (volume.name !== disk || volume.region !== region || !volume.encrypted || volume.state !== 'created')) {
    throw Error('Existing disk does not match or is not ready. Check Fly volumes.');
  }
  if (machine) {
    const { metadata, services, mounts, restart } = machine.config;
    if (!volume || machine.name !== runnerId || metadata?.tb_runner !== disk || metadata.tb_commit !== commit
      || !restartsAfterCrash(restart)
      || services?.length || mounts?.length !== 1 || mounts[0].volume !== volume.id || mounts[0].path !== '/data') {
      throw Error('Existing machine does not match. Leaving it unchanged.');
    }
    // Repeating setup must not wake a sleeping runner.
    return { machineId: machine.id, volumeId: volume.id, state: machine.state };
  }
  if (volume?.attached_machine_id) throw Error('Existing disk is already in use');
  const storage = volume ?? await api('volumes', {
    name: disk, region, size_gb: 3, encrypted: true, auto_backup_enabled: false,
  }) as Volume;
  const created = await api('machines', {
    name: runnerId, region,
    config: {
      image, guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 2048 },
      metadata: { tb_runner: disk, tb_commit: commit },
      mounts: [{ volume: storage.id, path: '/data' }],
      files: [{ guest_path: '/boot-runner.sh', raw_value: script.toString('base64') }],
      env: { RUNNER_ID: runnerId, SYNC_URL: url, RUNNER_COMMIT: commit, THREADBEAR_SENTRY: 'off', THREADBEAR_CLI_UPDATES: 'off' },
      init: { cmd: ['bash', '/boot-runner.sh'] },
      // A crash after a take has no pending command to wake the runner.
      restart: crashPolicy, auto_destroy: false, services: [],
    },
  }) as Machine;
  return { machineId: created.id, volumeId: storage.id, state: created.state };
}

if (import.meta.main) {
  const [app = '', region = '', runnerId = '', url = '', commit = ''] = process.argv.slice(2);
  const token = process.env.FLY_API_TOKEN;
  if (!token) throw Error('Set FLY_API_TOKEN for the dedicated app');
  const api: Api = async (path, body) => {
    const method = body ? 'POST' : 'GET';
    const response = await fetch(`https://api.machines.dev/v1/apps/${app}/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw Error(`Fly ${method} ${path} returned ${response.status}. Check machines and volumes before retrying.`);
    return response.json();
  };
  console.log(await provisionRunner({ app, region, runnerId, url, commit }, api));
}
