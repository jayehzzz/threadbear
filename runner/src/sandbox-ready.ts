import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

// Whether Claude's native shell sandbox can run on this machine. macOS has
// sandbox-exec built in. Linux needs bubblewrap able to make a user
// namespace (Ubuntu 24.04's AppArmor default refuses it) and socat. Asked
// once per runner process; a fixed path list, not a PATH search.
let linux: { ok: true } | { ok: false; why: string } | undefined;

function find(name: string): string | undefined {
  return ['/usr/bin', '/bin', '/usr/local/bin'].map((d) => `${d}/${name}`).find((p) => fs.existsSync(p));
}

export function nativeSandboxProblem(platform: NodeJS.Platform = process.platform, probe: () => { ok: true } | { ok: false; why: string } = probeLinux): string | undefined {
  if (platform !== 'linux') return undefined;
  linux ??= probe();
  return linux.ok ? undefined : linux.why;
}

export function resetSandboxProbe(): void { linux = undefined; }

function probeLinux(): { ok: true } | { ok: false; why: string } {
  const bwrap = find('bwrap');
  if (!bwrap) return { ok: false, why: 'bubblewrap (bwrap) is not installed' };
  if (!find('socat')) return { ok: false, why: 'socat is not installed' };
  const yes = find('true');
  if (!yes) return { ok: false, why: 'true(1) is missing, so the sandbox could not be tried' };
  const r = spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', yes], { timeout: 5000, stdio: 'ignore' });
  if (r.status !== 0) return { ok: false, why: 'bubblewrap cannot create a sandbox here (unprivileged user namespaces are blocked)' };
  return { ok: true };
}
