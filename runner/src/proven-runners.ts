// Runner builds that have run on Mike's Mac, marked good, for an hour
// (SETTLE_MS): their release trees (update.ts, releaseTreeAt), with when.
// The release publisher (upstream.ts, runnerProven) tags a commit whose
// runner is one of these even when what runs now has just restarted, as
// main lands all day and the runner restarts onto most landings; waiting
// for both to sit still an hour held releases to the small hours (29 Nov
// to 1 Dec 2026 none went out at all).
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './fsutil.ts';

// About a week of a busy main's runner builds.
export const MAX_PROVEN = 300;

export function provenPath(home: string): string {
  return path.join(home, 'runner', 'proven-runner-trees.json');
}

export function readProven(home: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(provenPath(home), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

// Notes `tree` as proven at `at`, keeping the newest MAX_PROVEN.
export function noteProven(home: string, tree: string, at: Date): void {
  const all = readProven(home);
  // A tree that's back (a revert) and ran again is as new as today's, so
  // trimming doesn't drop it first (OpenCode's review).
  const when = at.toISOString();
  if (all[tree] && all[tree] >= when) return;
  all[tree] = when;
  const kept = Object.entries(all).sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_PROVEN);
  fs.mkdirSync(path.dirname(provenPath(home)), { recursive: true });
  atomicWriteFileSync(provenPath(home), JSON.stringify(Object.fromEntries(kept), null, 1) + '\n');
}

// Takes `tree` back: its runner had an uncaught error after all.
export function forgetProven(home: string, tree: string): void {
  const all = readProven(home);
  if (!all[tree]) return;
  delete all[tree];
  atomicWriteFileSync(provenPath(home), JSON.stringify(all, null, 1) + '\n');
}
