import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

// Whether this process is currently running inside a macOS Seatbelt sandbox
// (Codex's, or one the user turned on in their own Claude settings).
// Seatbelt forbids nested sandbox_apply calls, so a ~4 ms probe reliably
// detects it even after a mid-turn switch to Full access whose sandbox only
// opens on the next turn.
export function isInsideMacSandbox(
  platform: NodeJS.Platform = process.platform,
  probe: () => { status: number | null; stderr: string } = probeMacSandbox,
): boolean {
  if (platform !== 'darwin') return false;
  const r = probe();
  return r.status !== null && r.status !== 0 && /sandbox_apply|Operation not permitted/i.test(r.stderr);
}

function probeMacSandbox(): { status: number | null; stderr: string } {
  if (!fs.existsSync('/usr/bin/sandbox-exec') || !fs.existsSync('/usr/bin/true')) return { status: 0, stderr: '' };
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    timeout: 5000,
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
  });
  return { status: r.status, stderr: typeof r.stderr === 'string' ? r.stderr : '' };
}
