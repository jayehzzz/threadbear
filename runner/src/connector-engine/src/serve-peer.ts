// Tailscale Serve supplies the browser login. Only accept that assertion
// from its end of this TCP connection. The proxy normally runs as root,
// whose file descriptors the runner can't inspect with lsof or /proc/pid.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import { promisify } from 'node:util';
import { win32Helper, winAddress } from '../../win32-helper.ts';

const run = promisify(execFile);

const options = { timeout: 6000, maxBuffer: 8 * 1024 * 1024, env: { LC_ALL: 'C' } };
type Pair = { client: string; clientPort: number; server: string; serverPort: number };

// Serve reuses the connection for many requests. Share a lookup while it
// runs, but let the next request retry after a timeout or missing record.
export function createServeCheck(verify: (socket: Socket) => Promise<boolean>) {
  const checks = new WeakMap<Socket, Promise<boolean>>();
  return async function isServePeer(socket: Socket): Promise<boolean> {
    if (socket.destroyed || socket.readableEnded) return false;
    let check = checks.get(socket);
    if (!check) {
      check = verify(socket).catch(() => false);
      checks.set(socket, check);
    }
    const verified = await check;
    if (!verified && checks.get(socket) === check) checks.delete(socket);
    return verified && !socket.destroyed && !socket.readableEnded;
  };
}

export const isServePeer = createServeCheck(checkServePeer);

export function findSocketTool(exists = existsSync) {
  return ['/usr/bin/ss', '/usr/sbin/ss', '/bin/ss', '/sbin/ss'].find(path => exists(path));
}

async function checkServePeer(socket: Socket): Promise<boolean> {
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (!remoteAddress || !remotePort || !localAddress || !localPort) return false;
  const pair = { client: winAddress(remoteAddress), clientPort: remotePort, server: winAddress(localAddress), serverPort: localPort };
  if (process.platform === 'win32') return (await win32Helper().ask('servePeer', pair)) === 'yes';
  if (process.platform === 'linux') {
    const tool = findSocketTool();
    if (!tool) return false;
    const filter = ['sport', '=', String(remotePort), 'and', 'dport', '=', String(localPort)];
    // Older iproute2 prints the cgroup with extended information.
    const { stdout } = await run(tool, ['-Hnt', '--cgroup', ...filter], options).catch((error) => {
      if (!error.stderr?.includes('--cgroup')) throw error;
      return run(tool, ['-HnteO', ...filter], options);
    });
    return isLinuxServePeer(stdout, pair);
  }
  if (process.platform !== 'darwin') return false;
  const { stdout } = await run('/usr/sbin/netstat', ['-anv', '-p', 'tcp'], options);
  const pid = findMacPeerPid(stdout, pair);
  if (!pid) return false;
  const owner = await run('/bin/ps', ['-ww', '-p', pid, '-o', 'uid=,comm='], options);
  return isMacServeProcess(owner.stdout, process.getuid?.());
}

export function findMacPeerPid(table: string, pair: Pair): string | undefined {
  const matches = table.split('\n').map(line => line.trim().split(/\s+/)).filter(f =>
    (f[0] === 'tcp4' || f[0] === 'tcp6') && f[3] === pair.client + '.' + pair.clientPort &&
    f[4] === pair.server + '.' + pair.serverPort && f[5] === 'ESTABLISHED');
  if (matches.length !== 1) return;
  // macOS added rxbytes and txbytes before the pid and now prints process:pid.
  const header = table.split('\n').find(line => /^Proto\s/.test(line));
  const column = header ? header.replace(/(Local|Foreign) Address/g, '$1').split(/\s+/).findIndex(f => f === 'pid' || f === 'process:pid') : 10;
  if (column !== 8 && column !== 10) return;
  return /^(?:[^:]+:)?([1-9]\d*)$/.exec(matches[0][column])?.[1];
}

export function isMacServeProcess(output: string, owner?: number): boolean {
  const result = /^(\d+)\s+([^\r\n]+)$/.exec(output.trim());
  if (!result) return false;
  const [, uid, file] = result;
  if (Number(uid) === owner && file === '/Applications/Tailscale.app/Contents/PlugIns/IPNExtension.appex/Contents/MacOS/IPNExtension') return true;
  return uid === '0' && (
    /^\/Library\/SystemExtensions\/[\da-f-]+\/io\.tailscale\.ipn\.macsys\.network-extension\.systemextension\/Contents\/MacOS\/io\.tailscale\.ipn\.macsys\.network-extension$/i.test(file) ||
    /^\/(?:opt\/homebrew|usr\/local)\/(?:bin|sbin|opt\/tailscale\/bin|Cellar\/tailscale\/[^/]+\/bin)\/tailscaled$/.test(file)
  );
}

export function isLinuxServePeer(table: string, pair: Pair): boolean {
  const endpoint = (host: string, port: number) => (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
  const matches = table.split('\n').map(line => line.trim().split(/\s+/)).filter(fields =>
    fields[0] === 'ESTAB' && fields[3] === endpoint(pair.client, pair.clientPort) && fields[4] === endpoint(pair.server, pair.serverPort));
  return matches.length === 1 && matches[0].includes('cgroup:/system.slice/tailscaled.service');
}
