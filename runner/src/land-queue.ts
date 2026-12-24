// The landing queue behind `tb land` (docs/thread-worktrees.md, "Landing
// together"). On 12 Nov a dozen threads finished at once, and with each
// landing holding the repo's lock through its own 5 to 9 minute check,
// several waited over 40 minutes and two were killed by their agents' time
// limits still in the line. Now a landing that has to wait leaves an entry
// here first, and whichever landing holds the lock next checks everything
// queued ahead of it together with its own, in one check, and lands the lot.
//
// This file is only the entries on disk: one JSON file each in
// `<git common dir>/threadbear-land-queue/`, written whole (to a temp file,
// then renamed) so a reader never sees half of one. The owner writes its
// entry before waiting for the lock and removes it when it's done; the
// lock's holder writes the result into it. worktrees.ts does the git.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CARRY_MS,
  STALE_ENTRY_LOCK_MS,
  classifyLandEntry,
  type QueueEntry,
} from './land-machine.ts';

export { CARRY_MS, type QueueEntry };

// Where each check leaves its line (worktrees.ts, logCheckTimes), beside the
// landing lock in the repo's common git directory. The runner's updater
// reads it too, to leave out checks a landing has already passed (update.ts,
// landChecked).
export const LAND_TIMES_FILE = 'threadbear-land-times.log';

// A landing whose tb has gone that the holders still land: it was in a
// check, hasn't landed, been refused or set aside, hasn't hit the failed-group
// cap, and hasn't outlived CARRY_MS.
export const isCarried = (e: QueueEntry, now = Date.now()): boolean =>
  classifyLandEntry(e, { ownerAlive: false, inRunning: false, now }).kind === 'carried';

// A fix that goes first in every group check and outside the limit, on
// this main: one not yet shown to be just another landing (ordinaryAt).
export const ridesFree = (e: Pick<QueueEntry, 'fix' | 'ordinaryAt'>, main: string): boolean => !!e.fix && e.ordinaryAt !== main;

export const queueDir = (common: string): string => path.join(common, 'threadbear-land-queue');
const runningFile = (common: string): string => path.join(common, 'threadbear-land-running.json');

function writeWhole(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function newQueueEntryId(): string {
  return `${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
}

export function joinQueue(common: string, e: Omit<QueueEntry, 'id' | 'pid' | 'at'> & { id?: string }): QueueEntry {
  const dir = queueDir(common);
  fs.mkdirSync(dir, { recursive: true });
  const { id, ...rest } = e;
  const entry: QueueEntry = { id: id ?? newQueueEntryId(), pid: process.pid, at: Date.now(), ...rest };
  writeWhole(path.join(dir, `${entry.id}.json`), entry);
  return entry;
}

export function readEntry(common: string, id: string): QueueEntry | undefined {
  return readJson<QueueEntry>(path.join(queueDir(common), `${id}.json`));
}

export function writeEntry(common: string, e: QueueEntry): void {
  // Only an entry that's still there: its owner may have given up.
  if (fs.existsSync(path.join(queueDir(common), `${e.id}.json`))) writeWhole(path.join(queueDir(common), `${e.id}.json`), e);
}

export function leaveQueue(common: string, id: string): void {
  fs.rmSync(path.join(queueDir(common), `${id}.json`), { force: true });
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Removes old orphaned `.lock` files left behind by crashed or killed tbs
// whose `.json` entry is already gone.
function pruneStaleEntryLocks(dir: string, activeIds: Set<string>, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.lock'));
  } catch {
    return;
  }
  for (const n of names) {
    const id = n.slice(0, -'.lock'.length);
    if (activeIds.has(id)) continue;
    const file = path.join(dir, n);
    try {
      if (now - fs.statSync(file).mtimeMs >= STALE_ENTRY_LOCK_MS) fs.rmSync(file, { force: true });
    } catch {
      // Gone or unreadable.
    }
  }
}

// Everyone waiting, first come first, without results yet. Each entry is
// classified through `classifyLandEntry` (land-machine.ts): dead entries
// that were never in a check, expired past CARRY_MS, hit CARRIED_MAX_FAILS,
// were set aside, or were superseded by a live entry on the same branch
// (while not actively in `running.json`) are removed.
export function waiting(common: string, now = Date.now(), opts?: { dropSuperseded?: boolean }): QueueEntry[] {
  const dir = queueDir(common);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const parsed: { entry: QueueEntry; ownerAlive: boolean }[] = [];
  const activeIds = new Set<string>();
  const liveBranches = new Set<string>();
  for (const n of names) {
    const e = readJson<QueueEntry>(path.join(dir, n));
    if (!e || typeof e.pid !== 'number') continue;
    activeIds.add(e.id);
    const ownerAlive = isPidAlive(e.pid);
    parsed.push({ entry: e, ownerAlive });
    if (ownerAlive && !e.result && !e.refused) liveBranches.add(e.branch);
  }
  const runningEntries = new Set(readRunning(common)?.entries ?? []);
  const dropSuperseded = opts?.dropSuperseded !== false;
  const found: QueueEntry[] = [];
  for (const { entry, ownerAlive } of parsed) {
    const state = classifyLandEntry(entry, {
      ownerAlive,
      inRunning: runningEntries.has(entry.id),
      liveBranchExists: dropSuperseded && !ownerAlive && liveBranches.has(entry.branch),
      now,
    });
    if (state.kind === 'dropped') {
      leaveQueue(common, entry.id);
      activeIds.delete(entry.id);
      continue;
    }
    if (state.kind === 'landed' || state.kind === 'refused') continue;
    found.push(entry);
  }
  pruneStaleEntryLocks(dir, activeIds, now);
  return found.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

// What the lock's holder is checking, for the waiting line.
export type Running = {
  startedAt: number;
  branches: string[];
  // Optional so a tb waiting on an older holder can still read its status.
  pid?: number;
  entries?: string[];
  // Set while the holder is waiting for check hosts to come back online.
  waitingHosts?: { attempt: number; retryAt: number };
};

export function setRunning(common: string, r: Running | undefined): void {
  try {
    if (r) writeWhole(runningFile(common), r);
    else fs.rmSync(runningFile(common), { force: true });
  } catch {
    // Only the waiting line reads it.
  }
}

export function readRunning(common: string): Running | undefined {
  const running = readJson<Running>(runningFile(common));
  return running?.pid !== undefined && !isPidAlive(running.pid) ? undefined : running;
}

// How long a passing check usually takes here: the median of the last 20
// in the times log, or undefined before there are any.
export function typicalCheckSeconds(timesFile: string): number | undefined {
  let text: string;
  try {
    text = fs.readFileSync(timesFile, 'utf8');
  } catch {
    return undefined;
  }
  const secs: number[] = [];
  for (const line of text.trimEnd().split('\n').slice(-200)) {
    try {
      const e = JSON.parse(line) as { ok?: boolean; dryRun?: boolean; seconds?: number };
      if (e.ok && !e.dryRun && typeof e.seconds === 'number') secs.push(e.seconds);
    } catch {
      // A line cut short.
    }
  }
  const last = secs.slice(-20).sort((a, b) => a - b);
  return last.length ? last[Math.floor(last.length / 2)] : undefined;
}

// Why this commit isn't checked again: its own whole check already failed at
// a step on the same main, so nothing it checks has changed. On
// 22 Dec 2026 a `tb land || tb land` checked one twice, 14 minutes with two
// landings behind it; of the 20 such repeats since 4 December none passed.
// Only what's sure to be the commit's own: never a group's check, a run of
// what failed alone, a host that was away or full (68, 69), or a check that
// was stopped, which says nothing about it. The newest check counts, so a
// pass since clears it.
const NO_HOST_EXITS = new Set([68, 69]);
export function failedBefore(timesFile: string, { commit, base }: { commit: string; base: string }, check: string | undefined, now = Date.now()): string | undefined {
  if (!check) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(timesFile, 'utf8');
  } catch {
    return undefined;
  }
  type Row = { at?: string; commit?: string; ok?: boolean; exit?: number | null; failedClean?: boolean; base?: string; alone?: boolean; together?: string[]; check?: string; steps?: { name?: string; status?: string; why?: string }[] };
  let last: Row | undefined;
  for (const line of text.split('\n')) {
    if (!line.includes(commit)) continue;
    try {
      const e = JSON.parse(line) as Row;
      if (e.commit === commit && e.check === check && typeof e.ok === 'boolean' && !e.alone && !e.together?.length) last = e;
    } catch {
      // A line cut short.
    }
  }
  if (!last || last.ok || !last.failedClean || last.base !== base || typeof last.exit !== 'number' || last.exit >= 128 || NO_HOST_EXITS.has(last.exit)) return undefined;
  const failed = (last.steps ?? []).filter((s) => s.status === 'FAIL' && s.name);
  if (!failed.length) return undefined;
  const ago = Math.round((now - Date.parse(last.at ?? '')) / 1000);
  const when = Number.isFinite(ago) && ago >= 0 ? (ago < 5400 ? `${minutes(ago)} ago` : `${Math.round(ago / 3600)} hours ago`) : 'before';
  return `${commit.slice(0, 9)} already failed this check ${when} (${[...new Set(failed.map((s) => s.name))].join(', ')}), and neither it nor main has changed since, so it isn't checked again and nothing landed. Fix it, commit, and run tb land again. If the failure wasn't the branch's own (a flaky test, a machine in trouble), run tb land --again.`;
}

const minutes = (s: number): string => (s < 60 ? 'under a minute' : s < 90 ? '1 min' : `${Math.round(s / 60)} min`);

// Where a waiting landing is in the line, and roughly how long it has.
// Entries stay in the queue during their group check. Those have only the
// rest of this check to go; the others wait for this check and one more.
// One with no entry (a branch with a merge on it, a dry run) says when it
// started waiting instead. The lock is first come first served (lockf -k),
// so whoever joins after it isn't ahead of it, and it's never in a group:
// those ahead share a check, then it has its own. On 23 Dec 2026 every later
// landing was counted as ahead of one, so it looked passed over; it was next.
export function waitingLine(common: string, timesFile: string, waiter: QueueEntry | { waitingSince: number }, now = Date.now()): string {
  const me = 'waitingSince' in waiter ? undefined : waiter;
  // The holder writes the result on disk. The waiting tb still has its
  // original entry and may not get the lock until another check finishes.
  if (me && (readEntry(common, me.id)?.result || me.result)) {
    return ': already landed with its group; waiting for the landing lock to finish up.';
  }
  const running = readRunning(common);
  // A new tb can join on the same branch after its old one was killed.
  // The old entry's commit may be in the check, but the new one's isn't.
  const checking = (e: QueueEntry): boolean => !!running && (running.entries
    ? running.entries.includes(e.id) : running.branches.includes(e.branch));
  const all = waiting(common).filter((e) => !checking(e));
  const isAhead = (e: QueueEntry): boolean => ('waitingSince' in waiter
    ? e.at < waiter.waitingSince
    : e.id !== waiter.id && (e.at < waiter.at || (e.at === waiter.at && e.id < waiter.id)));
  const ahead = all.filter(isAhead).length;
  const turn = me
    ? (ahead ? `${ahead} more waiting ahead of this one, all checked together with it next` : 'this one is checked next')
    : (ahead ? `${ahead} more waiting ahead of this one, then it's checked by itself` : 'this one is checked next, by itself');
  const typical = typicalCheckSeconds(timesFile);
  const parts: string[] = [];
  if (me && readEntry(common, me.id)?.alone) parts.push('set aside to be checked by itself, as a group check failed with it');
  if (running) {
    if (running.waitingHosts) {
      const waitSecs = Math.max(0, Math.round((running.waitingHosts.retryAt - now) / 1000));
      parts.push(`waiting for check hosts to come back online (retry #${running.waitingHosts.attempt}${waitSecs > 0 ? `, next try in ${waitSecs}s` : ''})`);
      if (ahead) parts.push(`${ahead} more waiting ahead of this one`);
      return `: ${parts.join('; ')}.`;
    }
    const ago = Math.max(0, Math.round((now - running.startedAt) / 1000));
    if (me && checking(me)) {
      const peers = running.branches.length - 1;
      const withOthers = peers ? ` with ${peers} other landing${peers === 1 ? '' : 's'}` : '';
      let estimate = '';
      if (typical !== undefined) {
        const left = ago >= typical ? 'longer than usual' : `so roughly ${minutes(Math.max(60, typical - ago))} to go`;
        estimate = `, ${left} (a check takes about ${minutes(typical)} here)`;
      }
      return `: this landing is being checked${withOthers}; the check has been running ${minutes(ago)}${estimate}.`;
    }
    const what = running.branches.length > 1 ? `${running.branches[0]} and ${running.branches.length - 1} more` : running.branches[0] ?? 'another landing';
    parts.push(`the check for ${what} has been running ${minutes(ago)}`);
    if (typical !== undefined) {
      const left = Math.max(60, typical - ago) + typical + (!me && ahead ? typical : 0);
      parts.push(`${turn}, so roughly ${minutes(left)} to go (a check takes about ${minutes(typical)} here)`);
    } else if (ahead) {
      parts.push(turn);
    }
  } else if (ahead) {
    parts.push(turn);
  }
  return parts.length ? `: ${parts.join('; ')}.` : '...';
}
