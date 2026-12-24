// A worktree per thread (docs/thread-worktrees.md): a repo whose patch has
// `worktree` gives each new thread a git worktree and branch of its own,
// made from main, and `tb land` puts the branch on main once its check
// passes. This file is the git side: making one, landing one and cleaning
// one up. The runner (runner.ts) decides when, and says what happened in
// the thread; tb (cli.ts) runs land.
//
// Everything here runs real git. Nothing ever pushes.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
// The checks a teardown runs on (worktreeFolderNow) read through patch
// trust's own node:fs, which a patch can't change (trusted-fs.ts).
import tfs, { digestOf } from './trusted-fs.ts';
import os from 'node:os';
import path from 'node:path';
import { realPath } from './platform.ts';
import { plainShell } from './system-tools.ts';
import type { WorktreePatch } from './patches.ts';
import { inBackground } from './background.ts';
import { mainCheckoutOf as linkedMainCheckout } from './patch-trust.ts';
import { dotDirOf } from './worktree-json.ts';
import { untrustedGit, verifyGitObjects } from './safe-git.ts';
import { isHeldUnvouched, recordLandedMain } from './main-vouch.ts';
import { carryAcross, formatChanges, crossings, mergeAcross, remakeOwn, touchesFormatted, TreeFormatter, type FormatCommit } from './format-replay.ts';
import { fingerprintFromFiles, folderEntries } from './patch-repos.ts';
import { EXPOSURE_SLACK_MS, exposure } from './patch-exposure.ts';
import { LAND_TIMES_FILE, failedBefore, isCarried, isPidAlive, joinQueue, leaveQueue, newQueueEntryId, queueDir, readEntry, readRunning, ridesFree, setRunning, typicalCheckSeconds, waiting, waitingLine, writeEntry, type QueueEntry } from './land-queue.ts';
import {
  CHECK_MAX_MS,
  CHECK_WALL_MAX_MS,
  MAX_CHECK_ROUNDS,
  OFFLINE_RETRY_DELAYS_MS,
  OFFLINE_RETRY_MAX_MS,
  SLEEP_TICK_MS,
  WAIT_LOCK_MAX_MS,
  WAIT_LOCK_WALL_MAX_MS,
  createActiveClock,
  createInitialLandRun,
  moveLandEntry,
  moveLandRun,
  type LandEntrySnapshot,
  type LandRunLimits,
  type LandRunState,
} from './land-machine.ts';

// What a thread's record keeps about its worktree.
export type WorktreeRecord = {
  repo: string; // the repo's name: the main checkout's folder name ("threadbear")
  mainCheckout: string; // the checkout with main checked out, where it lands
  path: string; // the worktree's root
  branch: string; // "thread/<id8>"
  base: string; // main's commit when it was made
  removedAt?: string; // cleaned up when the thread was archived
  // Archived, and the cleanup hasn't had its say yet: it waits for the CLI and
  // turn-end hooks, so a runner stopping or crashing can come first. The next
  // runner does it (settleLostCleanups).
  cleanupOwed?: boolean;
  // The patch's worktree.keep: the folder is set aside for another thread
  // when this one's done with it, rather than removed (see "spares").
  keep?: string[];
  // Set aside as a spare (with removedAt): the folder is still there, but
  // it's another thread's now, or will be.
  spare?: boolean;
  // The patch that asked for the worktree, relative to `path`: its copy
  // there is where the teardown is read from. Absent in records from before
  // 9 Nov, which look for it from the thread's folder.
  patchFile?: string;
  // When the patch's teardown last ran (it runs as the cleanup starts). Each
  // archive clears it, so it runs once per archive: a delete or the next
  // runner picking the cleanup up again doesn't run it twice. The thread's
  // next turn in the worktree clears it too, saying the teardown ran.
  tornDownAt?: string;
  // Made for a thread another runner moved here (runner/moves.ts placeMove):
  // its files are that runner's work. Whether that work is held from the
  // always-trust is patch-trust-unvouched.json's to say; this lets the runner
  // work the list out again if that file is lost (settleUnvouched).
  movedIn?: true;
  // The mark a runner of 10 Nov 2026 put here instead of that file, read
  // only by settleUnvouched.
  unvouched?: true;
};

export const MAIN = 'main';

export function threadBranch(threadId: string): string {
  return `thread/${threadId.slice(0, 8)}`;
}

type GitResult = { ok: boolean; code: number; stdout: string; stderr: string };

// How long one git may take before it's killed and counts as failed. Long,
// as a land's merge can run the repo's hooks; past it, git has hung (a .git
// swapped for a fifo, say: Codex's review, 9 Nov), and an archive's cleanup
// waiting on it held up messages, actions and handovers for ever. Tests
// shorten it.
export const gitLimits = { timeoutMs: 5 * 60_000 };

// git in `cwd`. Variables that point git at some other repo (set when this
// runs from inside a git hook) are dropped, so -C always wins, and the
// repo's own config can't start an fsmonitor program (safe-git.ts). Killed
// past gitLimits, which makes it a failure (`ok: false`).
export function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<GitResult> {
  const env = Object.fromEntries(Object.entries(extraEnv).filter((v): v is [string, string] => v[1] !== undefined));
  const network = ['fetch', 'push', 'clone'].includes(args[0] ?? '') ? 'remote' as const : undefined;
  return untrustedGit(cwd, args, { env, network, timeoutMs: gitLimits.timeoutMs });
}

// What git worktree remove would refuse without --force, asked through
// untrustedGit: git's own check runs git status in the worktree past
// untrustedGit's flags, which looks inside a submodule with that
// submodule's own config (Gemini's seventeenth review), so untrustedGit
// only removes with --force. A checked-out submodule (git's test: its
// folder has a .git) or modules folder, a change, or an untracked file
// unless `untracked` lets them go (git's --force). Why, or undefined.
export async function worktreeRemovable(where: string, untracked = false): Promise<string | undefined> {
  if (untracked) return undefined;
  const staged = await git(where, ['ls-files', '--stage', '-z']);
  const committed = await git(where, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
  const gitDir = await gitOut(where, ['rev-parse', '--absolute-git-dir']);
  if (!staged.ok || !committed.ok || !gitDir) return `git couldn't read ${where}`;
  const isLink = (l: string) => (parseInt(l.slice(0, l.indexOf(' ')), 8) & 0o170000) === 0o160000;
  const name = (l: string) => l.slice(l.indexOf('\t') + 1);
  // Each gitlink as path and commit, in the index and in HEAD: a staged
  // change to one is a change status (which never looks at submodules
  // here) doesn't show (Codex's nineteenth review).
  const links = staged.stdout.split('\0').filter((l) => l && isLink(l));
  const inIndex = new Set(links.map((l) => `${l.split(' ')[1]} ${name(l)}`));
  const inHead = new Set(committed.stdout.split('\0').filter((l) => l && isLink(l)).map((l) => `${l.split(' ')[2]?.split('\t')[0]} ${name(l)}`));
  if (inIndex.size !== inHead.size || [...inIndex].some((k) => !inHead.has(k))) return `'${where}' has a staged submodule change, use --force to delete it`;
  try {
    // A name that isn't UTF-8 can't be looked for, so counts as checked out.
    const checkedOut = links.some((l) => name(l).includes('\uFFFD') || fs.existsSync(path.join(where, name(l), '.git')));
    if (checkedOut || fs.statSync(path.join(gitDir, 'modules'), { throwIfNoEntry: false })?.isDirectory()) return 'working trees containing submodules cannot be moved or removed';
  } catch (e) {
    return `couldn't look for submodules in ${where}: ${e instanceof Error ? e.message : String(e)}`;
  }
  // Untracked files shown whatever the config says (Gemini's eighteenth).
  const status = await git(where, ['status', '--porcelain', '--untracked-files=normal']);
  if (!status.ok) return `git couldn't read ${where}`;
  if (status.stdout.trim()) return `'${where}' contains modified or untracked files, use --force to delete it`;
  return undefined;
}

// That check, then the removal. `ready`, asked just before it, says it's
// still fine to go (the caller's own checks, as they were before).
export async function removeWorktree(mainCheckout: string, where: string, ready: () => boolean = () => true): Promise<GitResult> {
  const refused = await worktreeRemovable(where);
  if (refused) return { ok: false, code: 128, stdout: '', stderr: `fatal: ${refused}` };
  if (!ready()) return { ok: false, code: 1, stdout: '', stderr: 'it changed while it was checked' };
  return git(mainCheckout, ['worktree', 'remove', '--force', where]);
}

async function gitOut(cwd: string, args: string[], extraEnv?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const r = await git(cwd, args, extraEnv);
  return r.ok ? r.stdout.trim() : undefined;
}

// Commits in `range` with a line starting `Important:` that git's trailer
// parser doesn't read (one line each: short hash and subject), or undefined
// when git couldn't say. Uses the same parser as the release's
// `%(trailers:key=Important)`, so what passes here is what gets flagged.
async function unreadImportant(cwd: string, range: string): Promise<string[] | undefined> {
  const r = await gitOut(cwd, ['log', '--first-parent', '--no-merges', '-i', '--grep=^Important:', '--format=%h%x1f%s%x1f%(trailers:key=Important,valueonly,separator=%x20)', range]);
  if (r === undefined) return undefined;
  return r
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\x1f'))
    .filter(([, , why]) => !why?.trim())
    .map(([hash, subject]) => `${hash} ${subject}`);
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.replace(/^(fatal|error): /, '').trim())
      .find(Boolean) ?? 'git failed'
  );
}

// The checkouts of a repo, from `git worktree list --porcelain`.
export type Checkout = { path: string; branch?: string; head?: string; locked?: string };

export async function listCheckouts(cwd: string): Promise<Checkout[] | undefined> {
  const out = await gitOut(cwd, ['worktree', 'list', '--porcelain']);
  return out === undefined ? undefined : parseCheckouts(out);
}

export function parseCheckouts(out: string): Checkout[] {
  const list: Checkout[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    const c: Checkout = { path: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) c.path = line.slice('worktree '.length);
      else if (line.startsWith('branch ')) c.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      else if (line.startsWith('HEAD ')) c.head = line.slice('HEAD '.length);
      else if (line === 'locked' || line.startsWith('locked ')) c.locked = line.slice('locked '.length);
    }
    if (c.path) list.push(c);
  }
  return list;
}

export async function mainCheckoutOf(cwd: string): Promise<string | undefined> {
  return (await listCheckouts(cwd))?.find((c) => c.branch === MAIN)?.path;
}

// The real form of a path, to compare two by (platform.ts: on Windows git's
// long names and a cwd's 8.3 short ones are one folder).
export function realpath(p: string): string {
  return realPath(path.resolve(p));
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// The same subfolder of `to` as `cwd` is of `from`, or `to` itself when
// that folder isn't there (it was untracked, or `cwd` was elsewhere).
export function sameSubfolder(cwd: string, from: string, to: string): string {
  const rel = path.relative(realpath(from), realpath(cwd));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return to;
  const there = path.join(to, rel);
  return isDir(there) ? there : to;
}

// --------------------------------------------------------------- making

// `patchFile`: the worktree's own copy of the patch that asked for it.
// `asGit`: when its `.threadbear` was seen as git checked it out, and what
// it held then (asGitFrom).
export type MadeWorktree = { ok: true; worktree: WorktreeRecord; cwd: string; patchFile: string; asGit?: AsGit; asGitDirs?: { dir: string; asGit?: AsGit }[] } | { ok: false; reason: string };

// Makes the thread's worktree from main in the main checkout. A leftover
// branch of the thread's name is a reason, never overwritten.
//
// Without the patch's `keep`: `git worktree add -b thread/<id8>
// <parent>/<repo>-threads/<id8> main`, and a leftover folder of that name
// is a reason too.
//
// With `keep`: a spare, if there is one (see "spares" below), switched to
// the new branch with its kept folders left as they were; otherwise a new
// `<repo>-threads/slot-<n>`. The folder isn't named after the thread, as
// it outlives it.
//
// `inUse`: whether an open thread works in a folder (its realpath). A spare
// or slot number it says yes to is passed over: a thread that borrowed a
// slot and moved itself there stays after giving it back (lived-in.ts).
export type MakeWorktreeOptions = { cwd: string; threadId: string; patch: WorktreePatch; inUse?: (dir: string) => boolean };
export function makeWorktree(opts: MakeWorktreeOptions): Promise<MadeWorktree> {
  // One at a time, so two new threads never take the same spare or slot.
  const made = making.then(async (): Promise<MadeWorktree> => {
    const m = await makeWorktreeNow(opts);
    if (!m.ok) return m;
    const primary = dotDirOf(m.patchFile);
    const dirs = await worktreePatchDirs(m.worktree.path, m.cwd, primary, m.worktree.base);
    const asGitDirs: { dir: string; asGit?: AsGit }[] = [];
    let primaryAsGit: AsGit | undefined;
    for (const dir of dirs) {
      await gitWritesPastSlack(dir);
      const checked = await asGitFrom(m.worktree.path, dir, m.worktree.base);
      asGitDirs.push({ dir, ...(checked ? { asGit: checked } : {}) });
      if (path.resolve(dir) === path.resolve(primary)) primaryAsGit = checked;
    }
    return { ...m, ...(primaryAsGit ? { asGit: primaryAsGit } : {}), ...(asGitDirs.length ? { asGitDirs } : {}) };
  });
  making = made.then(
    () => undefined,
    () => undefined,
  );
  return made;
}

// Every `.threadbear` folder in the new worktree (both tracked in `base` —
// including nested ones like `app/.threadbear` — and any on disk along the
// thread's folder chain from `cwd` to `where`), so Worktrees F1 gates all of
// them, not just the folder that supplied the worktree patch.
async function worktreePatchDirs(where: string, cwd: string, primary: string, base: string): Promise<string[]> {
  const root = path.resolve(where);
  const realRoot = realpath(root);
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string) => {
    const abs = path.resolve(dir);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    // Never follow a symlinked parent directory out of the new worktree
    // (otherwise `gateFresh` could place a hold on another checkout's folder).
    const real = realpath(abs);
    const realRel = path.relative(realRoot, real);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return;
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push(abs);
  };
  add(primary);
  // Every `.threadbear` folder anywhere in `base`'s git tree.
  const ls = await untrustedGit(where, ['ls-tree', '-r', '-d', '--name-only', '-z', base]);
  if (ls.ok) {
    for (const rel of ls.stdout.split('\0')) {
      if (!rel) continue;
      if (rel === '.threadbear' || rel.endsWith('/.threadbear')) add(path.join(root, ...rel.split('/')));
    }
  }
  // Any `.threadbear` on disk along the thread's ancestor chain inside `where`.
  let d = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(d, '.threadbear');
    if (lexists(candidate)) add(candidate);
    if (d === root) break;
    const up = path.dirname(d);
    if (up === d || path.relative(root, up).startsWith('..')) break;
    d = up;
  }
  return out;
}

let making: Promise<void> = Promise.resolve();

// What git just wrote in a worktree's patch folder (a new slot's checkout,
// or a spare's reset to a main whose patch folder has changed) falls after
// the moment asGitFrom takes, as that's dated EXPOSURE_SLACK_MS back. With
// another thread's window open around those writes, they held the folder at
// once, and the thread it was made for started without its setup
// (THREADBEAR-3P). So then the look waits until they're older than that.
// With no window that could cover them nothing waits: those writes hold
// nothing anyway. A window first opening in the slack after them still
// covers them (patch-exposure.ts, covers), and holds the folder, as before.
async function gitWritesPastSlack(folder: string): Promise<void> {
  let newest = -Infinity;
  let oldest = Infinity;
  try {
    // Not a folder of its own (a link): asGitFrom turns it down anyway.
    if (!fs.lstatSync(folder).isDirectory()) return;
    const recent = Date.now() - EXPOSURE_SLACK_MS;
    for (const { st } of folderEntries(realpath(folder)).entries) {
      if (st.ctimeMs <= recent) continue;
      newest = Math.max(newest, st.ctimeMs);
      oldest = Math.min(oldest, st.ctimeMs);
    }
  } catch {
    return;
  }
  if (newest === -Infinity || !exposure().since(oldest)) return;
  // Until the wall clock is past them by the slack (a timer can fire a few
  // ms early), but never longer than the slack by the monotonic clock: a
  // ctime in the future, or the wall clock stepped back mid-wait (NTP, a VM
  // resuming), mustn't hold every worktree being made (`making`). A look
  // then dated before git's writes holds the folder, as it would have before.
  const until = Math.ceil(newest) + EXPOSURE_SLACK_MS + 1;
  const stop = performance.now() + EXPOSURE_SLACK_MS + 50;
  while (Date.now() < until && performance.now() < stop) {
    const ms = Math.max(1, Math.min(until - Date.now(), stop - performance.now()));
    await new Promise((r) => setTimeout(r, ms));
  }
}

// The moment from which `folder`, a worktree's `.threadbear` that git just
// checked out, holds exactly what `commit` has there: the same files, each
// with the bytes of its blob, and nothing else (no link, no submodule, no
// file the commit hasn't). The commit and every tree down to those blobs are
// read here and hashed against their ids, as a thread below Full access can
// write the object store, and git doesn't check what it reads there
// (safe-git.ts verifiedGitBlob does the same). The moment is taken before
// the look, less EXPOSURE_SLACK_MS for a disk that keeps ctimes coarsely, so
// anything written there since has a later ctime (patch-trust.ts madeFresh).
// With it, what the folder held then (folderScan). Undefined when it isn't
// so, or git can't say.
export type AsGit = { at: number; fp: string };
const AS_GIT_MAX_FILES = 2000;
const AS_GIT_MAX_FILE_BYTES = 4 * 1024 * 1024;
const AS_GIT_MAX_BYTES = 32 * 1024 * 1024;
// Resolves per-path CRLF eligibility from Git's own attributes (`text`, `eol`)
// plus `core.autocrlf` / `core.eol`, so `text eol=crlf` passes even when
// `core.autocrlf=false` and `eol=lf` / `-text` reject CRLF even when true.
async function crlfAllowedFor(where: string, gitRelPrefix: string, files: string[]): Promise<Set<string>> {
  const allowed = new Set<string>();
  if (!files.length) return allowed;
  const [crlfRes, eolRes] = await Promise.all([
    untrustedGit(where, ['config', '--type=bool', 'core.autocrlf']),
    untrustedGit(where, ['config', 'core.eol']),
  ]);
  const autocrlf = crlfRes.ok && crlfRes.stdout.trim() === 'true';
  const coreEolCrlf = eolRes.ok && eolRes.stdout.trim().toLowerCase() === 'crlf';
  const attrs = new Map<string, { text?: string; eol?: string }>();
  const relPaths = files.map((f) => `${gitRelPrefix}/${f}`);
  // Pass paths over stdin (-z --stdin) so a .threadbear tree with up to
  // AS_GIT_MAX_FILES deep paths never hits OS ARG_MAX / E2BIG (#20).
  const attrRes = await untrustedGit(where, ['check-attr', '--stdin', '-z', 'text', 'eol'], { input: `${relPaths.join('\0')}\0` });
  if (attrRes.ok) {
    const tokens = attrRes.stdout.split('\0');
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const p = tokens[i]!;
      const attr = tokens[i + 1]!;
      const val = tokens[i + 2]!;
      let entry = attrs.get(p);
      if (!entry) {
        entry = {};
        attrs.set(p, entry);
      }
      if (attr === 'text') entry.text = val;
      else if (attr === 'eol') entry.eol = val;
    }
  }
  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    const a = attrs.get(relPaths[i]!);
    if (a?.text === 'unset') continue; // -text / binary
    if (a?.eol === 'lf') continue; // explicit LF
    if (a?.eol === 'crlf') {
      allowed.add(f);
      continue;
    }
    if (autocrlf || (coreEolCrlf && (a?.text === 'set' || a?.text === 'auto'))) allowed.add(f);
  }
  return allowed;
}

function matchesGitBlob(data: Buffer, id: string, allowCrlf: boolean): boolean {
  const algo = id.length === 40 ? 'sha1' : 'sha256';
  if (digestOf(algo, `blob ${data.length}\0`, data) === id) return true;
  if (!allowCrlf || !data.includes(0x0d) || data.includes(0x00)) return false;
  const text = data.toString('binary');
  // Git converts every LF in an LF blob to CRLF on checkout; reject mixed
  // LF/CRLF files that Git would never produce (#18).
  if (/(^|[^\r])\n/.test(text)) return false;
  const lf = Buffer.from(text.replace(/\r\n/g, '\n'), 'binary');
  return digestOf(algo, `blob ${lf.length}\0`, lf) === id;
}

export async function asGitFrom(where: string, folder: string, commit: string): Promise<AsGit | undefined> {
  const rel = path.relative(where, folder);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const parts = rel.split(path.sep);
  if (parts.some((p) => !p || p === '.' || p === '..')) return undefined;
  const at = Date.now() - EXPOSURE_SLACK_MS;
  try {
    if (!fs.lstatSync(folder).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const want = await verifiedFiles(where, commit, parts);
  if (!want) return undefined;
  const have: string[] = [];
  const dirs = new Set<string>();
  const walk = (dir: string, relDir: string): boolean => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (dirs.size >= AS_GIT_MAX_FILES) return false;
        dirs.add(r);
        if (!walk(path.join(dir, e.name), r)) return false;
      } else if (e.isFile() && have.length < AS_GIT_MAX_FILES) {
        have.push(r);
      } else return false;
    }
    return true;
  };
  let fp: string;
  try {
    if (!walk(folder, '') || have.length !== want.size || have.some((f) => !want.has(f))) return undefined;
    const crlfAllowed = await crlfAllowedFor(where, parts.join('/'), have);
    let total = 0;
    const fileShas = new Map<string, string>();
    for (const f of have) {
      // Opened without following a link, and only so much read: a big file
      // there isn't worth holding the worktree queue for.
      const fd = fs.openSync(path.join(folder, ...f.split('/')), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let data: Buffer;
      try {
        const st = fs.fstatSync(fd);
        total += st.size;
        if (!st.isFile() || st.size > AS_GIT_MAX_FILE_BYTES || total > AS_GIT_MAX_BYTES) return undefined;
        data = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const id = want.get(f)!;
      if (!matchesGitBlob(data, id, crlfAllowed.has(f))) return undefined;
      fileShas.set(f, digestOf('sha256', data));
    }
    // Computed directly from the exact verified buffers above (no second read),
    // so `fp` can never diverge from the bytes verified against git.
    fp = fingerprintFromFiles(fileShas, dirs);
  } catch {
    return undefined;
  }
  return { at, fp };
}

// The blob ids of the regular files under `parts` in `commit`, by their
// path from there, each object on the way hashed against its id. Undefined
// for anything else in there (a link, a submodule) or an object that isn't
// what its id says.
async function verifiedFiles(where: string, commit: string, parts: string[]): Promise<Map<string, string> | undefined> {
  const read = async (type: 'commit' | 'tree', oid: string): Promise<Buffer | undefined> => {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return undefined;
    const r = await untrustedGit(where, ['cat-file', type, oid], { bytes: true });
    if (!r.ok || !r.bytes) return undefined;
    return digestOf(oid.length === 40 ? 'sha1' : 'sha256', `${type} ${r.bytes.length}\0`, r.bytes) === oid ? r.bytes : undefined;
  };
  const entries = (tree: Buffer, idLen: number): { mode: string; name: string; id: string }[] | undefined => {
    const out = [];
    let at = 0;
    while (at < tree.length) {
      const space = tree.indexOf(32, at), nul = tree.indexOf(0, space + 1), end = nul + 1 + idLen;
      if (space < at || nul < space || end > tree.length) return undefined;
      out.push({ mode: tree.subarray(at, space).toString('ascii'), name: tree.subarray(space + 1, nul).toString('utf8'), id: tree.subarray(nul + 1, end).toString('hex') });
      at = end;
    }
    return out;
  };
  const top = await read('commit', commit);
  const treeId = top && /^tree ([0-9a-f]+)\n/.exec(top.toString('utf8'))?.[1];
  if (!treeId) return undefined;
  const idLen = commit.length / 2;
  let tree = await read('tree', treeId);
  for (const part of parts) {
    const found = tree && entries(tree, idLen)?.find((e) => e.name === part);
    if (!found || found.mode !== '40000') return undefined;
    tree = await read('tree', found.id);
  }
  const files = new Map<string, string>();
  const collect = async (t: Buffer | undefined, prefix: string): Promise<boolean> => {
    const list = t && entries(t, idLen);
    if (!list) return false;
    for (const e of list) {
      const p = prefix ? `${prefix}/${e.name}` : e.name;
      if (!e.name || e.name === '.' || e.name === '..' || e.name.includes('/')) return false;
      if (e.mode === '40000') {
        if (!(await collect(await read('tree', e.id), p))) return false;
      } else if (e.mode === '100644' || e.mode === '100755') {
        if (files.size >= AS_GIT_MAX_FILES) return false;
        files.set(p, e.id);
      } else return false;
    }
    return true;
  };
  return (await collect(tree, '')) ? files : undefined;
}

async function makeWorktreeNow(opts: MakeWorktreeOptions): Promise<MadeWorktree> {
  const top = await gitOut(opts.patch.folder, ['rev-parse', '--show-toplevel']);
  if (!top) return { ok: false, reason: `the ${opts.patch.patch} patch asks for one, but ${opts.patch.folder} isn't in a git repo` };
  const mainCheckout = await mainCheckoutOf(top);
  if (!mainCheckout) return { ok: false, reason: `no checkout of ${path.basename(top)} has ${MAIN} checked out` };
  const repo = path.basename(mainCheckout);
  const threads = path.join(path.dirname(mainCheckout), `${repo}-threads`);
  const id8 = opts.threadId.slice(0, 8);
  const branch = threadBranch(opts.threadId);
  const keep = opts.patch.keep;
  if (!keep && fs.existsSync(path.join(threads, id8))) return { ok: false, reason: `there's already a folder at ${path.join(threads, id8)}` };
  if ((await git(mainCheckout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok) {
    return { ok: false, reason: `the branch ${branch} already exists` };
  }
  const base = await gitOut(mainCheckout, ['rev-parse', '--verify', `refs/heads/${MAIN}`]);
  if (!base) return { ok: false, reason: `couldn't read ${MAIN} in ${mainCheckout}` };
  // With `/` on Windows too: the record is one that can move to another machine.
  const patchFile = path.relative(top, realpath(opts.patch.file)).split(path.sep).join('/');
  const done = (where: string): MadeWorktree => ({
    ok: true,
    worktree: { repo, mainCheckout, path: where, branch, base, ...(keep ? { keep } : {}), patchFile },
    cwd: sameSubfolder(opts.cwd, top, where),
    patchFile: path.join(where, patchFile),
  });

  if (keep) {
    for (const spare of await spares(mainCheckout, threads)) {
      if (opts.inUse?.(realpath(spare))) continue;
      const claim = await claimSpare(spare);
      if (!claim) continue;
      if (await reuse(spare, branch, base, keep)) {
        fs.rmSync(claim, { force: true });
        return done(spare);
      }
      // Couldn't be put right: it stays unlocked, out of the pool, for
      // someone to look at (and keeps its claim file's fresh mtime for the
      // 24-hour quiet window), and the thread gets a new slot.
    }
  }

  fs.mkdirSync(threads, { recursive: true });
  if (!keep) {
    const where = path.join(threads, id8);
    const add = await addWorktree(mainCheckout, branch, where, base);
    return add === true ? done(where) : { ok: false, reason: `git worktree add failed: ${add}` };
  }
  // The first free slot number: no folder there, and not a path git still
  // has registered after its folder went (git refuses to add there). One
  // git refuses all the same (borrow-worktree.sh took it at that moment)
  // tries the next, a few times, as the script does. 21 Nov: a slot folder
  // removed by hand left every new thread without a worktree.
  const registered = new Set(((await listCheckouts(mainCheckout)) ?? []).map((c) => path.resolve(c.path)));
  let refused = '';
  for (let n = 1, tries = 0; tries < 5; n++) {
    const where = path.join(threads, `slot-${n}`);
    if (lexists(where) || registered.has(path.resolve(where)) || registered.has(realpath(where)) || opts.inUse?.(realpath(where))) continue;
    const add = await addWorktree(mainCheckout, branch, where, base);
    if (add === true) return done(where);
    refused = add;
    tries++;
  }
  return { ok: false, reason: `git worktree add failed: ${refused}` };
}

// `git worktree add -b`, which makes the branch before it looks at the
// folder: when it then refuses, the branch it made goes too (it was checked
// not to be there before, and is at `base` with nothing checked out), or the
// thread's next try would be refused for it. true, or why not.
async function addWorktree(mainCheckout: string, branch: string, where: string, base: string): Promise<true | string> {
  const add = await git(mainCheckout, ['worktree', 'add', '-b', branch, where, base]);
  if (add.ok) return true;
  const left = await gitOut(mainCheckout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  const checkouts = left === base ? await listCheckouts(mainCheckout) : undefined;
  // Deleted only if it's still at base as git deletes it (update-ref's old
  // value), so a branch moved on meanwhile stays (Codex's review, 21 Nov).
  if (checkouts && !checkouts.some((c) => c.branch === branch)) await git(mainCheckout, ['update-ref', '-d', `refs/heads/${branch}`, base]);
  return firstLine(add.stderr.split('\n').filter((l) => !l.startsWith('Preparing worktree')).join('\n'));
}

// Whether anything is at `p`, a link to nowhere too.
function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- spares
//
// A repo whose patch has worktree.keep (its build caches, like
// "app/.build") gets its worktrees reused: SwiftPM's cache only works in
// the folder it was built in, so every new worktree was a cold build of
// several minutes. When a thread is archived with everything landed, its
// worktree is detached, its branch deleted, and the folder locked with
// the reason below: a spare. The next new thread unlocks one, wipes
// everything git doesn't track except the kept folders, and checks out its
// branch there, so its first build only recompiles what changed.

export const SPARE = 'threadbear spare';

// How many spares a repo keeps. Each holds its build caches (a gigabyte or
// so for Threadbear's), so past this an archived thread's worktree is
// removed as before.
export const MAX_SPARES = 6;

// The repo's spares, in `threads` (its <repo>-threads folder).
async function spares(mainCheckout: string, threads: string): Promise<string[]> {
  const dir = realpath(threads);
  return ((await listCheckouts(mainCheckout)) ?? [])
    .filter((c) => c.locked === SPARE && path.dirname(realpath(c.path)) === dir && isDir(c.path))
    .map((c) => c.path)
    .sort();
}

// Takes a spare out of the pool, or says another got there first. Not
// `git worktree unlock`: two at once both read the lock, and the second
// one's unlink finding no file still counts as success, so both took the
// spare (Codex, 8 Nov). A rename of git's lock file is atomic, so only
// one claimer wins; borrow-worktree.sh claims the same way.
//
// The renamed file stays, touched, until the spare is set up, and the borrow
// sweep counts it as the folder being used (borrows.ts lastUsed): between
// the claim and the checkout the folder is detached and unlocked, which the
// sweep would otherwise take for a spare claimed and never set up, and put
// back in the pool under the thread setting it up (Codex's review, 21 Nov).
// Returns the claim's file, or undefined when another got there first.
async function claimSpare(spare: string): Promise<string | undefined> {
  const admin = await gitOut(spare, ['rev-parse', '--absolute-git-dir']);
  if (!admin) return undefined;
  const lock = path.join(admin, 'locked');
  const claimed = `${lock}${CLAIMED}${process.pid}-${Date.now()}`;
  // Touched before the rename, so it's never there with an old time.
  const now = new Date();
  try {
    fs.utimesSync(lock, now, now);
    fs.renameSync(lock, claimed);
  } catch {
    return undefined;
  }
  return claimed;
}

// What a claimed spare's lock file is renamed to: locked<CLAIMED><pid>-<ms>.
export const CLAIMED = '.claimed-';

// A claimed spare, made like new on `branch` at `base`. The kept folders
// are left as they are; everything else git doesn't track goes, ignored
// files too (an old thread's node_modules, say), and setup runs again.
//
// Not one with changes to tracked files: a spare never has them (its
// cleanup or give-back saw it clean), so someone is working there, and the
// reset would take their work (21 Nov). It stays unlocked, out of the pool.
async function reuse(where: string, branch: string, base: string, keep: string[]): Promise<boolean> {
  const status = await git(where, ['status', '--porcelain', '--untracked-files=no']);
  if (!status.ok || status.stdout.trim()) return false;
  const exclude = keep.flatMap((k) => ['-e', `/${k.replace(/^\/+|\/+$/g, '')}`]);
  for (const args of [['reset', '-q', '--hard'], ['clean', '-ffdxq', ...exclude], ['checkout', '-q', '-b', branch, base]]) {
    if (!(await git(where, args)).ok) return false;
  }
  return true;
}

// What the agent is told in its appended system prompt. The timeout: time
// queued behind another landing counts against the agent's own limit for a
// command (Claude Code's background default is 30 minutes), and on 11 Nov
// one cut a land off partway through its check that way.
export function worktreeInstructions(w: WorktreeRecord): string {
  return [
    `This thread has its own git worktree of ${w.repo} at ${w.path}, on the branch ${w.branch}, made from ${MAIN}.`,
    `Commit your work there, on that branch. Other threads work in worktrees of their own, and the main checkout at ${w.mainCheckout} isn't yours to edit.`,
    `When the work is done and checked, run \`tb land\` in the worktree: it rebases the branch on ${MAIN}, runs the repo's check and fast-forwards ${MAIN} to it. It may first wait for another thread's landing, so run it in the background with a 2-hour timeout (7200000 ms; 30 minutes isn't enough when it waits behind other landings). After landing you can carry on, and the next \`tb land\` lands only what's new.`,
  ].join(' ');
}

// --------------------------------------------------------------- landing

export type LandTarget = {
  path: string; // the worktree's root
  branch: string;
  mainCheckout: string;
  check?: string; // the patch's worktree.check
};

export type LandOptions = {
  dryRun?: boolean;
  out?: (line: string) => void;
  err?: (line: string) => void;
  // How the check runs; tests pass a plain shell.
  shell?: string[];
  // The CLI reads the patch after rebasing, including changes to the
  // required check made by a landing it just waited for.
  readCheck?: () => Promise<string | undefined>;
  // Why these files (what the landing changes, from the worktree's root)
  // can't land now, or undefined: the CLI's is a GitHub workflow that's red
  // on main (land-gate.ts). Asked after the rebase, before the check, so a
  // held landing doesn't wait out a check first.
  hold?: (root: string, files: string[]) => Promise<string | undefined>;
  // `tb land --despite-red`: this landing is the repair for what's red, so
  // `hold` isn't asked about its own files. In the queue it's a fix: it
  // goes first in any group check, outside the halving's limit (setAside
  // has the one way it's left out).
  despiteRed?: boolean;
  // `tb land --again`: check a commit whose own check already failed
  // (failedBefore, land-queue.ts), as the failure wasn't the branch's. It
  // skips the quick tests before the queue too (quickGuardsProblem).
  again?: boolean;
  // `tb land --allow-format <id>`: the format commands this landing adds to
  // .git-blame-ignore-revs, or config files they run with that it changes,
  // which later landings run on this Mac, were shown and are meant
  // (formatChanges' id for exactly those). The Land chip never passes it.
  allowFormat?: string;
  // Where readCheck looks from, relative to the worktree's root (a
  // subfolder's patch can ask for its own check). Only landings that look
  // from the same place are checked together, so the check read on the
  // stack is the one each of them asks for.
  checkFrom?: string;
  // The check hosts this landing asks for: THREADBEAR_CHECK_HOST if left out.
  checkHost?: string;
  // No check host is set (checkHostSet), so the check runs on this machine:
  // then this landing is checked by itself, never with others waiting. A
  // failed group is narrowed by running what failed on each landing alone on
  // a check host (findBroken), which check.sh refuses to do here, so with no
  // host it was halved instead, a whole check on this machine each time (the
  // fork-aware council, 20 Dec 2026).
  checkHere?: boolean;
  // Push main to origin once it has landed, folding GitHub's main in first
  // when that has moved too (pushMain). The CLI's comes from runner.json's
  // `pushAfterLanding`, so only the owner's own Mac pushes.
  push?: boolean;
  // The CLI's: on SIGTERM, SIGINT or SIGHUP while waiting for the landing
  // lock, leave the line, say so, and exit (land, `stopped`).
  sayWhenStopped?: boolean;
  // `tb land --full`: the whole check again, reading none of check.sh's pass
  // records (THREADBEAR_CHECK_FRESH), for a pass a record shouldn't vouch for.
  full?: boolean;
  // Called once it holds the landing lock (the CLI's worker stops listening
  // for its follower then: land-detach.ts). False: the tb that was run has
  // gone meanwhile, so it stops before its check, out of the line.
  onLocked?: () => boolean;
  // Approved commit pin (`--expect-commit <sha>`): passed by the runner when
  // landing a branch after user approval from a thread below Full access.
  // Fetches with fsck into a fresh runner-owned clone under `sealedRoot`,
  // rebases, runs checks and lands without trusting the live worktree or
  // shared object alternates.
  expectCommit?: string;
  // Approved `refs/heads/main` SHA (`--expect-base <sha>`): refuses if main
  // moved between showing the approval card and running the landing.
  expectBase?: string;
  // Parent directory under the runner's home (no thread below Full access
  // may write there) where each `expectCommit` landing creates a fresh
  // throwaway clone and deletes it in `finally`. Defaults to `os.tmpdir()`.
  sealedRoot?: string;
  // Main checkout's trusted worktree setup command, run inside the fresh
  // sealed clone after `prepare()` and before `runCheck()`.
  setup?: string;
  // Runner home dir (`cfg.home`): when set, successful landings the runner runs
  // stamp `<home>/runner/landed-main.json` so `RunnerUpdater` knows `main`
  // moved via `tb land` rather than a restricted thread (`main-vouch.ts`).
  home?: string;
};

export type PrepareLandResult =
  | { status: 'ready'; commit: string; base: string; hasMerge: boolean; commits: string }
  | { status: 'upToDate' }
  | { status: 'error'; code: number };

// Files under any `.threadbear` folder changed by `commit` relative to
// `refs/heads/main`, parsed NUL-delimited (`-z`) with `--no-renames` so
// quoted/Unicode names and renames out of `.threadbear/` cannot bypass the
// check. Returns undefined when git cannot read the diff.
export async function patchFolderChanges(cwd: string, commit: string): Promise<string[] | undefined> {
  const r = await git(cwd, ['diff', '-z', '--no-renames', '--name-only', `refs/heads/${MAIN}...${commit}`]);
  if (!r.ok) return undefined;
  return r.stdout.split('\0').filter((f) => f && /(^|\/)\.threadbear(\/|$)/i.test(f));
}

// Computes formatChanges for a branch ahead of `base` as it will look after
// rebasing onto `base` (using `merge-tree --write-tree` when behind `base`),
// so main-only formatter config edits aren't blamed on the branch (#2) and
// both-sides edits / new main recipes produce the exact post-rebase id (#17).
// Falls back to `mergeBase..commit` in read-only sandboxes where `merge-tree`
// cannot write objects (`readOnlyFallback: true`).
export async function previewFormatChanges(
  cwd: string,
  base: string,
  commit: string,
): Promise<{ entries: Awaited<ReturnType<typeof formatChanges>>['entries']; configs: string[]; id: string; readOnlyFallback: boolean } | undefined> {
  const mergeBase = (await gitOut(cwd, ['merge-base', base, commit])) ?? base;
  if (mergeBase !== base) {
    const mt = await git(cwd, ['merge-tree', '--write-tree', base, commit]);
    if (mt.ok) {
      const mergedTree = mt.stdout.split('\n')[0]?.trim();
      if (mergedTree && /^[0-9a-f]{40,64}$/.test(mergedTree)) {
        const fc = await formatChanges(cwd, base, mergedTree).catch(() => undefined);
        return fc ? { ...fc, readOnlyFallback: false } : undefined;
      }
    }
    const readOnly = !mt.ok && /read-only|permission denied|operation not permitted|insufficient permission|unable to create|unable to write/i.test(mt.stderr);
    const fc = await formatChanges(cwd, mergeBase, commit).catch(() => undefined);
    return fc ? { ...fc, readOnlyFallback: readOnly } : undefined;
  }
  const fc = await formatChanges(cwd, base, commit).catch(() => undefined);
  return fc ? { ...fc, readOnlyFallback: false } : undefined;
}

// Read-only preflight for `tb land` below Full access (no lock file created,
// no rebase writing working-tree files). Works inside Codex's read-only
// sandbox (or any macOS Seatbelt one) even when main changed `.threadbear/`.
export async function preflightLand(t: LandTarget, opts: Pick<LandOptions, 'out' | 'err' | 'allowFormat'> = {}): Promise<PrepareLandResult> {
  const out = opts.out ?? ((l: string) => process.stdout.write(l + '\n'));
  const err = opts.err ?? ((l: string) => process.stderr.write(l + '\n'));
  const fail = (...lines: string[]): PrepareLandResult => {
    err(lines.join('\n'));
    return { status: 'error', code: 1 };
  };
  const head = await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head === undefined) return fail(`${t.path} isn't a git checkout, so there's nothing to land.`);
  if (head !== t.branch) return fail(`The worktree at ${t.path} is on ${head}, not ${t.branch}. Check out ${t.branch} there, then run tb land again.`);
  const notReady = await mainNotReady(t.mainCheckout);
  if (notReady) return fail(notReady);
  const status = await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all']);
  if (status === undefined) return fail(`Couldn't read git status in ${t.path}.`);
  if (status) {
    return fail(
      `There are uncommitted changes in ${t.path}, so nothing landed:`,
      ...status.split('\n').map((l) => `  ${l}`),
      'Commit them (or remove them), then run tb land again.',
    );
  }
  const base = await gitOut(t.path, ['rev-parse', '--verify', `refs/heads/${MAIN}`]);
  const commit = await gitOut(t.path, ['rev-parse', 'HEAD']);
  if (!base || !commit) return fail(`Couldn't read ${MAIN} or HEAD in ${t.path}, so nothing landed.`);
  const commits = await gitOut(t.path, ['log', '--oneline', '--first-parent', `${base}..${commit}`]);
  if (commits === undefined) return fail(`Couldn't read what ${t.branch} has to land in ${t.path}, so nothing landed.`);
  if (!commits) {
    out(`Nothing to land: ${t.branch} has no commits that aren't on ${MAIN}.`);
    return { status: 'upToDate' };
  }
  const merges = await gitOut(t.path, ['rev-list', '--merges', `${base}..${commit}`]);
  if (merges === undefined) return fail(`Couldn't read ${t.branch}'s history in ${t.path}, so nothing landed.`);
  const hasMerge = Boolean(merges);
  const patchFiles = await patchFolderChanges(t.path, commit);
  if (patchFiles === undefined) return fail(`Couldn't read changed files in ${t.path}, so nothing landed.`);
  if (patchFiles.length) {
    return fail(
      `This branch changes .threadbear/ patch files (${patchFiles.slice(0, 5).join(', ')}${patchFiles.length > 5 ? ` (+${patchFiles.length - 5} more)` : ''}), which cannot be landed via an approval card below Full access.`,
      'Review those changes and click Land in Threadbear or switch this thread to Full access.',
    );
  }
  const unread = await unreadImportant(t.path, `${base}..${commit}`);
  if (unread === undefined) return fail(`Couldn't read ${t.branch}'s commit messages in ${t.path}, so nothing landed.`);
  if (unread.length) {
    return fail(
      `These commits have an Important: line that git doesn't read as a trailer, so a release wouldn't flag them and nothing landed:`,
      ...unread.map((l) => `  ${l}`),
      'Put the Important: line in the same last paragraph as Co-Authored-By (no blank line between them), or at the end of the message if there is none. Use git commit --amend or git rebase to reword, then run tb land again.',
    );
  }
  const added = await previewFormatChanges(t.path, base, commit);
  if (!added) return fail(`Couldn't read ${t.branch}'s .git-blame-ignore-revs or its format config in ${t.path}, so nothing landed.`);
  // In a read-only sandbox where merge-tree couldn't write objects, if the
  // caller already supplied --allow-format let the unsandboxed runner verify
  // the post-rebase id rather than rejecting an already-correct post-rebase id.
  if ((added.entries.length || added.configs.length) && opts.allowFormat !== added.id && !(added.readOnlyFallback && opts.allowFormat)) {
    const q = (s: string) => JSON.stringify(s);
    return fail(
      `${t.branch} changes what later tb lands run on this Mac to format code (.git-blame-ignore-revs), so nothing landed:`,
      ...added.entries.map((e) => `  ${e.adds ? 'format-tool' : 'format-command'} ${q(e.command)} over ${e.paths.map(q).join(' ')}${e.config.length ? `, config ${e.config.map(q).join(' ')}` : ''} (${q(e.subject)})`),
      ...added.configs.map((p) => `  config file ${q(p)} changed`),
      `If that's meant, land it with tb land --allow-format ${added.id}.`,
    );
  }
  const behind = !(await git(t.path, ['merge-base', '--is-ancestor', base, commit])).ok;
  if (behind) {
    // merge-tree --write-tree writes tree objects to .git/objects, which fails
    // in a read-only sandbox (Codex Auto/Ask). Only report a conflict when git
    // actually reports one (exit 1 with conflict output and no write error);
    // otherwise let the runner's landing check the rebase.
    const mt = await git(t.path, ['merge-tree', '--write-tree', '--name-only', base, commit]);
    if (!mt.ok && mt.code === 1 && !/unknown option|usage:|read-only|permission denied|operation not permitted|insufficient permission|unable to create|unable to write/i.test(mt.stderr)) {
      const files = mt.stdout.split('\n').slice(1).map((l) => l.trim()).filter((l) => l && !/^CONFLICT\b|^Auto-merging\b/.test(l));
      return fail(
        `Merging with ${MAIN} would conflict${files.length ? ' in:\n' + files.map((f) => `  ${f}`).join('\n') : '.'}`,
        `Sort out the conflict with ${MAIN} (or click Land / switch to Full access if .threadbear/ changed), then run tb land again.`,
      );
    }
  }
  return { status: 'ready', commit, base, hasMerge, commits };
}

async function verifyExpectedCommit(t: LandTarget, expected: string, err: (line: string) => void): Promise<boolean> {
  const branchNow = await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headNow = await gitOut(t.path, ['rev-parse', 'HEAD']);
  const dirtyNow = await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all']);
  if (branchNow === t.branch && headNow === expected && dirtyNow === '') return true;
  err(`The worktree changed after approval (expected clean ${t.branch} at ${expected.slice(0, 9)}, found ${branchNow ?? '?'} at ${headNow?.slice(0, 9) ?? '?'}${dirtyNow ? ' with uncommitted changes' : dirtyNow === undefined ? ' (unreadable status)' : ''}), so nothing ran. Run tb land again.`);
  return false;
}

async function verifyPinnedAllowed(t: LandTarget, expected: string, err: (line: string) => void): Promise<boolean> {
  if (!(await verifyExpectedCommit(t, expected, err))) return false;
  const patchFiles = await patchFolderChanges(t.path, expected);
  if (patchFiles === undefined) {
    err(`Couldn't read changed files for ${expected.slice(0, 9)}, so nothing ran.`);
    return false;
  }
  if (patchFiles.length) {
    err(`Approved landing refused: ${expected.slice(0, 9)} changes .threadbear/ patch files (${patchFiles.slice(0, 5).join(', ')}). Click Land in Threadbear or use Full access.`);
    return false;
  }
  return true;
}

// Best-effort cleanup of orphaned throwaway sealed-check directories left by
// SIGKILL'd landings older than 24 hours.
function sweepStaleSealedRuns(root: string): void {
  try {
    const cutoff = Date.now() - 24 * 60 * 60_000;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
      const full = path.join(root, entry.name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch {
        // Ignore racing cleanup.
      }
    }
  } catch {
    // Root may not exist yet.
  }
}

// Copies only safe committer identity (`user.name`, `user.email`) from the
// source checkout's local config into the fresh sealed clone so rebases work
// even when global `user.useConfigOnly=true` and identity is repo-local (#12).
async function copyLocalGitIdentity(source: string, dest: string): Promise<void> {
  for (const key of ['user.name', 'user.email'] as const) {
    const r = await git(source, ['config', '--local', '--get', key]);
    const val = r.ok ? r.stdout.trim() : '';
    if (val) await git(dest, ['config', '--local', key, val]);
  }
}

// Moves `t.path` onto `targetCommit` without ever using `reset --hard`, so
// concurrent commits or uncommitted edits arriving after the land check are
// preserved rather than overwritten (#9, #20).
async function advanceWorktreeSafely(
  t: LandTarget,
  common: string,
  expected: string,
  targetCommit: string,
  out: (line: string) => void,
): Promise<void> {
  if (targetCommit === expected) return;
  writeLandedFor(common, expected, targetCommit);
  if ((await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) !== t.branch) {
    out(`${t.branch} is no longer checked out in ${t.path}, so it's left as it is.`);
    return;
  }
  const ff = (await git(t.path, ['merge-base', '--is-ancestor', expected, targetCommit])).ok;
  if (ff) {
    const r = await git(t.path, ['merge', '--ff-only', targetCommit]);
    if (!r.ok) out(`${t.branch} has moved on since, so it's left as it is; the next tb land lands only what's new.`);
    return;
  }
  // Atomic against both dirty working-tree edits (git rebase refuses to start)
  // and a concurrent commit B on top of `expected` (git rebase replays B onto
  // `targetCommit` instead of dropping it).
  const r = await git(t.path, ['rebase', '--onto', targetCommit, expected]);
  if (!r.ok) {
    await git(t.path, ['rebase', '--abort']);
    out(`${t.branch} has moved on since, so it's left as it is; the next tb land lands only what's new.`);
  }
}

// Verifies every file changed between `before` and `checked` matches the
// verified blob checked inside the sealed clone (catches a loose-object swap
// under `<common>/objects` happening during `git merge --ff-only`, #8), while
// tolerating `core.autocrlf` line-ending conversion in `mainCheckout` (#21).
async function verifyMergedWorktreeBytes(mainCheckout: string, sealedDir: string, before: string, checked: string): Promise<string | undefined> {
  const diff = await git(sealedDir, ['diff', '-z', '--no-renames', '--name-only', before, checked]);
  if (!diff.ok) return 'could not list changed files in sealed clone';
  const files = diff.stdout.split('\0').filter(Boolean);
  for (const rel of files) {
    const sealedPath = path.join(sealedDir, rel);
    const mainPath = path.join(mainCheckout, rel);
    let sealedStat: fs.Stats | undefined;
    let mainStat: fs.Stats | undefined;
    try { sealedStat = fs.lstatSync(sealedPath); } catch { /* deleted */ }
    try { mainStat = fs.lstatSync(mainPath); } catch { /* deleted */ }
    if (!sealedStat && !mainStat) continue;
    if (!sealedStat || !mainStat) return `${rel} presence mismatch`;
    if (sealedStat.isSymbolicLink() || mainStat.isSymbolicLink()) {
      if (!sealedStat.isSymbolicLink() || !mainStat.isSymbolicLink()) return `${rel} symlink mismatch`;
      if (fs.readlinkSync(sealedPath) !== fs.readlinkSync(mainPath)) return `${rel} symlink target mismatch`;
      continue;
    }
    if (!sealedStat.isFile() || !mainStat.isFile()) continue;
    if (sealedStat.size === mainStat.size && Buffer.compare(fs.readFileSync(sealedPath), fs.readFileSync(mainPath)) === 0) continue;
    // Raw bytes differ (e.g. repo-local core.autocrlf=true wrote CRLF in
    // mainCheckout): compare the canonical blob hash of mainCheckout's file on
    // disk against the fsck-verified blob SHA in the sealed clone.
    const [expectedBlob, actualBlob] = await Promise.all([
      gitOut(sealedDir, ['rev-parse', '--verify', `${checked}:${rel}`]),
      gitOut(mainCheckout, ['hash-object', '--', rel]),
    ]);
    if (!expectedBlob || !actualBlob || actualBlob !== expectedBlob) {
      return `${rel} bytes differ from checked sealed tree`;
    }
  }
  return undefined;
}

// Dedicated landing path for approval-pinned landings (`expectCommit`):
// never joins or stacks the shared queue, never mutates `t.path` during
// prepare or check, and runs rebase/format-replay/setup/check inside a fresh
// standalone fsck-verified clone under `sealedRoot` (deleted in `finally`).
async function landPinned(
  t: LandTarget,
  opts: LandOptions,
  common: string,
  timesFile: string,
  asked: number,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const fail = (...lines: string[]): number => {
    err(lines.join('\n'));
    return 1;
  };
  const expected = opts.expectCommit!;
  if (!(await verifyPinnedAllowed(t, expected, err))) return 1;

  const pinStop = new AbortController();
  let pinStoppedCode: number | undefined;
  let pinFallbackTimer: NodeJS.Timeout | undefined;
  const onPinSignal = (signal: NodeJS.Signals): void => {
    if (pinStoppedCode !== undefined) return;
    pinStoppedCode = 128 + (os.constants.signals[signal] ?? 15);
    err(`tb land was stopped (${signal}) while waiting for the landing lock.`);
    pinStop.abort();
    pinFallbackTimer = setTimeout(() => process.exit(pinStoppedCode), 3_000);
    pinFallbackTimer.unref();
  };
  const pinSignals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (opts.sayWhenStopped) for (const s of pinSignals) process.once(s, onPinSignal);
  let release: (() => Promise<void>) | undefined;
  const wait = { waitedSeconds: 0, lockGapSeconds: 0 };
  const waitingSince = Date.now();
  try {
    release = await lockLanding(
      wait,
      path.join(common, 'threadbear-land.lock'),
      out,
      () => waitingLine(common, timesFile, { waitingSince }) + longWait(asked),
      () => false,
      pinStop.signal,
    );
  } catch (e) {
    return fail(`Couldn't lock the repo for landing: ${(e as Error).message}`);
  } finally {
    for (const s of pinSignals) process.removeListener(s, onPinSignal);
    if (pinFallbackTimer) clearTimeout(pinFallbackTimer);
  }
  if (pinStoppedCode !== undefined) {
    if (release) await release();
    return pinStoppedCode;
  }
  if (!release) return fail(`Couldn't lock the repo for landing.`);
  if (opts.onLocked && !opts.onLocked()) {
    await release();
    return 129;
  }

  let runDir: string | undefined;
  try {
    if (!(await verifyPinnedAllowed(t, expected, err))) return 1;
    const realMain = await gitOut(t.mainCheckout, ['rev-parse', '--verify', `refs/heads/${MAIN}`]);
    if (!realMain) return fail(`Couldn't read ${MAIN} in ${t.mainCheckout}, so nothing landed.`);
    if (opts.expectBase && realMain !== opts.expectBase) {
      return fail(`${MAIN} moved after approval (expected ${opts.expectBase.slice(0, 9)}, found ${realMain.slice(0, 9)}), so nothing ran. Run tb land again.`);
    }

    const parentRoot = opts.sealedRoot ?? os.tmpdir();
    fs.mkdirSync(parentRoot, { recursive: true });
    if (opts.sealedRoot) sweepStaleSealedRuns(opts.sealedRoot);
    runDir = path.join(parentRoot, `run-${crypto.randomUUID()}`);
    fs.mkdirSync(runDir, { recursive: true });

    // Standalone repo (NO `--shared`, NO `alternates`) matching the source
    // repo's object format (SHA-1 or SHA-256, #23), with strict fsck on fetch
    // + explicit object-hash verification so swapped loose objects in
    // `<common>/objects` cannot execute unapproved bytes (#8), no source tags
    // are imported (#10), and no stale locks or poisoned caches persist (#13/#16/#19).
    const objectFormat = (await gitOut(t.mainCheckout, ['rev-parse', '--show-object-format'])) || (expected.length === 64 ? 'sha256' : 'sha1');
    const initArgs = ['init', '-q', '--template=', ...(objectFormat === 'sha256' ? ['--object-format=sha256'] : [])];
    if (!(await git(runDir, initArgs)).ok) {
      return fail(`Couldn't initialize sealed checkout at ${runDir}, so nothing landed.`);
    }
    await git(runDir, ['config', '--local', 'fetch.fsckObjects', 'true']);
    await git(runDir, ['config', '--local', 'transfer.fsckObjects', 'true']);
    await copyLocalGitIdentity(t.mainCheckout, runDir);

    const fetchTargets = realMain === expected ? [realMain] : [realMain, expected];
    const fetchedIn = await git(runDir, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', common, ...fetchTargets]);
    if (!fetchedIn.ok) {
      return fail(`Couldn't verify and fetch commits into sealed checkout: ${firstLine(fetchedIn.stderr || fetchedIn.stdout)}`);
    }
    try {
      await verifyGitObjects(runDir, fetchTargets, false);
    } catch (e) {
      return fail(`Object verification failed for approved commit ${expected.slice(0, 9)}: ${(e as Error).message}`);
    }

    if (!(await git(runDir, ['update-ref', `refs/heads/${MAIN}`, realMain])).ok) {
      return fail(`Couldn't sync ${MAIN} in sealed checkout, so nothing landed.`);
    }
    const pinnedBranch = 'tb-land-pinned';
    if (!(await git(runDir, ['checkout', '-q', '-f', '-B', pinnedBranch, expected])).ok) {
      return fail(`Couldn't check out approved commit ${expected.slice(0, 9)} in sealed checkout, so nothing landed.`);
    }

    // Rewrite internal sealed branch/path names back to the user's real branch
    // and worktree in any messages prepare() emits (#20).
    const rewriteMsg = (line: string): string => line.replaceAll(runDir!, t.path).replaceAll(pinnedBranch, t.branch);
    const sealedTarget: LandTarget = { path: runDir, branch: pinnedBranch, mainCheckout: t.mainCheckout };
    const ready = await prepare(
      sealedTarget,
      (l) => out(rewriteMsg(l)),
      (l) => err(rewriteMsg(l)),
      opts.despiteRed ? undefined : opts.hold,
      opts.allowFormat,
    );
    if (typeof ready === 'number') {
      // If prepare() dropped all branch commits as already on main (exit 0),
      // advance t.path safely onto realMain so the next tb land doesn't loop (#20).
      if (ready === 0 && !opts.dryRun) await advanceWorktreeSafely(t, common, expected, realMain, out);
      return ready;
    }
    const checked = ready.commit;
    const main = ready.base;

    const patchAfter = await patchFolderChanges(runDir, checked);
    if (!patchAfter || patchAfter.length) {
      return fail(`The prepared commit touches .threadbear/ patch files, so nothing landed.`);
    }

    let check: string | undefined;
    try {
      check = opts.readCheck ? await opts.readCheck() : t.check;
    } catch (e) {
      return fail(`Couldn't read the repo's patches for its check: ${(e as Error).message}`);
    }
    const [checkedTree, mainTree] = check
      ? await Promise.all([gitOut(runDir, ['rev-parse', `${checked}^{tree}`]), gitOut(runDir, ['rev-parse', `${main}^{tree}`])])
      : [undefined, undefined];
    const skipCheck = Boolean(check && checkedTree && mainTree && /^[0-9a-f]{40,64}$/.test(checkedTree) && checkedTree === mainTree);
    if (skipCheck) out(`No files changed from ${MAIN}; skipping the check.`);

    if (check && !skipCheck) {
      const problem = await findUnusedExportsProblem(sealedTarget, ready, check);
      if (problem) return fail(rewriteMsg(problem));
      if (opts.setup) {
        const setupRes = await runCheck(opts.setup, runDir, opts.shell, {}, landLimits.checkMaxMs, landLimits.checkWallMaxMs);
        if (!setupRes.ok) {
          return fail(
            `Worktree setup failed in sealed checkout${setupRes.code !== undefined ? ` (exit ${setupRes.code})` : ''}, so ${MAIN} wasn't touched. The last lines of its output:`,
            '',
            ...setupRes.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
          );
        }
      }
      out(`Running the check: ${check}`);
      setRunning(common, { startedAt: Date.now(), branches: [t.branch], pid: process.pid, entries: [] });
      const r = await runCheck(check, runDir, opts.shell, { ...(opts.full ? { THREADBEAR_CHECK_FRESH: '1' } : {}) }, landLimits.checkMaxMs, landLimits.checkWallMaxMs);
      setRunning(common, undefined);
      const intact = r.ok &&
        (await gitOut(runDir, ['rev-parse', 'HEAD'])) === checked &&
        (await gitOut(runDir, ['status', '--porcelain', '--untracked-files=all'])) === '';
      logCheckTimes(timesFile, {
        at: new Date().toISOString(),
        branch: t.branch,
        commit: checked,
        ok: r.ok,
        ...(r.ok ? {} : { exit: r.code }),
        seconds: Math.round(r.durationMs / 1000),
        ...wait,
        checkGapSeconds: r.checkGapSeconds,
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...parseCheckTimes(r.text),
        ...(opts.checkHere ? { here: true } : {}),
        check,
        ...(intact ? { intact: true } : {}),
      });
      if (!r.ok && (r.code === CHECK_HOSTS_UNAVAILABLE || r.code === CHECK_HOSTS_OFFLINE)) {
        return fail(
          `No check host could run the check, so ${MAIN} wasn't touched. That's the hosts' trouble, not this landing. The last lines of its output:`,
          '',
          ...r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
          '',
          'Run tb land again: the lines above say which host and why.',
        );
      }
      if (!r.ok) {
        return fail(
          `The check failed${r.code !== undefined ? ` (exit ${r.code})` : ''}, so ${MAIN} wasn't touched. The last lines of its output:`,
          '',
          ...r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
          '',
          'Fix it, commit, and run tb land again.',
        );
      }
      if (!intact) {
        return fail(`The sealed checkout changed while the check ran, so nothing landed.`);
      }
      out(`The check passed (${Math.round(r.durationMs / 1000)} s).`);
    }

    if (opts.hold && !opts.despiteRed && !opts.dryRun) {
      const held = await holdFor(runDir, main, checked, opts.hold);
      if (held) return fail(held);
    }

    if (opts.dryRun) {
      out(`Would land on ${MAIN} in ${t.mainCheckout}:`);
      out(ready.commits);
      return 0;
    }

    // Bring checked commit objects from the sealed clone into mainCheckout,
    // verify object integrity, fast-forward main, and confirm the checked-out
    // bytes on disk match the sealed clone (#8).
    const fetchedOut = await git(t.mainCheckout, ['fetch', '-q', '--no-tags', runDir, checked]);
    if (!fetchedOut.ok) {
      return fail(`Couldn't copy checked commit ${checked.slice(0, 9)} from sealed checkout into ${t.mainCheckout}: ${firstLine(fetchedOut.stderr || fetchedOut.stdout)}`);
    }
    try {
      await verifyGitObjects(t.mainCheckout, [checked], false);
    } catch (e) {
      return fail(`Object verification failed in ${t.mainCheckout} before moving ${MAIN}: ${(e as Error).message}`);
    }

    const unready = await mainNotReady(t.mainCheckout);
    if (unready) return fail(unready);
    const before = await gitOut(t.mainCheckout, ['rev-parse', `refs/heads/${MAIN}`]);
    if (!before || before !== realMain) {
      return fail(`${MAIN} moved while this ran, so nothing landed. Run tb land again.`);
    }
    if (opts.home && isHeldUnvouched(opts.home, t.mainCheckout, before)) {
      return fail(`Automatic self-update is paused on ${MAIN} (${before.slice(0, 9)}) because it moved while a thread below Full access was running. Inspect ${MAIN} and run "tb updates approve ${before.slice(0, 9)}" from a terminal before landing on top of it.`);
    }
    // Stamp before fast-forwarding so watchMainRef firing immediately after the
    // ref move sees the commit as vouched (Opus #9).
    if (opts.home) recordLandedMain(opts.home, t.mainCheckout, checked, 'land');
    const merge = await git(t.mainCheckout, ['merge', '--ff-only', checked]);
    if (!merge.ok) {
      const text = merge.stderr + merge.stdout;
      const files = overwrittenFiles(text);
      if (files.length) {
        return fail(
          `The main checkout at ${t.mainCheckout} has uncommitted changes in files this would change, so nothing landed:`,
          ...files.map((f) => `  ${f}`),
          `Commit or move those changes there (someone else may be working on them), then run tb land again.`,
        );
      }
      if (/fast-forward/i.test(text)) return fail(`${MAIN} moved while this ran, so nothing landed. Run tb land again.`);
      return fail(`git merge --ff-only ${t.branch} failed in ${t.mainCheckout}, so nothing landed: ${firstLine(text)}`);
    }
    const after = await gitOut(t.mainCheckout, ['rev-parse', `refs/heads/${MAIN}`]);
    const logged = await gitOut(t.mainCheckout, ['reflog', '-1', '--format=%H', `refs/heads/${MAIN}`]);
    const onMain = await gitOut(t.mainCheckout, ['symbolic-ref', '-q', 'HEAD']);
    if (after !== checked || logged !== checked || onMain !== `refs/heads/${MAIN}`) {
      return fail(
        `git merge --ff-only in ${t.mainCheckout} finished, but ${MAIN} is at ${after?.slice(0, 9) ?? 'nothing git can read'} (was ${before.slice(0, 9)}), not the checked ${checked.slice(0, 9)}, and HEAD there is ${onMain || 'detached'}. Nothing landed.`,
        `Something else is working in the main checkout. Look at git status and git reflog there, then run tb land again.`,
      );
    }
    const byteMismatch = await verifyMergedWorktreeBytes(t.mainCheckout, runDir, before, checked);
    if (byteMismatch) {
      // Use --keep rather than --hard so any unrelated tracked edits in
      // mainCheckout that fast-forward preserved are never destroyed (#21).
      await git(t.mainCheckout, ['reset', '-q', '--keep', before]);
      return fail(`Main checkout files did not match the verified sealed tree after fast-forward (${byteMismatch}); reverted ${MAIN} to ${before.slice(0, 9)}.`);
    }

    await advanceWorktreeSafely(t, common, expected, checked, out);

    out(`Landed on ${MAIN} in ${t.mainCheckout}:`);
    out(ready.commits);
    if (opts.push) {
      try {
        await pushMain({ mainCheckout: t.mainCheckout, common, check, shell: opts.shell, timesFile, out, home: opts.home });
      } catch (e) {
        out(`Landed, but ${MAIN} wasn't pushed to GitHub: ${(e as Error).message}`);
      }
    }
    return 0;
  } finally {
    if (runDir) fs.rmSync(runDir, { recursive: true, force: true });
    await release();
  }
}

// The hosts a landing asked for, as check.sh would take them (an ssh host
// name each, comma-separated), or undefined for none.
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
function askedHosts(v: string | undefined): string[] {
  return (v ?? '').split(',').map((h) => h.trim()).filter((h) => HOST_NAME.test(h));
}
// Whether check.sh would send a check to a host, as it picks one:
// THREADBEAR_CHECK_HOST when it's set (set and empty means none), or else
// runner.json's checkHosts, or its checkHost.
export function checkHostSet(env: NodeJS.ProcessEnv, json: { checkHost?: unknown; checkHosts?: unknown }): boolean {
  // In the environment, a split check's <linux>+<mac> pair counts too, as
  // check-remote.sh takes it there. runner.json's entries are plain host
  // names only, as check.sh reads them: one it would drop mustn't count
  // here, or a group's check would run on this machine (Codex's and
  // Gemini's reviews, 21 Dec 2026).
  if (env.THREADBEAR_CHECK_HOST !== undefined) {
    return env.THREADBEAR_CHECK_HOST.split(',').some((h) => {
      const parts = h.trim().split('+');
      return parts.length <= 2 && parts.every((p) => HOST_NAME.test(p));
    });
  }
  const h = Array.isArray(json.checkHosts) ? json.checkHosts : [json.checkHost];
  return h.some((x) => typeof x === 'string' && HOST_NAME.test(x));
}
// Where a check ran, as its "Checking on" line says: a host, or a split
// check's <linux>+<mac> pair (scripts/check-remote.sh, split_run), which
// check-remote.sh takes as the host list and routes each step back to the
// host of the pair it ran on.
const CHECKED_ON = /^[A-Za-z0-9][A-Za-z0-9._@-]*(\+[A-Za-z0-9][A-Za-z0-9._@-]*)?$/;
// Whether a run of what failed went where the group's check ran it: the same
// host, or for a pair, the pair or one host of it (a run of steps of one kind
// goes only to that kind's host of the pair).
export function sameCheckHost(ran: string | undefined, groupRan: string | undefined): boolean {
  if (ran === groupRan) return true;
  if (!ran || !groupRan || !groupRan.includes('+')) return false;
  return groupRan.split('+').includes(ran);
}
// A group's check runs in the holder's tb, with the holder's environment, so
// what the others asked for went nowhere: on 13 Nov a landing that set
// THREADBEAR_CHECK_HOST=cloud to keep off Tinker Desk's long builds was
// checked there, in another thread's group. Each entry keeps what its own
// tb asked for, and the group's check gets them all, in line order after the
// holder's, as THREADBEAR_CHECK_PREFER: scripts/check-remote.sh tries those
// hosts first and keeps the rest of its list behind them, so a group that
// needs a Mac still finds one.
export function checkPreference(own: string | undefined, others: (string | undefined)[]): string | undefined {
  const all = [...askedHosts(own), ...others.flatMap(askedHosts)];
  return all.length ? [...new Set(all)].join(',') : undefined;
}

// How many lines of a failed check's output are shown.
const CHECK_TAIL_LINES = 40;

// `tb land`: refuses with uncommitted changes, rebases on main, runs the
// check, fast-forwards main in its checkout and prints what landed.
// Returns the exit code. Every refusal leaves main as it was.
//
// One landing at a time holds the repo's lock, through its check and the
// fast-forward, so main only ever moves to a commit whose check passed. But
// the ones waiting don't each wait for a check of their own (12 Nov: a dozen
// in the line, 40 minutes and more each): a landing joins the queue
// (land-queue.ts) before it waits, and whoever holds the lock checks all
// that are waiting together with its own, stacked on main in the order they
// came, and lands them all at once. A failed group check is narrowed down by
// halves (docs/thread-worktrees.md, "Landing together").
export async function land(t: LandTarget, opts: LandOptions = {}): Promise<number> {
  const out = opts.out ?? ((l: string) => process.stdout.write(l + '\n'));
  const err = opts.err ?? ((l: string) => process.stderr.write(l + '\n'));
  const commonRel = await gitOut(t.path, ['rev-parse', '--git-common-dir']);
  if (!commonRel) {
    err(`${t.path} isn't a git checkout, so there's nothing to land.`);
    return 1;
  }
  const common = path.resolve(t.path, commonRel);
  const gitDir = path.resolve(t.path, (await gitOut(t.path, ['rev-parse', '--git-dir'])) ?? commonRel);
  const timesFile = path.join(common, LAND_TIMES_FILE);
  const asked = Date.now();

  // One tb land at a time in a worktree: it rebases before taking the
  // repo's lock now, and two at once would abort each other's rebase.
  let mineOnly: () => Promise<void>;
  const wtStop = new AbortController();
  let wtStoppedCode: number | undefined;
  let wtFallbackTimer: NodeJS.Timeout | undefined;
  let wtTimedOut: 'active' | 'wall' | undefined;
  let wtWatch: NodeJS.Timeout | undefined;
  const onWtSignal = (signal: NodeJS.Signals): void => {
    if (wtStoppedCode !== undefined) return;
    wtStoppedCode = 128 + (os.constants.signals[signal] ?? 15);
    err(`tb land was stopped (${signal}) while waiting for another tb land in this worktree.`);
    wtStop.abort();
    wtFallbackTimer = setTimeout(() => process.exit(wtStoppedCode), 3_000);
    wtFallbackTimer.unref();
  };
  const wtSignals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (opts.sayWhenStopped) for (const s of wtSignals) process.once(s, onWtSignal);
  try {
    const now = await holdLock(path.join(gitDir, 'threadbear-land-worktree.lock'), false);
    if (wtStoppedCode !== undefined) {
      if (now) await now();
      return wtStoppedCode;
    }
    if (now) mineOnly = now;
    else {
      out('Another tb land is running in this worktree; waiting for it to finish...');
      const activeLimit = landLimits.waitMaxMs > 0 ? landLimits.waitMaxMs : Infinity;
      const wallLimit = landLimits.waitWallMaxMs > 0 ? landLimits.waitWallMaxMs : Infinity;
      const minLimit = Math.min(activeLimit, wallLimit);
      if (Number.isFinite(minLimit)) {
        const pollMs = Math.max(25, Math.min(SLEEP_TICK_MS, landLimits.goneMs, Math.floor(minLimit / 4)));
        const wtClock = createActiveClock(Date.now(), Math.min(SLEEP_TICK_MS, Math.max(50, pollMs)));
        wtWatch = setInterval(() => {
          const sample = wtClock.sample();
          if (landLimits.waitMaxMs > 0 && sample.activeMs >= landLimits.waitMaxMs) {
            wtTimedOut = 'active';
            if (wtWatch) clearInterval(wtWatch);
            wtWatch = undefined;
            wtStop.abort();
          } else if (landLimits.waitWallMaxMs > 0 && sample.wallMs >= landLimits.waitWallMaxMs) {
            wtTimedOut = 'wall';
            if (wtWatch) clearInterval(wtWatch);
            wtWatch = undefined;
            wtStop.abort();
          }
        }, pollMs);
      }
      const waited = await holdLock(path.join(gitDir, 'threadbear-land-worktree.lock'), true, wtStop.signal);
      if (wtWatch) {
        clearInterval(wtWatch);
        wtWatch = undefined;
      }
      if (wtStoppedCode !== undefined) {
        if (waited) await waited();
        return wtStoppedCode;
      }
      if (wtTimedOut) {
        if (waited) await waited();
        const limitMs = wtTimedOut === 'active' ? landLimits.waitMaxMs : landLimits.waitWallMaxMs;
        const kind = wtTimedOut === 'wall' ? ' (wall time)' : '';
        err(`Timed out waiting for another tb land in this worktree after ${Math.round(limitMs / 60_000)} min${kind}. Check for a stuck or suspended tb land process in ${t.path}, then run tb land again.`);
        return 1;
      }
      if (!waited) {
        err(`Couldn't lock the worktree for landing.`);
        return 1;
      }
      mineOnly = waited;
    }
  } catch (e) {
    err(`Couldn't lock the worktree for landing: ${(e as Error).message}`);
    return 1;
  } finally {
    if (wtWatch) clearInterval(wtWatch);
    for (const s of wtSignals) process.removeListener(s, onWtSignal);
    if (wtFallbackTimer) clearTimeout(wtFallbackTimer);
  }
  let entry: QueueEntry | undefined;
  let entryHeld: (() => Promise<void>) | undefined;
  let keepEntry = false;
  try {
    const unrecovered = await recoverDetached(t, gitDir, out, err);
    if (unrecovered !== undefined) return unrecovered;
    await recoverLandedFor(t, common, out);
    if (opts.expectCommit) return await landPinned(t, opts, common, timesFile, asked, out, err);

    // Refusals, and conflicts with main as it is now, come straight away
    // rather than after the wait. It's done again with the lock held, as
    // main will have moved.
    const ready = await prepare(t, out, err, opts.despiteRed ? undefined : opts.hold, opts.allowFormat);
    if (typeof ready === 'number') return ready;

    let check: string | undefined;
    try {
      check = opts.readCheck ? await opts.readCheck() : t.check;
    } catch (e) {
      err(`Couldn't read the repo's patches for its check: ${(e as Error).message}`);
      return 1;
    }
    // Asking for a check host, or for none, is a second look elsewhere.
    const lookAgain = opts.again || opts.full || (opts.checkHost ?? process.env.THREADBEAR_CHECK_HOST) !== undefined;
    const failed = lookAgain ? undefined : failedBefore(timesFile, ready, check);
    const problem = (failed && (await stillAsAsked(t, ready)) ? failed : undefined) ??
      (await findUnusedExportsProblem(t, ready, check)) ??
      (opts.again ? undefined : await quickGuardsProblem(t, ready, timesFile, check));
    if (problem) {
      // A stopped tb may have left this very commit for another holder.
      // Don't let it rejoin a later batch after we refused it here.
      const carried = opts.dryRun ? [] : waiting(common, Date.now(), { dropSuperseded: false });
      for (const old of carried) {
        if (old.branch !== t.branch || old.path !== t.path || (await ownerWaiting(common, old))) continue;
        // A holder already checking it finishes that check. If it times
        // out, this entry must not be picked up again.
        leaveQueue(common, old.id);
      }
      err(problem);
      return 1;
    }

    // A dry run, and a branch with a merge on it (it's merged with main,
    // never replayed onto others), are never put in someone else's check.
    // The entry carries the check this branch asks for: only landings that
    // ask for the same one are checked together. Its own lock says its tb
    // is still there (a pid can be reused; a lock dies with its holder).
    if (!opts.dryRun && !ready.hasMerge) {
      let pendingId: string | undefined;
      try {
        const checkHost = askedHosts(opts.checkHost ?? process.env.THREADBEAR_CHECK_HOST).join(',');
        // Inspect any dead carried entries for this branch BEFORE publishing
        // our live JSON entry, so a concurrent waiting() cannot drop the old
        // entry as superseded before we inherit its carry state (Codex review).
        const inRunning = readRunning(common)?.entries ?? [];
        const superseded: QueueEntry[] = [];
        let inheritedFrom: { id: string; fields: Partial<Pick<QueueEntry, 'inCheckAt' | 'limit' | 'limitAt' | 'ordinaryAt' | 'carriedFails'>> } | undefined;
        const count = async (base: string, commit: string): Promise<string | undefined> =>
          gitOut(t.path, ['rev-list', '--count', `${base}..${commit}`]);
        for (const other of waiting(common, Date.now(), { dropSuperseded: false })) {
          if (other.branch !== t.branch || inRunning.includes(other.id) || (await ownerWaiting(common, other))) continue;
          // Only when it asks for just what was checked: the same commits,
          // as they were or rebased (stillAsked), and nothing more. A
          // rewritten branch, or more on top, hasn't been in a check, so
          // it earns its own mark (Codex's review).
          const same = ready.commit === other.commit ||
            ((await stillAsked(t.path, other)) && (await count(ready.base, ready.commit)) === (await count(other.base, other.commit)));
          if (same && isCarried(other)) {
            const kept = {
              inCheckAt: other.inCheckAt,
              limit: other.limit,
              limitAt: other.limitAt,
              ordinaryAt: other.ordinaryAt,
              carriedFails: other.carriedFails,
            };
            inheritedFrom = {
              id: other.id,
              fields: Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== undefined)),
            };
          }
          superseded.push(other);
        }
        // Acquire the entry lock BEFORE writing the JSON file so stackWaiting()
        // can never see our JSON before ownerWaiting() sees the lock held.
        fs.mkdirSync(queueDir(common), { recursive: true });
        pendingId = newQueueEntryId();
        entryHeld = await holdLock(entryLockFile(common, pendingId), false);
        if (!entryHeld) throw new Error('entry lock taken');
        // Re-verify the carried entry still exists and is carried right before
        // publishing so we never resurrect one dropped at CARRIED_MAX_FAILS.
        let inherited: Partial<Pick<QueueEntry, 'inCheckAt' | 'limit' | 'limitAt' | 'ordinaryAt' | 'carriedFails'>> = {};
        // One with no check host is never in a group, so it carries no
        // group's marks: carried, it would sit in the line with nobody to
        // check it (Gemini's review).
        if (inheritedFrom && !opts.checkHere) {
          const fresh = readEntry(common, inheritedFrom.id);
          if (fresh && isCarried(fresh)) {
            const kept = {
              inCheckAt: fresh.inCheckAt,
              limit: fresh.limit,
              limitAt: fresh.limitAt,
              ordinaryAt: fresh.ordinaryAt,
              carriedFails: fresh.carriedFails,
            };
            inherited = Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== undefined));
          }
        }
        entry = joinQueue(common, {
          id: pendingId,
          branch: t.branch, path: t.path, base: ready.base, commit: ready.commit, check: check ?? null, checkFrom: opts.checkFrom ?? '',
          ...(checkHost ? { checkHost } : {}),
          ...(opts.despiteRed ? { fix: true } : {}),
          ...(opts.checkHere ? { here: true } : {}),
          // Read by scripts/sync-main.sh: only a landing that will push is
          // one it leaves GitHub's main to.
          ...(opts.push ? { push: true } : {}),
          ...inherited,
        });
        for (const other of superseded) leaveQueue(common, other.id);
      } catch {
        if (entry) leaveQueue(common, entry.id);
        await entryHeld?.();
        entryHeld = undefined;
        if (pendingId) fs.rmSync(entryLockFile(common, pendingId), { force: true });
        entry = undefined; // it still lands, by itself
      }
    }
    // Left out of its group meanwhile (findBroken): it stops waiting and
    // says why now, not after the checks of everyone still in the line.
    const refused = (): QueueEntry['refused'] => (entry ? readEntry(common, entry.id)?.refused : undefined);
    const landedMeanwhile = (): QueueEntry | undefined => {
      const now = entry && readEntry(common, entry.id);
      return now?.result ? now : undefined;
    };
    // A branch with a merge on it isn't rebased, so it's left to its turn.
    const clash = ready.hasMerge ? undefined : watchForClash(t, common, ready, entry);
    let clashed: string[] | undefined;
    let release: (() => Promise<void>) | undefined;
    const waitStop = new AbortController();
    let stoppedBySignal: { signal: NodeJS.Signals; inCheck: boolean; exitCode: number } | undefined;
    let stopFallbackTimer: NodeJS.Timeout | undefined;
    // Stopped while it waits (an agent's time limit, Ctrl-C): it's out of
    // the line, as nobody would hear how its landing went, so it says so in
    // what its thread reads. Aborting `waitStop` kills the waiting lockf child
    // cleanly so no orphaned lockf processes stay under launchd, and lets the
    // finally block release entryHeld/mineOnly and delete the entry .lock file.
    const stopped = (signal: NodeJS.Signals): void => {
      if (stoppedBySignal) return;
      const now = entry && readEntry(common, entry.id);
      const running = !!now && !now.result && !now.refused && !now.alone && !!readRunning(common)?.entries?.includes(now.id);
      const inCheck = !!now && (isCarried(now) || running);
      // Marked here too, in case the holder hasn't yet.
      if (now && running && now.inCheckAt === undefined) writeEntry(common, { ...now, inCheckAt: Date.now() });
      const said = now?.result
        ? `it had already landed with its group (${now.result.landed.slice(0, 9)} on ${MAIN}); its next tb land moves ${t.branch} there.`
        : inCheck
          ? `${t.branch} stays in the line, as it was in a group check: the landings after it carry it and land it once a check with it passes, unless ${t.branch} drops those commits first. Its next tb land says whether it landed, and lands it if not.`
          : `${t.branch} is out of the line and nothing of it landed. Run tb land again to rejoin (in the background, with a 2-hour timeout).`;
      if (entry && !now?.result && !inCheck) leaveQueue(common, entry.id);
      const exitCode = 128 + (os.constants.signals[signal] ?? 15);
      stoppedBySignal = { signal, inCheck: Boolean(now?.result || inCheck), exitCode };
      err(`tb land was stopped (${signal}) while it waited in the landing queue: ${said}`);
      waitStop.abort();
      // Safety net in case cleanup stalls on a wedged lock release.
      stopFallbackTimer = setTimeout(() => process.exit(exitCode), 3_000);
      stopFallbackTimer.unref();
    };
    const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    if (opts.sayWhenStopped) for (const s of signals) process.once(s, stopped);
    const wait = { waitedSeconds: 0, lockGapSeconds: 0 };
    let waitTimedOut = false;
    const waitingSince = Date.now();
    try {
      // Landed with its group meanwhile: it stops waiting too. The lock had
      // nothing left for it to do (its own worktree is moved below), and on
      // 24 Nov such waits sat about an hour while other groups took the lock
      // in turn.
      release = await lockLanding(
        wait,
        path.join(common, 'threadbear-land.lock'),
        out,
        () => waitingLine(common, timesFile, entry ?? { waitingSince }) + longWait(asked),
        () => !!refused() || !!landedMeanwhile() || !!(clashed ??= clash?.()),
        waitStop.signal,
        () => { waitTimedOut = true; },
      );
    } catch (e) {
      err(`Couldn't lock the repo for landing: ${(e as Error).message}`);
      return 1;
    } finally {
      for (const s of signals) process.removeListener(s, stopped);
      if (stopFallbackTimer) clearTimeout(stopFallbackTimer);
    }
    if (stoppedBySignal) {
      if (release) await release();
      if (stoppedBySignal.inCheck) keepEntry = true;
      return stoppedBySignal.exitCode;
    }
    if (waitTimedOut) {
      if (release) await release();
      const now = entry && readEntry(common, entry.id);
      if (now?.result) {
        opts.onLocked?.();
        return await landedByAnother(t, now, out);
      }
      if (now?.refused) {
        err(now.refused.text);
        return 1;
      }
      const running = !!now && !now.alone && !!readRunning(common)?.entries?.includes(now.id);
      const inCheck = !!now && (isCarried(now) || running);
      if (now && running && now.inCheckAt === undefined) writeEntry(common, { ...now, inCheckAt: Date.now() });
      if (inCheck) {
        keepEntry = true;
        err(`Timed out waiting for the landing lock after ${Math.round(landLimits.waitMaxMs / 60_000)} min, while ${t.branch} was already in a group check: it stays carried in the line and lands if that check passes. Run tb land again to check or retry.`);
      } else {
        err(`Timed out waiting for the landing lock after ${Math.round(landLimits.waitMaxMs / 60_000)} min: ${t.branch} left the line and nothing landed. Run tb land again.`);
      }
      return 1;
    }
    // Its tb gone just as the lock came: it stops before its check, unless
    // a check of it has already started (carried) or it has landed, which
    // go on as they would have (Gemini's review).
    const goesOn = (): boolean => {
      const now = entry && readEntry(common, entry.id);
      return !!now && (!!now.result || isCarried(now));
    };
    let unheard = false;
    if (release && opts.onLocked && !opts.onLocked()) unheard = true;
    if (release && unheard && !goesOn()) {
      await release();
      err(`tb land was stopped just as it got the landing lock, before its check: ${t.branch} is out of the line and nothing of it landed. Run tb land again to rejoin.`);
      return 129;
    }
    if (!release) {
      const landed = landedMeanwhile();
      if (landed) {
        // As once the lock comes: from here a stop doesn't cut moving the
        // branch short (Codex's and Gemini's reviews). It goes on even if
        // its tb has gone, as goesOn() lets a landed one.
        opts.onLocked?.();
        return await landedByAnother(t, landed, out);
      }
      err(refused()?.text ??
        (clashed && rebaseClash(t, clashed, `This was noticed while it waited in the line, as ${MAIN} had moved. Nothing was changed:`)) ??
        `${t.branch} was left out of its group's check, so nothing landed. Run tb land again.`);
      return 1;
    }
    try {
      const mine = entry && readEntry(common, entry.id);
      if (mine?.result) return await landedByAnother(t, mine, out);
      if (mine?.refused) {
        err(mine.refused.text);
        return 1;
      }
      // An earlier tb of this branch, killed, may have landed while this one
      // waited.
      await recoverLandedFor(t, common, out);
      const code = await landLocked(t, opts, { file: timesFile, wait, entryId: entry?.id }, common, gitDir, mine?.limit === undefined ? undefined : { limit: mine.limit, at: mine.limitAt });
      // Carried, with nobody to hear, and it didn't land: it stays in the
      // line for the holders after, as it would have a second earlier
      // (Gemini's review). A group it fails in refuses it in the end.
      if (code !== 0 && unheard && entry && isCarried(readEntry(common, entry.id) ?? entry)) keepEntry = true;
      return code;
    } finally {
      await release();
    }
  } finally {
    if (entry && !keepEntry) leaveQueue(common, entry.id);
    await entryHeld?.();
    if (entry) fs.rmSync(entryLockFile(common, entry.id), { force: true });
    await mineOnly();
  }
}

// What landed for a commit whose tb had gone by then (original commit ->
// landed tip), in the git common dir, so its next tb land moves its branch
// there before anything else, even if this one couldn't (the worktree was
// busy or had changes). Otherwise that tb land would rebase the original
// again, and a commit made empty on purpose would land twice.
const landedForDir = (common: string): string => path.join(common, 'threadbear-land-done');

function writeLandedFor(common: string, commit: string, landed: string): void {
  try {
    fs.mkdirSync(landedForDir(common), { recursive: true });
    fs.writeFileSync(path.join(landedForDir(common), commit), landed);
    // Old ones go: a branch moved on long since won't match them.
    const old = Date.now() - 7 * 24 * 3600_000;
    for (const f of fs.readdirSync(landedForDir(common))) {
      const file = path.join(landedForDir(common), f);
      if (fs.statSync(file).mtimeMs < old) fs.rmSync(file, { force: true });
    }
  } catch {
    // moveGoneBranch still tries.
  }
}

// Whether a note says `commit` landed, as something now on main.
async function landedFor(cwd: string, common: string, commit: string, main: string): Promise<boolean> {
  let landed: string;
  try {
    landed = fs.readFileSync(path.join(landedForDir(common), commit), 'utf8').trim();
  } catch {
    return false;
  }
  return /^[0-9a-f]{40,64}$/.test(landed) && (await git(cwd, ['merge-base', '--is-ancestor', landed, main])).ok;
}

async function recoverLandedFor(t: LandTarget, common: string, out: (line: string) => void): Promise<void> {
  const head = await gitOut(t.path, ['rev-parse', 'HEAD']);
  if (!head || !/^[0-9a-f]{40,64}$/.test(head)) return;
  const file = path.join(landedForDir(common), head);
  let landed: string;
  try {
    landed = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return;
  }
  // A note left by an older tb land for a commit that landed as it was:
  // the branch is already there.
  if (landed === head) {
    fs.rmSync(file, { force: true });
    return;
  }
  if ((await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) !== t.branch) return;
  if (!(await git(t.path, ['merge-base', '--is-ancestor', landed, `refs/heads/${MAIN}`])).ok) return;
  if ((await git(t.path, ['reset', '-q', '--keep', landed])).ok) {
    out(`An earlier tb land of ${t.branch} landed while its tb was stopped; the branch is moved to what landed.`);
    fs.rmSync(file, { force: true });
  }
}

// A landed entry's branch, moved to what landed for an owner that's gone,
// with that worktree's own tb land lock held, and only while it's clean and
// still on what it asked to land.
async function moveGoneBranch(e: QueueEntry, landed: string): Promise<void> {
  const gitDir = await gitOut(e.path, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return;
  let release: (() => Promise<void>) | undefined;
  try {
    release = await holdLock(path.join(gitDir, 'threadbear-land-worktree.lock'), false);
  } catch {
    return;
  }
  if (!release) return; // a new tb land there sees to it
  try {
    if ((await gitOut(e.path, ['rev-parse', 'HEAD'])) === e.commit &&
        (await gitOut(e.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) === e.branch &&
        (await gitOut(e.path, ['status', '--porcelain', '--untracked-files=all'])) === '') {
      // The note stays: another worktree on the same commit may still need
      // it (Codex's review, 13 Nov). Old ones go after a week.
      await git(e.path, ['reset', '-q', '--keep', landed]);
    }
  } finally {
    await release();
  }
}

const entryLockFile = (common: string, id: string): string => path.join(queueDir(common), `${id}.lock`);

// Whether an entry's tb is still waiting for its answer: it holds its
// entry's lock until it exits.
async function ownerWaiting(common: string, e: QueueEntry): Promise<boolean> {
  if (!fs.existsSync(entryLockFile(common, e.id))) return false;
  const now = readEntry(common, e.id);
  if (!now || now.result || now.refused) return false;
  try {
    const free = await holdLock(entryLockFile(common, e.id), false);
    if (!free) return true;
    await free();
    return false;
  } catch {
    return false;
  }
}

// A commit as tb land compares it across a rebase: its author, message and
// change, exactly, less only what a rebase moves (hunk positions, blob
// ids). Not git's patch id, which ignores whitespace and the message, so an
// amend that changed only those would pass for the same (Codex's review).
// Context lines that changed underneath still differ: that's then taken for
// a rewrite, which only costs a check.
async function asMade(cwd: string, c: string): Promise<string | undefined> {
  const meta = await git(cwd, ['log', '-1', '--format=%an%x00%ae%x00%B', c]);
  const diff = await git(cwd, ['diff-tree', '-p', '--binary', '--no-color', '--no-ext-diff', '--no-renames', '--no-commit-id', '--root', c]);
  if (!meta.ok || !diff.ok) return undefined;
  return `${meta.stdout}\0${diff.stdout.split('\n').filter((l) => !l.startsWith('@@') && !l.startsWith('index ')).join('\n')}`;
}

// The commits a landing asked to land, oldest first, or undefined if git
// can't say.
async function askedCommits(cwd: string, e: QueueEntry): Promise<string[] | undefined> {
  const list = await gitOut(cwd, ['rev-list', '--reverse', '--no-merges', `${e.base}..${e.commit}`]);
  return list === undefined ? undefined : list.split('\n').filter(Boolean);
}

// Whether each of `asked` was made again, as it was (asMade), among the
// commits of `range`.
async function madeAgainIn(cwd: string, asked: string[], range: string): Promise<boolean> {
  if (!asked.length) return false;
  // Subjects as git prints them, untrimmed: only commits with one of the
  // asked ones are read in full.
  const listed = await git(cwd, ['log', '--no-merges', '--format=%H%x00%s', range]);
  if (!listed.ok) return false;
  const subjects = new Map<string, string>();
  for (const c of asked) {
    const s = await git(cwd, ['log', '-1', '--format=%s', c]);
    if (!s.ok) return false;
    subjects.set(c, s.stdout.replace(/\n$/, ''));
  }
  const wantedSubjects = new Set(subjects.values());
  const candidates = listed.stdout.split('\n').map((l) => l.split('\0')).filter(([h, sub]) => h && sub !== undefined && wantedSubjects.has(sub)).map(([h]) => h);
  if (candidates.length < asked.length) return false;
  const wanted = new Map<string, number>();
  for (const c of asked) {
    const made = await asMade(cwd, c);
    if (made === undefined) return false;
    wanted.set(made, (wanted.get(made) ?? 0) + 1);
  }
  let left = asked.length;
  for (const c of candidates) {
    const made = await asMade(cwd, c);
    const n = made === undefined ? 0 : wanted.get(made) ?? 0;
    if (!n) continue;
    wanted.set(made!, n - 1);
    if (--left === 0) return true;
  }
  return false;
}

// Whether what a landing asked to land is on main already, landed by its
// next tb land or with another group: as it was, or made again on it.
async function landedOn(cwd: string, e: QueueEntry, main: string): Promise<boolean> {
  if ((await git(cwd, ['merge-base', '--is-ancestor', e.commit, main])).ok) return true;
  const asked = await askedCommits(cwd, e);
  return !!asked && (await madeAgainIn(cwd, asked, `${e.base}..${main}`));
}

// Whether a landing whose tb has gone still asks for what it asked to land:
// its branch has those commits, as they were, with more on top, or made
// again as they were (asMade). On 23 Nov two passing group checks
// landed nothing because a member's agent, its tb killed, ran tb land
// again, and that rebased the branch before it waited: the same commits on
// a newer main. One whose branch was rewritten without them (amended,
// reset) asks for something else now. Nor one rebased with a commit made
// empty on purpose: its next tb land keeps that commit, as rebase does,
// and would land it again (Codex's review). Then it's checked again
// without, as before.
async function stillAsked(cwd: string, e: QueueEntry): Promise<boolean> {
  const tip = await gitOut(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${e.branch}`]);
  if (!tip || !/^[0-9a-f]{40,64}$/.test(tip)) return false;
  if (tip === e.commit) return true;
  const asked = await askedCommits(cwd, e);
  if (!asked?.length) return false;
  // Moved at all, even with only more on top: its next tb land's rebase
  // keeps an empty commit, and no note finds the new tip (Codex's review).
  for (const c of asked) {
    const tree = await gitOut(cwd, ['rev-parse', `${c}^{tree}`]);
    if (!tree || tree === (await gitOut(cwd, ['rev-parse', `${c}^^{tree}`]))) return false;
  }
  if ((await git(cwd, ['merge-base', '--is-ancestor', e.commit, tip])).ok) return true;
  // From its base, so one of them already on main (the branch rebased
  // onto it since) still counts (Gemini's review).
  return madeAgainIn(cwd, asked, `${e.base}..${tip}`);
}

// A group check runs with HEAD detached at the stack (landLocked). This
// marker, in the worktree's own git dir, says so while it runs; a tb killed
// partway leaves it, and the next tb land in the worktree (none can be
// running: it holds the worktree's lock) puts the branch back.
const detachedMarker = (gitDir: string): string => path.join(gitDir, 'threadbear-land-checking.json');

// Back on the branch from a group check's detached HEAD, `top` (the stack).
// Commits made there meanwhile go onto the branch first, as a rebase would
// carry them: on 13 Nov an agent committed its fix there while its group
// check ran, the next tb land checked the branch out, and the fix was left
// on no branch at all, silently, so the same check failed again. One that
// won't go on cleanly leaves HEAD where it is and says how to keep them.
// `top` is unknown only in a marker from before it was written down.
async function leaveStack(t: LandTarget, gitDir: string, own: string, top: string | undefined): Promise<{ ok: true; carried?: string } | { ok: false; reason: string }> {
  const head = await gitOut(t.path, ['rev-parse', 'HEAD']);
  const detached = (await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) === 'HEAD';
  if (!detached || !head) {
    const back = await git(t.path, ['checkout', '-q', t.branch]);
    return back.ok ? { ok: true } : { ok: false, reason: `${t.branch} couldn't be checked out in ${t.path}: ${firstLine(back.stderr || back.stdout)}` };
  }
  // A marker from before `top` was written down can't tell the stack from
  // commits made on it, so it never checks out over them (Codex, 13 Nov).
  if (!top) {
    return { ok: false, reason: `HEAD in ${t.path} is detached at ${head.slice(0, 9)}, and tb land can't tell whether commits were made on it. If any are yours, keep them (git log there, then git cherry-pick them onto ${t.branch}); then git checkout ${t.branch} there and run tb land again.` };
  }
  // The checkout, only from `from`: HEAD is read again just before, and the
  // reflog after says what it really moved from, as a commit can be made
  // in between (Codex, 13 Nov).
  const checkoutFrom = async (from: string, carried?: string): Promise<{ ok: true; carried?: string } | { ok: false; reason: string }> => {
    const pre = carried ? `${carried}\nBut ` : '';
    const now = await gitOut(t.path, ['rev-parse', 'HEAD']);
    if (now !== from) {
      return { ok: false, reason: `${pre}HEAD in ${t.path} moved to ${now?.slice(0, 9) ?? '?'} while tb land was putting ${t.branch} back, so it's left there. Keep anything of yours on it (git cherry-pick ${from.slice(0, 9)}..${now?.slice(0, 9) ?? 'HEAD'} onto ${t.branch}), then git checkout ${t.branch} and run tb land again.` };
    }
    const back = await git(t.path, ['checkout', '-q', t.branch]);
    if (!back.ok) return { ok: false, reason: `${pre}${t.branch} couldn't be checked out in ${t.path}: ${firstLine(back.stderr || back.stdout)}. Check it out there, then run tb land again.` };
    // This checkout's own entry, not whatever is newest by now (a hook's
    // commit after it, say): detached, git names where it moved from in full.
    const log = (await gitOut(t.path, ['reflog', 'show', '-n', '20', '--format=%gs', 'HEAD'])) ?? '';
    const left = /^checkout: moving from ([0-9a-f]{40,}) to /m.exec(log)?.[1];
    if (left !== from) {
      return { ok: false, reason: `${pre}A commit was made in ${t.path} just as ${t.branch} was checked out again, and it's on no branch now: ${left?.slice(0, 9) ?? 'see git reflog'}. Keep it with git cherry-pick ${from.slice(0, 9)}..${left?.slice(0, 9) ?? '<it>'}, then run tb land again.` };
    }
    return { ok: true, ...(carried ? { carried } : {}) };
  };
  if (head === top) return checkoutFrom(head);
  const keep = `Nothing was moved, so they're safe where HEAD is. To keep them: git checkout ${t.branch}, then git cherry-pick ${top.slice(0, 9)}..${head.slice(0, 9)} in ${t.path}, then run tb land again.`;
  const made = (await git(t.path, ['merge-base', '--is-ancestor', top, head])).ok
    ? await gitOut(t.path, ['rev-list', '--reverse', `${top}..${head}`])
    : undefined;
  if (made === undefined) {
    return { ok: false, reason: `HEAD in ${t.path} was moved off the checked group (${top.slice(0, 9)}) to ${head.slice(0, 9)} while tb land had it, so ${t.branch} wasn't checked out again, in case that has work of yours on it. Check out ${t.branch} there when it's safe, then run tb land again.` };
  }
  const list = made.split('\n').filter(Boolean);
  const merges = await gitOut(t.path, ['rev-list', '--merges', `${top}..${head}`]);
  const tip = merges === '' ? await pick(t.path, list, own) : undefined;
  const ids = (await gitOut(t.path, ['log', '--oneline', '--no-decorate', `${top}..${head}`])) ?? list.join('\n');
  if (!tip) {
    return { ok: false, reason: [`Commits were made in ${t.path} on top of the checked group, which isn't ${t.branch}, and they don't go onto ${t.branch} cleanly:`, ...ids.split('\n').map((l) => `  ${l}`), keep].join('\n') };
  }
  if (!(await git(t.path, ['update-ref', `refs/heads/${t.branch}`, tip, own])).ok) {
    return { ok: false, reason: [`Commits were made in ${t.path} on top of the checked group, and ${t.branch} couldn't be moved to take them:`, ...ids.split('\n').map((l) => `  ${l}`), keep].join('\n') };
  }
  // Those are on the branch now: if the checkout below stops, the next tb
  // land carries only what's past `head` (Codex, 13 Nov).
  try {
    if (fs.existsSync(detachedMarker(gitDir))) fs.writeFileSync(detachedMarker(gitDir), JSON.stringify({ branch: t.branch, own: tip, top: head }));
  } catch {
    // Then the next one stops and says what to keep, as with an old marker.
  }
  return checkoutFrom(head, `Commits made on the checked group while tb land had this worktree were moved onto ${t.branch}, as the group itself isn't yours to land:\n${ids.split('\n').map((l) => `  ${l}`).join('\n')}`);
}

// A number is the exit code to stop with: the branch couldn't be put back.
async function recoverDetached(t: LandTarget, gitDir: string, out: (line: string) => void, err: (line: string) => void): Promise<number | undefined> {
  let m: { branch?: string; own?: string; top?: string } | undefined;
  try {
    m = JSON.parse(fs.readFileSync(detachedMarker(gitDir), 'utf8'));
  } catch {
    return undefined;
  }
  if (m?.branch === t.branch && m.own &&
      (await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) === 'HEAD' &&
      (await gitOut(t.path, ['rev-parse', t.branch])) === m.own) {
    const r = await leaveStack(t, gitDir, m.own, typeof m.top === 'string' ? m.top : undefined);
    if (r.ok) {
      out(`An earlier tb land was stopped during a check with others' work; ${t.branch} is checked out again${r.carried ? '.' : ' as it was.'}`);
      if (r.carried) out(r.carried);
      fs.rmSync(detachedMarker(gitDir), { force: true });
      return undefined;
    }
    // Stop, keeping the marker, rather than land the branch without
    // commits made on the stack.
    err(`An earlier tb land was stopped during a check with others' work, and left HEAD detached at it. ${r.reason}`);
    return 1;
  }
  // Only once it no longer applies: on the branch again, or the branch
  // moved on by hand. Kept while it could still put things back.
  const on = await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (on !== 'HEAD' || (await gitOut(t.path, ['rev-parse', t.branch])) !== m?.own) fs.rmSync(detachedMarker(gitDir), { force: true });
  return undefined;
}

// Another landing's check took this one with it. Its branch is moved to
// the commits as they landed (rebased on the ones ahead), unless it's
// moved on since it asked: then the next tb land rebases what's new.
async function landedByAnother(t: LandTarget, e: QueueEntry, out: (line: string) => void): Promise<number> {
  const r = e.result!;
  const head = await gitOut(t.path, ['rev-parse', 'HEAD']);
  const on = await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const clean = (await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all'])) === '';
  out(`Landed on ${MAIN} in ${t.mainCheckout}, in one check with ${r.together.join(', ')}:`);
  out(r.commits);
  if (head === e.commit && on === t.branch && clean && (await git(t.path, ['reset', '-q', '--keep', r.landed])).ok) return 0;
  out(`${t.branch} has moved on since, so it's left as it is; the next tb land lands only what's new.`);
  return 0;
}

// Advisory locks are released by the OS, including when tb crashes. The
// holder exits when its parent's pipe closes; no PID files to go stale or
// delete under another waiter. Keep the lock file itself between runs.
// While it waits it says where it is in the line, and again every few
// minutes.
// An OS lock on `file`, held by a small child until released or this
// process exits; undefined if `wait` is false and someone else has it, or if
// `stop` fired while it waited.
const UNIX_LOCK_HOLDER = "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); process.stdout.write('locked');";

// Windows has neither flock nor lockf. Only one process can listen on a named
// pipe (libuv sets FILE_FLAG_FIRST_PIPE_INSTANCE), and Windows frees the name
// when that process ends, so listening holds the lock as flock would, with the
// same 'locked' signal and exit 75 on contention.
const WINDOWS_LOCK_HOLDER = `const [name, wait] = process.argv.slice(1);
let server;
process.stdin.resume();
process.stdin.on('end', () => {
  if (server && server.listening) server.close(() => process.exit(0));
  else process.exit(0);
});
const take = () => {
  server = require('node:net').createServer();
  server.once('error', (e) => {
    if (e.code !== 'EADDRINUSE') { process.stderr.write(e.message); process.exit(1); }
    if (wait !== '1') process.exit(75);
    setTimeout(take, 250);
  });
  server.listen(name, () => {
    process.stdout.write('locked');
  });
};
take();`;

export function windowsLockPipe(file: string): string {
  const key = crypto.createHash('sha256').update(path.win32.resolve(file).toLowerCase()).digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\threadbear-lock-${key}`;
}

export function lockHolderCommand(file: string, wait: boolean, platform: NodeJS.Platform = process.platform): { bin: string; args: string[] } {
  if (platform === 'win32') {
    return { bin: process.execPath, args: ['-e', WINDOWS_LOCK_HOLDER, windowsLockPipe(file), wait ? '1' : '0'] };
  }
  const mac = platform === 'darwin';
  // 75 is EX_TEMPFAIL for lockf, and explicitly chosen for flock. A
  // nonblocking try distinguishes contention from a slow Node startup.
  const args = mac ? ['-k', ...(wait ? [] : ['-t', '0'])] : ['-x', '-E', '75', ...(wait ? [] : ['-n'])];
  return { bin: mac ? '/usr/bin/lockf' : 'flock', args: [...args, file, process.execPath, '-e', UNIX_LOCK_HOLDER] };
}

const activeLockChildren = new Set<ReturnType<typeof spawn>>();
let lockExitHookRegistered = false;

function registerLockChild(child: ReturnType<typeof spawn>): void {
  activeLockChildren.add(child);
  if (!lockExitHookRegistered) {
    lockExitHookRegistered = true;
    process.once('exit', () => {
      for (const c of activeLockChildren) {
        try {
          if (c.exitCode === null) c.kill('SIGKILL');
        } catch {
          // Gone already.
        }
      }
      activeLockChildren.clear();
    });
  }
}

async function holdLock(file: string, wait: boolean, stop?: AbortSignal): Promise<(() => Promise<void>) | undefined> {
  if (stop?.aborted) return undefined;
  const cmd = lockHolderCommand(file, wait);
  const child = spawn(cmd.bin, cmd.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let killEscalation: NodeJS.Timeout | undefined;
  const killChild = (sig: NodeJS.Signals = 'SIGTERM'): void => {
    try {
      if (child.exitCode === null) child.kill(sig);
    } catch {
      // Gone already.
    }
  };
  registerLockChild(child);
  const closed = new Promise<void>((resolve) => child.once('close', () => {
    activeLockChildren.delete(child);
    if (killEscalation) clearTimeout(killEscalation);
    resolve();
  }));
  let errors = '';
  child.stderr.on('data', (d) => { errors += d; });
  const giveUp = (): void => {
    killChild('SIGTERM');
    killEscalation = setTimeout(() => killChild('SIGKILL'), 500);
    killEscalation.unref();
  };
  stop?.addEventListener('abort', giveUp);
  const acquired = await new Promise<boolean>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if ((!wait && code === 75) || stop?.aborted) resolve(false);
      else reject(new Error(errors.trim() || `landing lock exited (${code})`));
    });
    child.stdout.once('data', () => resolve(true));
  });
  // Stopped, even just as the lock came: the child was killed, and with it
  // the lock, so this must never be taken for holding it. (No await between
  // taking the listener off and asking: after this, nothing kills the child.)
  stop?.removeEventListener('abort', giveUp);
  if (stop?.aborted) {
    child.stdin.end();
    giveUp();
    await closed;
    return undefined;
  }
  if (!acquired) return undefined;
  return async () => {
    child.stdin.end();
    await closed;
  };
}

type LockWait = { waitedSeconds: number; lockGapSeconds: number };

// Undefined when `gone`, `externalStop`, or the wait timeout says there's
// nothing left to wait for.
async function lockLanding(
  timing: LockWait,
  file: string,
  out: (line: string) => void,
  where: () => string,
  gone: () => boolean = () => false,
  externalStop?: AbortSignal,
  onTimeout?: () => void,
): Promise<(() => Promise<void>) | undefined> {
  if (externalStop?.aborted) return undefined;
  const stop = new AbortController();
  const forwardAbort = (): void => stop.abort();
  externalStop?.addEventListener('abort', forwardAbort, { once: true });
  const startedAt = Date.now();
  const take = (wait: boolean) => holdLock(file, wait, wait ? stop.signal : undefined);
  try {
    const release = await take(false);
    if (release) return release;
    const say = (first: boolean) => {
      let line: string;
      try {
        line = where();
      } catch {
        line = '...';
      }
      out(`${first ? 'Waiting for another landing of this repo to finish' : 'Still waiting to land'}${line}`);
    };
    say(true);
    const waitClock = createActiveClock(Date.now(), Math.min(SLEEP_TICK_MS, Math.max(100, landLimits.goneMs)));
    const timer = setInterval(() => say(false), landLimits.progressMs);
    const watch = setInterval(() => {
      let is = false;
      try {
        is = gone();
      } catch {
        // Asked again next time.
      }
      if (is) {
        stop.abort();
        return;
      }
      const sample = waitClock.sample();
      if (
        (landLimits.waitMaxMs > 0 && sample.activeMs >= landLimits.waitMaxMs) ||
        (landLimits.waitWallMaxMs > 0 && sample.wallMs >= landLimits.waitWallMaxMs)
      ) {
        onTimeout?.();
        stop.abort();
      }
    }, landLimits.goneMs);
    try {
      return await take(true);
    } finally {
      clearInterval(timer);
      clearInterval(watch);
      const { wallMs, activeMs } = waitClock.sample();
      timing.lockGapSeconds = Math.round(Math.max(0, wallMs - activeMs) / 1000);
    }
  } finally {
    timing.waitedSeconds = Math.round(Math.max(0, Date.now() - startedAt) / 1000);
    externalStop?.removeEventListener('abort', forwardAbort);
  }
}

// A wait this long is near an agent's tool time limit (two hours for Claude
// Code's longest), which stops it and takes it out of the line, so it says so
// while there's still time to plan for it (18 Nov).
function longWait(asked: number, now = Date.now()): string {
  if (now - asked < landLimits.longWaitMs) return '';
  return ` It has waited ${Math.round((now - asked) / 60_000)} min: if what ran tb land stops it before it gets the lock (an agent's tool time limit), it leaves the line and says so, and needs running again. Once its check starts, it stays in the line whatever happens to what ran it, and lands when a check with it passes, unless its branch drops those commits first.`;
}

// How often a waiting landing says where it is, and looks for having been
// left out of its group; plus explicit timeouts for checks, lock waits,
// offline retries, and check rounds. Tests shorten them.
export const landLimits: {
  progressMs: number;
  goneMs: number;
  aloneMs?: number;
  aloneMinMs: number;
  aloneGraceMs: number;
  longWaitMs: number;
  checkMaxMs: number;
  checkWallMaxMs: number;
  waitMaxMs: number;
  waitWallMaxMs: number;
  offlineMaxMs: number;
  offlineRetryDelaysMs: readonly number[];
  maxRounds: number;
} = {
  progressMs: 3 * 60_000,
  goneMs: 5_000,
  aloneMinMs: 60_000,
  aloneGraceMs: 30_000,
  longWaitMs: 90 * 60_000,
  checkMaxMs: CHECK_MAX_MS,
  checkWallMaxMs: CHECK_WALL_MAX_MS,
  waitMaxMs: WAIT_LOCK_MAX_MS,
  waitWallMaxMs: WAIT_LOCK_WALL_MAX_MS,
  offlineMaxMs: OFFLINE_RETRY_MAX_MS,
  offlineRetryDelaysMs: OFFLINE_RETRY_DELAYS_MS,
  maxRounds: MAX_CHECK_ROUNDS,
};

// A passing check prints nothing of its own, so on 9 Nov finding out where
// landings spent their time meant scraping transcripts and running timed
// checks by hand, and a test that only passed on check.sh's second run went
// unseen. So each check leaves a line in `threadbear-land-times.log`, beside
// the landing lock (docs/thread-worktrees.md, "Where a landing's time goes").
export const LAND_TIMES_MAX_BYTES = 1024 * 1024;
export const LAND_TIMES_KEEP = 1000;

// why: a failed step's own words for how it failed, as far as the first
// semicolon of its line's note ("failed again on its own"), so the times log
// says what kind of failure each was without its output.
type CheckStep = { name: string; status: 'ok' | 'FAIL' | 'skip'; seconds?: number; secondRun?: string[]; why?: string };

// What a check's output says about where its time went, from check.sh's and
// check-remote.sh's own lines. Another repo's check just has no steps.
// here: its steps ran on this machine, as check.sh said when it fell back
// from hosts it couldn't reach, kept apart from host so nothing reads it as
// one. A landing with no check host set adds it itself (land): with no host
// line it can't be told here from a long output whose top was cut off.
type CheckTimes = { host?: string; here?: true; copySeconds?: number; hostWaitSeconds?: number; abandonedWaitSeconds?: number; stoppedEarly?: true; steps: CheckStep[] };
export function parseCheckTimes(text: string): CheckTimes {
  const found: CheckTimes = { steps: [] };
  let last: CheckStep | undefined;
  for (const line of text.split('\n')) {
    const host = /^Checking on (\S+) \((?:copied in (\d+)s)?/.exec(line);
    if (host) {
      // A run starting on a host: any steps before it are from a host that
      // dropped out partway (check-remote.sh goes to the next), not this run's.
      found.host = host[1];
      delete found.here;
      delete found.copySeconds;
      delete found.hostWaitSeconds;
      delete found.stoppedEarly;
      if (host[2] !== undefined) found.copySeconds = Number(host[2]);
      found.steps = [];
      last = undefined;
      continue;
    }
    // No host could take it, so check.sh runs it here (its own words): the
    // steps that follow weren't on a host, and the updater mustn't read
    // them as if they were (update.ts, passedLandCheck).
    if (/^So the checks run on this Mac instead\b/.test(line)) {
      found.here = true;
      delete found.host;
      delete found.copySeconds;
      delete found.hostWaitSeconds;
      delete found.stoppedEarly;
      found.steps = [];
      last = undefined;
      continue;
    }
    // The two halves of a split check can be waiting concurrently.
    // A queue we left still cost time, even when the check moved.
    // A split check reprints the final host's lines without the prefix.
    const abandoned = /^Left check host queue after (\d{1,9})s$/.exec(line);
    if (abandoned) found.abandonedWaitSeconds = (found.abandonedWaitSeconds ?? 0) + Number(abandoned[1]);
    const wait = /^Check host wait: (\d{1,9})s$/.exec(line);
    if (found.host && wait) found.hostWaitSeconds = Math.max(found.hostWaitSeconds ?? 0, Number(wait[1]));
    if (line === 'Quick check stopped before the slow steps.') found.stoppedEarly = true;
    const step = /^(ok|FAIL|skip)\s+(\S.*?)\s+(?:(\d+)s\b|\()(.*)$/.exec(line);
    if (step) {
      last = { name: step[2], status: step[1] as CheckStep['status'] };
      if (step[3] !== undefined) last.seconds = Number(step[3]);
      if (/passed on a second run/.test(step[4])) last.secondRun = [];
      // After the log's path, which has no spaces (check.sh's $LOGS).
      const note = last.status === 'FAIL' ? /^\s*\S+\s+\((.*)\)\s*$/.exec(step[4]) : null;
      const why = note?.[1].split(';')[0].trim().slice(0, 120);
      if (why) last.why = why;
      found.steps.push(last);
      continue;
    }
    const again = /^\s+✖ (.*?)(?: \([\d.]+ms\))?$/.exec(line);
    if (again && last?.secondRun) last.secondRun.push(again[1]);
  }
  return found;
}

// Never in a landing's way: anything that goes wrong here is only a line
// missing from a log. Not following a link and not waiting on a fifo, as
// opening one would hold the landing lock for good.
// `cut` false for a line written without the landing lock: cutting the log
// back rewrites it, and could lose a line the lock's holder adds meanwhile.
function logCheckTimes(file: string, entry: Record<string, unknown>, cut = true): void {
  try {
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o644);
    try {
      if (!fs.fstatSync(fd).isFile()) return;
      fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
      if (!cut || fs.fstatSync(fd).size <= LAND_TIMES_MAX_BYTES) return;
    } finally {
      fs.closeSync(fd);
    }
    // Only one landing at a time gets here: the landing lock is held.
    const kept = fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-LAND_TIMES_KEEP);
    fs.writeFileSync(file, `${kept.join('\n')}\n`);
  } catch {
    // See above.
  }
}

function rebaseClash(t: LandTarget, files: string[], how: string, hint = ''): string {
  return [
    `Rebasing ${t.branch} on ${MAIN} ran into conflicts in:`,
    ...files.map((f) => `  ${f}`),
    `${how} ${t.branch} is as it was and ${MAIN} wasn't touched.${hint || ` Run git rebase ${MAIN} in ${t.path}, sort out those files and finish the rebase.`} Then run tb land again.`,
  ].join('\n');
}

// A branch's commit as its own file has it, so asking every few seconds
// starts no git. Undefined when git has packed it away, until it next moves.
function branchInFile(common: string, branch: string): string | undefined {
  try {
    const id = fs.readFileSync(path.join(common, 'refs', 'heads', branch), 'utf8').trim();
    return /^[0-9a-f]{40,64}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

// The files that stop what `ready` asked to land from going onto `main`,
// only when prepare, run now, is sure to stop at them too. Undefined when it
// goes on, and whenever anything here can't tell: leaving the line for
// nothing costs far more than a clash its turn finds. Touches no worktree.
export async function clashesWith(t: LandTarget, common: string, ready: { base: string; commit: string }, main: string): Promise<string[] | undefined> {
  // Nearly always the only merge: all of it at once, which goes on (1 is a
  // conflict, anything else says nothing).
  if ((await git(t.path, ['merge-tree', '--write-tree', main, ready.commit])).code !== 1) return undefined;
  // merge-tree goes by the .gitattributes in this worktree, a rebase by those
  // of main and then of each commit it has made; and only a rebase heeds
  // diff.algorithm, which can part two edits the default runs together.
  const attributes = await git(t.path, ['rev-list', '--max-count=1', `${main}...${ready.commit}`, '--', '*.gitattributes']);
  if (!attributes.ok || attributes.stdout) return undefined;
  if ((await git(t.path, ['config', '--get', 'diff.algorithm'])).code !== 1) return undefined;
  // A format commit only one of them has is crossed or made again at its turn.
  if ((await crossings(t.path, ready.commit, main)).length || (await crossings(t.path, main, ready.commit)).length) return undefined;
  // Commit by commit, as a rebase: one that's on main already drops out.
  let files: string[] = [];
  await replay(t.path, ready.base, ready.commit, main, (f) => { files = f; });
  // Not once the branch has moved on, or landed for an earlier tb.
  if (!files.length || (await gitOut(t.path, ['rev-parse', 'HEAD'])) !== ready.commit || (await landedFor(t.path, common, ready.commit, main))) return undefined;
  return files;
}

// Told of a clash only at its turn, one landing waited 90, 50 and 50 minutes
// on 22 Dec 2026 for commits long on main. So while one waits, this is asked
// every few seconds: it looks at main when that has moved, one look at a
// time, and once the branch clashes takes it out of the line and returns the
// files. Never once a check of it has begun, nor when an earlier tb of it was
// still in the line as it joined: that check decides, and main may be moving
// to it.
export function watchForClash(t: LandTarget, common: string, ready: { base: string; commit: string }, entry: QueueEntry | undefined, look = clashesWith): () => string[] | undefined {
  // Asked once, now: its own could be tidied away (waiting) as it lands.
  if (waiting(common, Date.now(), { dropSuperseded: false }).some((e) => e.branch === t.branch && e.id !== entry?.id)) return () => undefined;
  let looked = ready.base;
  let looking = false;
  let found: { main: string; files: string[] } | undefined;
  const unchecked = (): boolean => {
    if (!entry) return true; // never in anyone's group
    const now = readEntry(common, entry.id);
    return !!now && now.inCheckAt === undefined && !now.result && !now.refused && !readRunning(common)?.entries?.includes(now.id);
  };
  return () => {
    const main = branchInFile(common, MAIN);
    if (!main || looking || (main === looked && found?.main !== main)) return undefined;
    if (!unchecked() || branchInFile(common, t.branch) !== ready.commit) return undefined;
    if (found?.main === main) {
      if (entry) leaveQueue(common, entry.id);
      return found.files;
    }
    looked = main;
    looking = true;
    // Believed when a second look says so too: a git that failed once under
    // load can hide what makes the branch go on (a format commit, say).
    const again = (): Promise<string[] | undefined> => look(t, common, ready, main);
    void again()
      .then((files) => files && again())
      .then((files) => { found = files && { main, files }; }, () => {})
      .finally(() => { looking = false; });
    return undefined;
  };
}

// Steps 1 and 2: the worktree's on its branch and clean, the branch is on
// main (rebased, or main merged in), there's something to land and its
// Important: lines will be read. A number is the exit code to stop with.
async function prepare(
  t: LandTarget,
  out: (line: string) => void,
  err: (line: string) => void,
  hold?: LandOptions['hold'],
  allowFormat?: string,
): Promise<number | { hasMerge: boolean; base: string; commit: string; commits: string }> {
  const fail = (...lines: string[]): number => {
    err(lines.join('\n'));
    return 1;
  };

  const head = await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head === undefined) return fail(`${t.path} isn't a git checkout, so there's nothing to land.`);
  if (head !== t.branch) return fail(`The worktree at ${t.path} is on ${head}, not ${t.branch}. Check out ${t.branch} there, then run tb land again.`);
  const notReady = await mainNotReady(t.mainCheckout);
  if (notReady) return fail(notReady);

  // 1. Nothing uncommitted: it wouldn't land, and a rebase could trip on it.
  const status = await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all']);
  if (status === undefined) return fail(`Couldn't read git status in ${t.path}.`);
  if (status) {
    return fail(
      `There are uncommitted changes in ${t.path}, so nothing landed:`,
      ...status.split('\n').map((l) => `  ${l}`),
      'Commit them (or remove them), then run tb land again.',
    );
  }

  // 2. Rebase on main. A conflict is undone, and the files named. A branch
  // with a merge on it (Mike's release, brought in: docs/bringing-in-updates.md)
  // is never rebased, as that flattens the merge and rewrites his commits,
  // and then the copy never looks up to date with his release again. It
  // merges main in instead, when main has moved.
  // Unreadable (git timed out) is a failure, never "no merges": that would
  // rebase a merge flat (Codex's third look, 9 Nov).
  const base = await gitOut(t.path, ['rev-parse', '--verify', `refs/heads/${MAIN}`]);
  if (!base) return fail(`Couldn't read ${MAIN} in ${t.path}, so nothing landed. Run tb land again.`);
  const branchRef = `refs/heads/${t.branch}`;
  const merges = await gitOut(t.path, ['rev-list', '--merges', `${base}..${branchRef}`]);
  if (merges === undefined) return fail(`Couldn't read ${t.branch}'s history in ${t.path}, so nothing landed. Run tb land again.`);
  const hasMerge = Boolean(merges);
  const behind = !(await git(t.path, ['merge-base', '--is-ancestor', base, branchRef])).ok;
  // A format commit on main the branch doesn't have yet (one listed in
  // .git-blame-ignore-revs, like the whole of desktop/ through cargo fmt)
  // conflicts with every change to the files it formatted. It's crossed with
  // each commit formatted as it was made (format-replay.ts), so only real
  // conflicts are left.
  const cross = behind ? await crossings(t.path, branchRef, base).catch((): FormatCommit[] => []) : [];
  const crossHint = cross.length
    ? ` It crosses ${cross.map((f) => `${f.commit.slice(0, 10)} (${f.entry.subject})`).join(', ')}, which only reformatted files: scripts/replay-over-format.sh${hasMerge ? ` --merge ${MAIN}` : ''} in ${t.path} does that part for you and stops only at real conflicts.`
    : '';
  const crossMerge = hasMerge && cross.length > 0 && (await touchesFormatted(t.path, `${(await gitOut(t.path, ['merge-base', base, branchRef])) ?? base}..${branchRef}`, cross).catch(() => true));
  if (hasMerge && behind && crossMerge) {
    const merged = await mergeAcross(t.path, base, { message: `Merge branch '${MAIN}' into ${t.branch}` });
    for (const n of merged.notes) out(n);
    if (!merged.ok) {
      if ('conflict' in merged) {
        return fail(
          `Bringing ${MAIN} into ${t.branch} (it has a merge on it, so it isn't rebased) ran into conflicts ${merged.step}, in:`,
          ...merged.conflict.map((f) => `  ${f}`),
          `That was undone, so ${t.branch} is as it was and ${MAIN} wasn't touched.${crossHint} Sort out those files, commit, then run tb land again.`,
        );
      }
      return fail(`Couldn't bring ${MAIN} into ${t.branch}, so nothing landed: ${merged.error}`);
    }
  } else if (hasMerge && behind) {
    const merged = await git(t.path, ['merge', '--no-edit', base]);
    if (!merged.ok) {
      const conflicted = (await gitOut(t.path, ['diff', '--name-only', '--diff-filter=U'])) ?? '';
      await git(t.path, ['merge', '--abort']);
      if (conflicted) {
        return fail(
          `Merging ${MAIN} into ${t.branch} (it has a merge on it, so it isn't rebased) ran into conflicts in:`,
          ...conflicted.split('\n').map((f) => `  ${f}`),
          `The merge was undone, so ${t.branch} is as it was and ${MAIN} wasn't touched. Run git merge ${MAIN} in ${t.path}, sort out those files, commit, then run tb land again.`,
        );
      }
      return fail(`git merge ${MAIN} failed in ${t.path}, so nothing landed: ${firstLine(merged.stderr || merged.stdout)}`);
    }
  } else if (!hasMerge) {
    if (cross.length) {
      const carried = await carryFormatted(t, base, cross, out);
      if (carried) return fail(...carried);
    }
    // A tool's commit of its own (format-tool: the split of docs/protocol.md)
    // is always made again on main, even where a rebase would go through:
    // a section main added since has to go where the tool puts it.
    const tool = await remadeOwn(t, base, out, true);
    if (Array.isArray(tool)) return fail(...tool);
    const rebase: { ok: boolean; stdout: string; stderr: string } = tool === 'done' ? { ok: true, stdout: '', stderr: '' } : await git(t.path, ['rebase', base]);
    if (!rebase.ok) {
      const conflicted = (await gitOut(t.path, ['diff', '--name-only', '--diff-filter=U'])) ?? '';
      await git(t.path, ['rebase', '--abort']);
      // A branch bringing in a format commit of its own (the split of
      // docs/protocol.md, say) conflicts with whatever main changed since in
      // the files it rewrote: that commit is made again on main instead, by
      // its own tool (format-replay.ts, remakeOwn).
      const remade = conflicted ? await remadeOwn(t, base, out, false) : undefined;
      if (Array.isArray(remade)) return fail(...remade);
      if (remade !== 'done') {
        if (conflicted) {
          return fail(rebaseClash(t, conflicted.split('\n'), 'The rebase was undone, so', crossHint));
        }
        return fail(`git rebase ${MAIN} failed in ${t.path}, so nothing landed: ${firstLine(rebase.stderr || rebase.stdout)}`);
      }
    }
  }

  // Unreadable is a failure, not "nothing to land".
  const commits = await gitOut(t.path, ['log', '--oneline', '--first-parent', `${base}..${branchRef}`]);
  if (commits === undefined) return fail(`Couldn't read what ${t.branch} has to land in ${t.path}, so nothing landed. Run tb land again.`);
  if (!commits) {
    out(`Nothing to land: ${t.branch} has no commits that aren't on ${MAIN}.`);
    return 0;
  }

  // 2b. An `Important:` line git doesn't read as a trailer is refused: the
  // release collects them with git's trailer parser (upstream.ts), which
  // only looks in a message's last paragraph, so one set apart from the
  // Co-Authored-By block flags nothing and forks never hear (9 Nov: seven
  // security fixes went out that way). Merged-in commits (a fork bringing
  // in Mike's release) aren't this branch's own, so first-parent only.
  const unread = await unreadImportant(t.path, `${base}..${branchRef}`);
  if (unread === undefined) return fail(`Couldn't read ${t.branch}'s commit messages in ${t.path}, so nothing landed. Run tb land again.`);
  if (unread.length) {
    return fail(
      `These commits have an Important: line that git doesn't read as a trailer, so a release wouldn't flag them and nothing landed:`,
      ...unread.map((l) => `  ${l}`),
      'Put the Important: line in the same last paragraph as Co-Authored-By (no blank line between them), or at the end of the message if there is none. Use git commit --amend or git rebase to reword, then run tb land again.',
    );
  }
  // 2b'. A format command this landing would add to main's
  // .git-blame-ignore-revs: tb land runs main's on this Mac in later
  // landings, so it lands only once it's been shown and asked for by its id
  // (Gemini's review of finding 151, 21 Nov).
  // A config file one of them runs with (a tool's own script, the
  // toolchain file) counts the same.
  const added = await formatChanges(t.path, base, branchRef).catch(() => undefined);
  if (!added) return fail(`Couldn't read ${t.branch}'s .git-blame-ignore-revs or its format config in ${t.path}, so nothing landed. Run tb land again.`);
  if ((added.entries.length || added.configs.length) && allowFormat !== added.id) {
    const q = (s: string) => JSON.stringify(s);
    return fail(
      `${t.branch} changes what later tb lands run on this Mac to format code (.git-blame-ignore-revs), so nothing landed:`,
      ...added.entries.map((e) => `  ${e.adds ? 'format-tool' : 'format-command'} ${q(e.command)} over ${e.paths.map(q).join(' ')}${e.config.length ? `, config ${e.config.map(q).join(' ')}` : ''} (${q(e.subject)})`),
      ...added.configs.map((p) => `  config file ${q(p)} changed`),
      `If that's meant, land it with tb land --allow-format ${added.id}.`,
    );
  }
  // 2c. Held while something it would set off on GitHub is red on main.
  if (hold) {
    const held = await holdFor(t.path, base, branchRef, hold);
    if (held) return fail(held);
  }

  const commit = await gitOut(t.path, ['rev-parse', 'HEAD']);
  if (!commit) return fail(`Couldn't read HEAD in ${t.path}.`);
  return { hasMerge, base, commit, commits };
}

// A branch with a format commit of its own whose rebase conflicted, with
// that commit made again on main (format-replay.ts, remakeOwn): 'done' once
// the branch is moved there, the lines to fail with on a real conflict in
// its other commits, or undefined when it has no such commit (or it
// couldn't be remade, which leaves the rebase's conflict to say).
async function remadeOwn(t: LandTarget, main: string, out: (line: string) => void, toolsOnly = false): Promise<'done' | string[] | undefined> {
  const before = await gitOut(t.path, ['rev-parse', t.branch]);
  if (!before) return undefined;
  try {
    const r = await remakeOwn(t.path, main, before, { toolsOnly });
    if (!r) return undefined;
    if (!r.ok) {
      if ('error' in r) {
        out(r.error);
        return undefined;
      }
      // A tool the branch's own list names and main's doesn't: never run
      // here, so it's made again by hand (format-replay.ts, remakeOwn).
      if ('untrusted' in r) {
        return [
          `${t.branch} brings in a format commit made by a command that ${MAIN}'s .git-blame-ignore-revs doesn't list, so it wasn't run here and nothing landed:`,
          ...r.untrusted.map((u) => `  ${u.commit.slice(0, 10)} (${JSON.stringify(u.subject)}): ${JSON.stringify(u.command)}${u.why === 'config' ? `, with config files ${t.branch} changes` : ''}`),
          `tb land only runs a format command main already lists, exactly, with config main has. In ${t.path}: git rebase ${MAIN}, keep ${MAIN}'s side of that commit's files, run the command yourself and commit it with the same subject, then run tb land again.`,
        ];
      }
      return [
        `${t.branch} brings in a format commit, made again on ${MAIN}, but ${r.at.slice(0, 10)} (${r.subject}) conflicts with ${MAIN} in:`,
        ...r.conflict.map((f) => `  ${f}`),
        `Nothing changed, so ${t.branch} is as it was. Sort out those files (git rebase ${MAIN}, and for the format commit run its tool again rather than merge it), then run tb land again.`,
      ];
    }
    const moved = await git(t.path, ['reset', '--keep', r.tip]);
    if (!moved.ok) return [`Couldn't move ${t.branch} to its remade commits in ${t.path}, so nothing landed: ${firstLine(moved.stderr || moved.stdout)}`];
    for (const n of r.notes) out(n);
    out(`Made ${r.remade.map((c) => c.slice(0, 10)).join(', ')} again on ${MAIN} with the tool its .git-blame-ignore-revs entry names, so it's that tool's output on ${MAIN} as it is now (${t.branch} was at ${before.slice(0, 10)}).`);
    return 'done';
  } catch (e) {
    out(`Couldn't make its format commit again (${e instanceof Error ? e.message : String(e)}).`);
    return undefined;
  }
}

// The branch's commits carried across the format commits main has and it
// doesn't, each formatted as they were made, onto main (format-replay.ts).
// Only when it changes something they format; otherwise a plain rebase
// can't trip on them. Undefined when that's done (or not needed, or the
// formatter can't run here, which a plain rebase then tries), or the lines
// to fail with on a real conflict. Nothing moves unless it all went on.
async function carryFormatted(t: LandTarget, main: string, cross: FormatCommit[], out: (line: string) => void): Promise<string[] | undefined> {
  const from = await gitOut(t.path, ['merge-base', main, t.branch]);
  const tip = await gitOut(t.path, ['rev-parse', t.branch]);
  if (!from || !tip) return undefined;
  const names = cross.map((f) => `${f.commit.slice(0, 10)} (${f.entry.subject})`).join(', ');
  try {
    if (!(await touchesFormatted(t.path, `${from}..${tip}`, cross))) return undefined;
    out(`Carrying ${t.branch} across ${names}, each commit formatted as that was made...`);
    const r = await carryAcross(t.path, { base: from, tip, onto: main, formatter: new TreeFormatter(t.path, cross) });
    for (const n of r.notes) out(n);
    if (r.ok) {
      const moved = await git(t.path, ['reset', '--keep', r.tip]);
      if (!moved.ok) return [`Couldn't move ${t.branch} to its carried commits in ${t.path}, so nothing landed: ${firstLine(moved.stderr || moved.stdout)}`];
      out(`Carried ${r.count} commit${r.count === 1 ? '' : 's'} across it (${t.branch} was at ${tip.slice(0, 10)}).`);
      return undefined;
    }
    if ('conflict' in r) {
      return [
        `Carrying ${t.branch} across ${names}, with each commit formatted as that was made, ran into real conflicts at ${r.at.slice(0, 10)} (${r.subject}), in:`,
        ...r.conflict.map((f) => `  ${f}`),
        `Nothing changed, so ${t.branch} is as it was and ${MAIN} wasn't touched. Run scripts/replay-over-format.sh in ${t.path}: it does the same and stops at the conflict for you to sort out (then git rebase --continue). Then run tb land again.`,
      ];
    }
    out(`Couldn't carry it across with formatting (${r.error}), so it's rebased as it is.`);
  } catch (e) {
    out(`Couldn't carry it across with formatting (${e instanceof Error ? e.message : String(e)}), so it's rebased as it is.`);
  }
  return undefined;
}

// Threadbear's own quick check takes minutes even when it spots an unused
// export in seconds. Check the rebased branch before publishing its entry.
// Use the runner's scanner and parser, never a command from the checkout.
// check.sh still checks the whole stack, where imports can change again.
async function findUnusedExportsProblem(t: LandTarget, ready: { base: string; commit: string }, check?: string): Promise<string | undefined> {
  if (check !== './check.sh --quick' && check !== './check.sh') return;
  if (!fs.existsSync(path.join(t.mainCheckout, 'scripts/unused-exports.mjs')) ||
      !fs.existsSync(path.join(t.mainCheckout, 'scripts/unused-exports-allow.txt'))) return;

  // Include extensionless Node commands, and both sides of renames.
  const changed = await git(t.path, ['diff', '--no-renames', '--name-only', '-z', ready.base, ready.commit]);
  const relevant = /\.(?:[cm]?[jt]s|[jt]sx|html)$|(?:^|\/)package\.json$|(?:^|\/)bin\/[^./]+$|^scripts\/unused-exports-allow\.txt$/;
  const files = changed.stdout.split('\0');
  // Let the combined check decide a change to the scanner itself. An
  // older runner may not yet recognise an import the new scanner supports.
  if (changed.ok && (!files.some((f) => relevant.test(f)) || files.includes('runner/src/unused-exports.mjs'))) return;
  const scanner = path.join(import.meta.dirname, 'unused-exports.mjs');
  const result = await runCheck('--tracked', t.path, [process.execPath, scanner, '--root', t.path], {}, 60_000, 120_000);
  if (result.ok) return;
  // A newer scanner may already be on main while this runner catches up.
  // Only the full check can decide a disagreement between versions.
  const source = await gitOut(t.path, ['show', `${ready.commit}:runner/src/unused-exports.mjs`]);
  if (source !== fs.readFileSync(scanner, 'utf8').trim()) return;
  const packages = await gitOut(t.path, ['show', `${ready.commit}:runner/package.json`]);
  if (packages) {
    const parserVersion = (text: string) => /"oxc-parser"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    if (parserVersion(packages) !== parserVersion(fs.readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8'))) return;
  }
  return `Unused exports check failed before the full check${result.stopped ? ' (timed out)' : ''}. Nothing landed.\n${result.text.trim()}`;
}

// The few quick tests that break landings most (runner/test/quick-guards.txt
// says which and why), run here before the branch joins the line. They're in
// the full check too, so this only ever says sooner what it would have said:
// a file has to fail twice, on the commit and the main it was asked about,
// and anything else that goes wrong (packages missing or changed, a time
// limit, a run that names no file) is left to the full check.
const QUICK_GUARDS = 'test/quick-guards.txt';
async function quickGuardsProblem(t: LandTarget, ready: { base: string; commit: string }, timesFile: string, check?: string): Promise<string | undefined> {
  if (process.platform === 'win32' || (check !== './check.sh --quick' && check !== './check.sh')) return;
  const runner = path.join(t.path, 'runner');
  let files: string[];
  try {
    files = fs.readFileSync(path.join(runner, QUICK_GUARDS), 'utf8').split('\n').map((l) => l.trim())
      .filter((l) => /^test\/unit\/[A-Za-z0-9._-]+\.test\.ts$/.test(l) && fs.existsSync(path.join(runner, l)));
  } catch {
    return;
  }
  if (!files.length || ![t.path, runner].every(packagesInstalled)) return;
  const gitDir = await gitOut(t.path, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return;
  const started = Date.now();
  // One name, as the worktree's landing lock is held: a tb killed partway
  // leaves one small file, which the next run writes over.
  const list = path.join(gitDir, 'threadbear-quick-guards-failed');
  const real = fs.realpathSync(runner);
  const run = async (which: string[], concurrency: number): Promise<{ failed: string[]; text: string }> => {
    fs.rmSync(list, { force: true });
    const r = await runCheck(which.at(-1)!, runner, [
      // runCheck sets these itself, for a check that goes to a host.
      '/usr/bin/env', '-u', 'THREADBEAR_CHECK_BUSY_EXIT', '-u', 'THREADBEAR_CHECK_OFFLINE_EXIT', '-u', 'THREADBEAR_CHECK_FIRST',
      // A test's own limit is past the run's, so a slow machine stops the run
      // (left to the full check) and never reads as a failed test.
      process.execPath, '--import=./test/helpers/clean-env.ts', '--test', `--test-concurrency=${concurrency}`, '--test-timeout=300000', '--test-force-exit',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=./test/helpers/failed-files-reporter.mjs', `--test-reporter-destination=${list}`,
      ...which.slice(0, -1),
    ], quickGuardsEnv(), 90_000, 180_000);
    if (r.ok || r.stopped || /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/.test(r.text) || !fs.existsSync(list)) return { failed: [], text: r.text };
    const named = new Set(fs.readFileSync(list, 'utf8').split('\n').map((f) => path.relative(real, f.trim()).split(path.sep).join('/')));
    return { failed: which.filter((f) => named.has(f)), text: r.text };
  };
  try {
    const first = await run(files, 6);
    if (!first.failed.length) return;
    const again = await run(first.failed, 1);
    if (!again.failed.length) return;
    // main moved on, or the worktree did: this says nothing about what would
    // land now, and the full check rebases first.
    if (!(await stillAsAsked(t, ready))) return;
    // `tookSeconds`, and no `ok`: nothing that reads this log for checks may
    // take it for one (checkup.ts counts every line with `seconds`).
    logCheckTimes(timesFile, { at: new Date().toISOString(), branch: t.branch, commit: ready.commit, quickGuards: again.failed, tookSeconds: Math.round((Date.now() - started) / 1000) }, false);
    return [
      `Quick tests failed before the full check, twice: ${again.failed.join(', ')}. ${t.branch} didn't join the landing queue and nothing landed. The last lines:`,
      '',
      ...again.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
      '',
      `To run them again: cd runner && node --import=./test/helpers/clean-env.ts --test ${again.failed.join(' ')}`,
      'Fix it, commit, and run tb land again. (tb land --again goes straight to the full check.)',
    ].join('\n');
  } finally {
    fs.rmSync(list, { force: true });
  }
}

// Whether main and the worktree are still as `prepare` left them.
async function stillAsAsked(t: LandTarget, ready: { base: string; commit: string }): Promise<boolean> {
  return (await gitOut(t.path, ['rev-parse', '--verify', `refs/heads/${MAIN}`])) === ready.base &&
    (await gitOut(t.path, ['rev-parse', 'HEAD'])) === ready.commit &&
    (await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all'])) === '';
}

// Whether `dir`'s node_modules is what its package-lock.json asks for, by the
// copy of it npm leaves there. The full check installs them first; the quick
// tests don't, and a worktree's are often the main checkout's, linked.
function packagesInstalled(dir: string): boolean {
  try {
    type Packages = Record<string, { version?: string; optional?: boolean }>;
    const read = (f: string) => (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { packages: Packages }).packages;
    const asked = read('package-lock.json');
    const installed = read('node_modules/.package-lock.json');
    return Object.entries(installed).every(([k, p]) => asked[k] && asked[k].version === p.version) &&
      Object.entries(asked).every(([k, p]) => !k || installed[k] || p.optional);
  } catch {
    return false;
  }
}

// The environment check.sh gives the tests: nothing that names the live
// runner, this thread or how a check was asked for, and nothing that has a
// test write its files afresh (UPDATE_*).
function quickGuardsEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined };
  for (const k of Object.keys(process.env)) if (/^(THREADBEAR|THREADBARE|UPDATE)_/.test(k)) env[k] = undefined;
  return {
    ...env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    THREADBEAR_NODE: process.execPath,
    THREADBEAR_JOB_PRIORITY: 'normal',
    THREADBEAR_CLI_UPDATES: 'off',
    THREADBEAR_SYNC: 'off',
  };
}

// Why what `from...to` changes can't land now (opts.hold), or undefined.
// NUL-separated: git quotes a name with other letters in it otherwise
// ("desktop/caf\303\251.rs"), which no path filter matches.
async function holdFor(cwd: string, from: string, to: string, hold: NonNullable<LandOptions['hold']>): Promise<string | undefined> {
  const changed = await git(cwd, ['diff', '--name-only', '-z', `${from}...${to}`]);
  if (!changed.ok) return `Couldn't read what ${to} changes in ${cwd}, so nothing landed. Run tb land again.`;
  return hold(cwd, changed.stdout.split('\0').filter(Boolean));
}

// Why a group's files can't land now: what each member's commits change
// as they're stacked (replayed, so a fix that moved a file ahead of it is
// followed to where the change really lands), and this one's on top,
// except a fix's: that's the repair for what's red.
async function groupHeld(
  t: LandTarget,
  main: string,
  group: { entry: QueueEntry; tip: string }[],
  top: string,
  opts: LandOptions,
): Promise<string | undefined> {
  if (!opts.hold) return undefined;
  const ranges: [string, string][] = [];
  let prev = main;
  for (const g of group) {
    if (!g.entry.fix) ranges.push([prev, g.tip]);
    prev = g.tip;
  }
  if (!opts.despiteRed) ranges.push([prev, top]);
  const files = new Set<string>();
  for (const [from, to] of ranges) {
    const changed = await git(t.path, ['diff', '--name-only', '-z', `${from}..${to}`]);
    if (!changed.ok) return `Couldn't read what ${to} changes in ${t.path}, so nothing landed. Run tb land again.`;
    for (const f of changed.stdout.split('\0').filter(Boolean)) files.add(f);
  }
  return files.size ? opts.hold(t.path, [...files]) : undefined;
}

// `from..to`'s commits (first parent, no merges) made again on `onto`, as a
// rebase would, without touching any working tree: a three-way merge of
// each one's change (git merge-tree), then a commit with its author and
// message. A change that's already there is dropped, as rebase drops it.
// Undefined on a conflict, whose files `clash` hears, or if git can't say.
async function replay(cwd: string, from: string, to: string, onto: string, clash?: (files: string[]) => void): Promise<string | undefined> {
  // As rebase picks them: `from` is on `onto`, so `onto...to`'s right side
  // is from..to, less any whose change is already on `onto` (a cherry-pick
  // of it, say), as rebase leaves those out.
  if (!(await git(cwd, ['merge-base', '--is-ancestor', from, onto])).ok) return undefined;
  // A commit made empty is never one of those, as rebase keeps it.
  const marked = await gitOut(cwd, ['rev-list', '--reverse', '--right-only', '--cherry-mark', '--no-merges', `${onto}...${to}`]);
  if (marked === undefined) return undefined;
  const list: string[] = [];
  for (const line of marked.split('\n').filter(Boolean)) {
    const c = line.slice(1);
    if (line[0] === '=' && (await gitOut(cwd, ['rev-parse', `${c}^{tree}`])) !== (await gitOut(cwd, ['rev-parse', `${c}^^{tree}`]))) continue;
    list.push(c);
  }
  return pick(cwd, list, onto, clash);
}

// replay(), except that a branch crossing a format commit on the way (one
// it doesn't have, that changes files it changes) is carried across with
// each commit formatted as that was made (format-replay.ts), as its own tb
// land would.
// `trusted` is main: `onto` may have waiting branches stacked on it that
// haven't landed, whose lists are theirs.
async function replayFormatted(cwd: string, from: string, to: string, onto: string, trusted: string): Promise<string | undefined> {
  try {
    const cross = await crossings(cwd, to, onto, trusted);
    if (cross.length && (await touchesFormatted(cwd, `${from}..${to}`, cross))) {
      if (!(await git(cwd, ['merge-base', '--is-ancestor', from, onto])).ok) return undefined;
      const r = await carryAcross(cwd, { base: from, tip: to, onto, formatter: new TreeFormatter(cwd, cross) });
      return r.ok ? r.tip : undefined;
    }
  } catch {
    // Couldn't tell: as before there were format commits.
  }
  return replay(cwd, from, to, onto);
}

// Commits `list`, oldest first, made again on `onto` without touching any
// worktree, as rebase would; undefined if one doesn't go on cleanly.
async function pick(cwd: string, list: string[], onto: string, clash?: (files: string[]) => void): Promise<string | undefined> {
  let tip = onto;
  for (const c of list) {
    const merged = await git(cwd, ['merge-tree', '--write-tree', '--name-only', `--merge-base=${c}^`, tip, c]);
    if (!merged.ok) {
      // 1 is a conflict: the tree, a file a line, then a blank line.
      if (merged.code === 1) clash?.(merged.stdout.split('\n\n')[0].split('\n').slice(1).filter(Boolean));
      return undefined;
    }
    const tree = merged.stdout.split('\n')[0].trim();
    // A commit made empty is kept, as rebase keeps it; one that only
    // becomes empty here is dropped, as rebase drops it.
    const wasEmpty = (await gitOut(cwd, ['rev-parse', `${c}^{tree}`])) === (await gitOut(cwd, ['rev-parse', `${c}^^{tree}`]));
    if (!wasEmpty && tree === (await gitOut(cwd, ['rev-parse', `${tip}^{tree}`]))) continue;
    const meta = await gitOut(cwd, ['log', '-1', '--format=%an%x00%ae%x00%ad', '--date=raw', c]);
    const message = await git(cwd, ['log', '-1', '--format=%B', c]);
    if (!meta || !message.ok) return undefined;
    const [name, email, date] = meta.split('\0');
    const made = await gitOut(cwd, ['commit-tree', tree, '-p', tip, '-m', message.stdout.replace(/\n+$/, '')], {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_AUTHOR_DATE: date,
    });
    if (!made) return undefined;
    tip = made;
  }
  return tip;
}

// The others waiting, stacked on `main` first come first, as far as
// `limit` allows (counting this one). One that has moved on since it asked,
// or doesn't go on cleanly, is left waiting: its own tb land sees to it.
async function stackWaiting(
  t: LandTarget,
  common: string,
  main: string,
  limit: number,
  check: string | null,
  checkFrom: string,
  withFixes = true,
  includeOthers = true,
  // After a failed group's landings were each run alone (findBroken): only
  // the ones that passed go into this landing's next check. Fixes still do.
  allowed?: Set<string>,
): Promise<{ tip: string; group: { entry: QueueEntry; tip: string; commits: string }[] }> {
  let tip = main;
  let cap = limit;
  let counted = 0;
  const group: { entry: QueueEntry; tip: string; commits: string }[] = [];
  // A fix (tb land --despite-red: the repair for a main that's red) goes
  // first and isn't counted against the limit, so the halving never leaves
  // it out. On 13 Nov a group behind a broken main was halved down three
  // checks, each failing on main's own error, while the one-line repair
  // waited behind it for a group of its own.
  // Not once main has been shown to pass what a group with it failed
  // (ordinaryAt): then it's counted and halved like any other.
  const all = waiting(common);
  const liveById = new Map<string, boolean>();
  const liveBranches = new Set<string>();
  for (const e of all) {
    const asking = await ownerWaiting(common, e);
    liveById.set(e.id, asking);
    if (asking) liveBranches.add(e.branch);
  }
  const free = (e: QueueEntry): boolean => ridesFree(e, main);
  const ordered = withFixes ? [...all.filter(free), ...all.filter((e) => !free(e))] : all.filter((e) => !free(e));
  for (const e of ordered) {
    if (e.pid === process.pid && e.path === t.path) continue; // this one
    if (e.alone || e.here) continue; // its own tb checks it by itself
    const asking = liveById.get(e.id) ?? (await ownerWaiting(common, e));
    // A dead carried entry whose branch now has a live tb waiting in the line
    // is superseded: drop it so the live entry (with the branch's latest
    // commits and an alive owner) runs instead (6 Dec 2026: slot-7's old dead
    // entry stayed ahead of its fixed live entry).
    if (!asking && liveBranches.has(e.branch)) {
      leaveQueue(common, e.id);
      continue;
    }
    // A carried one has no tb to be checked by itself: halved to one, it's
    // still checked with one holder, or it waits until main moves
    // (Gemini's review).
    const own = e.limit !== undefined && e.limitAt === main ? (asking ? e.limit : Math.max(2, e.limit)) : Infinity;
    const c = free(e) ? Infinity : Math.min(cap, own);
    if (!free(e) && counted + 2 > c) continue;
    if (!free(e) && !includeOthers) continue;
    if (!free(e) && allowed && !allowed.has(e.id)) continue;
    if (e.path === t.path || e.branch === t.branch) continue;
    // One branch once: a carried landing and its next tb land's, say. Its
    // next tb land moves to what the first landed, first thing, so nothing
    // (a commit made empty on purpose) lands twice (Codex's review).
    if (group.some((g) => g.entry.branch === e.branch)) continue;
    if ((e.check ?? null) !== check || (e.checkFrom ?? '') !== checkFrom) continue;
    // A landing whose tb has gone after a check of it started is carried:
    // stacked as it asked, while its branch still has those commits.
    // Dropped once it doesn't, once they're on main by another way, or once a
    // failed carried entry's branch has moved on with new commits (e.g. a fix
    // committed on top while its old tb was gone).
    if (asking) {
      if ((await gitOut(e.path, ['rev-parse', 'HEAD'])) !== e.commit) continue;
      // Landed already for an earlier tb of its branch: its own tb moves
      // it there first (recoverLandedFor), and stacking it again would land
      // a commit made empty on purpose twice (Gemini's review).
      if (await landedFor(t.path, common, e.commit, main)) continue;
    } else {
      if (!isCarried(e)) {
        leaveQueue(common, e.id);
        continue;
      }
      if (!(await stillAsked(t.path, e)) || (await landedOn(t.path, e, main))) {
        leaveQueue(common, e.id);
        continue;
      }
      if (e.limit !== undefined || (e.carriedFails ?? 0) > 0) {
        const tip = await gitOut(t.path, ['rev-parse', '--verify', '-q', `refs/heads/${e.branch}`]);
        if (tip && tip !== e.commit) {
          const currentList = await gitOut(t.path, ['rev-list', '--reverse', '--no-merges', `${main}..${tip}`]);
          const current = currentList ? currentList.split('\n').filter(Boolean) : [];
          if (current.length > 0 && !(await madeAgainIn(t.path, current, `${e.base}..${e.commit}`))) {
            leaveQueue(common, e.id);
            continue;
          }
        }
      }
    }
    if (!(await git(t.path, ['merge-base', '--is-ancestor', e.base, main])).ok) continue;
    if ((await gitOut(t.path, ['rev-list', '--merges', `${e.base}..${e.commit}`])) !== '') continue;
    const next = await replayFormatted(t.path, e.base, e.commit, tip, main);
    if (!next || next === tip) {
      // A carried one that won't go onto main itself (a conflict, or
      // nothing left of it) never will: nobody's tb would hear, so out.
      if (!asking && tip === main) leaveQueue(common, e.id);
      continue;
    }
    // One that would change what format commands main runs lands alone,
    // through its own tb land and its --allow-format, never as a rider.
    const fmt = await formatChanges(t.path, tip, next).catch(() => undefined);
    if (!fmt || fmt.entries.length || fmt.configs.length) continue;
    const commits = await gitOut(t.path, ['log', '--oneline', '--first-parent', `${tip}..${next}`]);
    if (commits === undefined) continue;
    group.push({ entry: e, tip: next, commits });
    tip = next;
    if (!free(e)) {
      counted++;
      cap = c;
    }
  }
  return { tip, group };
}

// The `./check.sh --only` a failed check ends with: what to run again to see
// the same failure, as THREADBEAR_CHECK_ONLY takes it. Undefined for a check
// that says no such thing (another repo's, or one that died before its end).
// The output of the last run in a check's: check-remote.sh runs it again on
// another host when one drops out or runs out of disk, and what the earlier
// one said (what failed, what ran) isn't this one's.
function lastRun(text: string): string {
  const starts = [...text.matchAll(/^(?:Checking on \S+ \(|So the checks run on this Mac instead\b)/gm)];
  const at = starts.at(-1)?.index;
  return at === undefined ? text : text.slice(at);
}

export function onlyFailed(text: string): string | undefined {
  text = lastRun(text);
  const said = [...text.matchAll(/^To run only what failed again: (?:\.\/check\.sh )?--only "([A-Za-z0-9 ._/=;()-]{1,4000})"$/gm)].at(-1)?.[1];
  return said && !said.startsWith('-') ? said : undefined;
}

// The steps a run with --only says it ran (check.sh's last line for one), or
// undefined when it says no such thing.
export function onlyRan(text: string): Set<string> | undefined {
  text = lastRun(text);
  const said = [...text.matchAll(/^--only ran: "([A-Za-z0-9 ._/;()-]{0,4000})"$/gm)].at(-1)?.[1];
  return said === undefined ? undefined : new Set(said.split(';').filter(Boolean));
}

// A checkout for findBroken's runs, beside the landing lock: a clone that
// borrows the repo's objects, so it's small and has the commits tb land
// makes. Not a worktree, so nothing that lists worktrees meets it, and not a
// thread's own worktree, where its agent would see another landing's files
// come and go. Kept between landings: a check host keeps a mirror of each
// checkout that sends to it, and a new one each time would copy the lot.
async function aloneCheckout(common: string): Promise<string | undefined> {
  const dir = path.join(common, 'threadbear-land-alone');
  const top = await gitOut(dir, ['rev-parse', '--show-toplevel']);
  if (top && realpath(top) === realpath(dir)) return dir;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    return undefined;
  }
  return (await git(common, ['clone', '-q', '--shared', '--no-checkout', common, dir])).ok ? dir : undefined;
}

type Alone = 'passed' | 'failed' | 'unknown';

// A group's check failed. Before it's narrowed down by halves, each with a
// whole check of its own: what failed (the steps, and for the runner's unit
// tests the files, that the check's last line names) is run on each landing
// by itself, on main without the others. That's seconds each for a few test
// files, not the 5 to 9 minutes of a check. In the four days to 17 Nov about
// a third of branches reached the line already broken, as a thread only runs
// a file or two itself, and each took its whole group's check down with it:
// 54 failed group checks, 9 hours of the check hosts, landings waiting 35
// minutes at the median on the 16th, one broken branch at the front of a
// group of eight costing four checks before anything landed.
//
// Main goes first: nobody is blamed for what main fails by itself, nor for a
// step main didn't run (exit 0 from a check that skipped what was asked
// isn't a pass; Codex's review, 17 Nov). Only then is a landing that fails
// it alone the answer for its own tb, with that run's output; one that
// passes goes into the next check. `unknown` is a run that said nothing
// either way (no host could take it, it was stopped, the time ran out
// before its turn): never a reason to refuse. Undefined when it can't tell
// anything; the halving is still there.
async function findBroken(a: {
  landingId: string;
  attempt: number;
  t: LandTarget;
  common: string;
  main: string;
  own: string;
  group: { entry: QueueEntry }[];
  check: string;
  only: string;
  // The check host the group's check failed on, when it said one. Every run
  // here goes to that host and no other: a test that fails only on the Linux
  // box (13 Nov had one) would otherwise pass for a landing run on the Mac
  // and fail for the next one run on Linux, which would be refused for it.
  // A split check's <linux>+<mac> pair goes as it is: check-remote.sh sends
  // each step back to the host of the pair it ran on.
  host?: string;
  env: NodeJS.ProcessEnv;
  shell?: string[];
  timesFile: string;
}): Promise<{ own: Alone; ownText: string; failed: Map<string, string>; passed: Set<string>; left: number; only: string; mainFailed: string[]; brokeOnMain: boolean } | 'main fails it' | undefined> {
  const dir = await aloneCheckout(a.common);
  if (!dir) return undefined;
  const started = Date.now();
  const usual = Math.max(5 * 60_000, (typicalCheckSeconds(a.timesFile) ?? 600) * 1000);
  // The time left, which each run is held to as well: one waiting in a busy
  // host's line would otherwise keep the landing lock for as long as that
  // took. At least a minute, so the last one in gets a real try.
  const leftMs = (): number => (landLimits.aloneMs ?? usual) - (Date.now() - started);
  const run = async (branch: string, commit: string, only: string, extra: NodeJS.ProcessEnv = {}): Promise<{ state: Alone; text: string }> => {
    // main is where check.sh looks for what a checkout changes, and nothing
    // of an earlier run stays (a clone of our own: nobody keeps work here).
    if (!(await git(dir, ['checkout', '-q', '-f', '--detach', commit])).ok ||
        !(await git(dir, ['update-ref', `refs/heads/${MAIN}`, a.main])).ok ||
        !(await git(dir, ['clean', '-q', '-fdx'])).ok) return { state: 'unknown', text: '' };
    const forMs = Math.max(landLimits.aloneMinMs, leftMs());
    // check-remote.sh stops at THREADBEAR_CHECK_MAX_SECS by itself, its wait
    // in the host's line included, and tidies up there; the limit on
    // runCheck is for when that didn't happen, and for other checks.
    // Fresh (check.sh reads no pass records): these runs are to see what
    // fails now, so a file is blamed or cleared by running it.
    const r = await runCheck(a.check, dir, a.shell, {
      ...(a.host ? { THREADBEAR_CHECK_HOST: a.host } : a.env),
      THREADBEAR_CHECK_ONLY: only,
      THREADBEAR_CHECK_HOST_ONLY: '1',
      THREADBEAR_CHECK_FRESH: '1',
      THREADBEAR_CHECK_MAX_SECS: String(Math.ceil(forMs / 1000)),
      ...extra,
    }, forMs + landLimits.aloneGraceMs);
    const times = parseCheckTimes(r.text);
    // `passed`, not `ok`, and neither `check` nor `intact`: nothing that
    // reads this log for whole checks (typicalCheckSeconds, the updater's
    // passedLandCheck) can take a few test files for one.
    logCheckTimes(a.timesFile, {
      at: new Date().toISOString(),
      branch,
      commit,
      alone: true,
      landingId: a.landingId,
      attempt: a.attempt,
      checkGapSeconds: r.checkGapSeconds,
      only,
      passed: r.ok,
      ...(r.ok ? {} : { exit: r.code }),
      seconds: Math.round(r.durationMs / 1000),
      ...times,
    });
    // One that was stopped says nothing. Nor does one whose host isn't the
    // group's: another one, or a host named by one and not the other (the
    // group's own line can be lost off the front of a long output; with no
    // host known the runs aren't sent to one, and then none may name one).
    // Nor one no host could run (out of disk, every host unreachable).
    if (r.stopped || !sameCheckHost(times.host, a.host) || r.code === CHECK_HOSTS_UNAVAILABLE || r.code === CHECK_HOSTS_OFFLINE) return { state: 'unknown', text: r.text };
    // Failed means the check ran to its end and named a step that failed.
    return { state: r.ok ? 'passed' : onlyFailed(r.text) ? 'failed' : 'unknown', text: r.text };
  };

  // Main runs every step asked for, changed or not (THREADBEAR_CHECK_ALL is
  // check.sh's --all): the Swift steps never run on main with nothing
  // changed, and a skip is no pass, so on 17 Nov a broken mock test was
  // never looked for alone and four hours of group checks halved instead.
  // Only the steps main passes are run on the landings: one main fails by
  // itself says nothing about them, but needn't hide another that it passes
  // (that day the group failed the desktop core tests and the mock tests).
  const base = await run(MAIN, a.main, a.only, { THREADBEAR_CHECK_ALL: '1' });
  const ran = onlyRan(base.text);
  if (base.state === 'unknown' || !ran) return undefined;
  // A main that failed says which steps it passed in check.sh's own lines.
  const okOnMain = new Set(parseCheckTimes(base.text).steps.filter((s) => s.status === 'ok').map((s) => s.name));
  const passedOnMain = (name: string): boolean => ran.has(name) && (base.state === 'passed' || okOnMain.has(name));
  // Failed, not just skipped: what says main itself is broken, so a fix in
  // the line may be its repair (landLocked lets the fixes ride free again).
  const failOnMain = new Set(parseCheckTimes(base.text).steps.filter((s) => s.status === 'FAIL').map((s) => s.name));
  const brokeOnMain = base.state === 'failed' && a.only.split(';').some((e) => ran.has(e.split('=')[0]) && failOnMain.has(e.split('=')[0]));
  const kept = a.only.split(';').filter((e) => passedOnMain(e.split('=')[0]));
  if (!kept.length) return brokeOnMain ? 'main fails it' : undefined;
  const only = kept.join(';');
  const mainFailed = a.only.split(';').map((e) => e.split('=')[0]).filter((name) => !kept.some((k) => k.split('=')[0] === name));

  const failed = new Map<string, string>();
  const passed = new Set<string>();
  let left = 0;
  const mine = leftMs() > 0 ? await run(a.t.branch, a.own, only) : { state: 'unknown' as const, text: '' };
  for (const g of a.group) {
    if (leftMs() <= 0) {
      left++;
      continue;
    }
    const alone = await replayFormatted(a.t.path, g.entry.base, g.entry.commit, a.main, a.main);
    const r = alone && alone !== a.main ? await run(g.entry.branch, alone, only) : { state: 'unknown' as const, text: '' };
    if (r.state === 'failed') failed.set(g.entry.id, r.text);
    else if (r.state === 'passed') passed.add(g.entry.id);
    else left++;
  }
  return { own: mine.state, ownText: mine.text, failed, passed, left, only, mainFailed, brokeOnMain };
}

// The landings of a group counted against the limit, as their entries are
// now: not the fixes that ride outside it (ridesFree).
const countedIn = (common: string, main: string, group: { entry: QueueEntry }[]): number =>
  group.filter((g) => !ridesFree(readEntry(common, g.entry.id) ?? g.entry, main)).length;

// The limit a failed group check leaves on its landings: half of it,
// rounded up, the holder counted.
const halvedLimit = (common: string, main: string, group: { entry: QueueEntry }[]): number =>
  Math.max(1, Math.ceil((countedIn(common, main, group) + 1) / 2));

// A group's check failed: each of its landings may be checked with at most
// half as many from now on, on this main (it lapses once main moves). Done
// at once, so it holds whatever happens to the holder's tb next: on 18 Nov
// two holders' tbs were killed just after their groups failed, the halving
// went with them, and the next holder stacked the same mix again.
// `fixesToo` counts the fixes in and halves them with the rest
// (ordinaryAt), so it holds for them too. Returns what puts each entry
// back as it was, for a failure findBroken then explains by name, where
// halving would only slow the rest down, or one main fails by itself.
export function halveGroup(common: string, main: string, group: { entry: QueueEntry }[], fixesToo: boolean): () => void {
  const before = new Map<string, LandEntrySnapshot>();
  const live = group.map((g) => readEntry(common, g.entry.id)).filter((e): e is QueueEntry => !!e && !e.result);
  for (const e of live) before.set(e.id, { limit: e.limit, limitAt: e.limitAt, ordinaryAt: e.ordinaryAt, carriedFails: e.carriedFails });
  const counted = group.filter((g) => {
    const e = readEntry(common, g.entry.id) ?? g.entry;
    return fixesToo || !ridesFree(e, main);
  }).length;
  const limit = Math.max(1, Math.ceil((counted + 1) / 2));
  for (const e of live) {
    const move = moveLandEntry(e, { kind: 'group_failed', main, limit, demoteFix: fixesToo }, { ownerAlive: isPidAlive(e.pid), inRunning: false });
    if (move.action === 'write') writeEntry(common, move.entry);
  }
  return () => {
    for (const [id, was] of before) {
      const now = readEntry(common, id);
      if (!now || now.result) continue;
      const move = moveLandEntry(now, { kind: 'restore_halve', before: was }, { ownerAlive: isPidAlive(now.pid), inRunning: false });
      if (move.action === 'write') writeEntry(common, move.entry);
    }
  };
}

// What an --only names, each step's files one by one ("runner unit
// tests=a.ts b.ts" is two), or the step by itself where it names none.
export const lookedFor = (only: string): string[] =>
  only.split(';').flatMap((e) => {
    const [name, files] = [e.split('=')[0], e.split('=').slice(1).join('=')];
    return files.trim() ? files.trim().split(/\s+/).map((f) => `${name}=${f}`) : [name];
  });

// Main is seen to fail by itself some of what a group failed: every fix
// waiting rides free again on it, so a repair goes into the next check.
export function freeFixes(common: string, main: string): void {
  for (const e of waiting(common)) {
    if (e.ordinaryAt !== main || e.result) continue;
    const { ordinaryAt: _o, ...rest } = e;
    writeEntry(common, rest);
  }
}

// A landing passed after a group check of it failed (landLocked): those of
// that group left out of the passing one are where the failure was. One by
// itself is set aside to be checked alone, never in anyone's group again;
// so is any fix among them (a fix rides in every group outside the limit,
// so the one way it's ever left out is that a group of only fixes and the
// holder failed). It may only fail with the holder, so it isn't refused.
// The others keep the limit the halving gave them, moved onto the main
// that's just landed: the failure was in them, not in the old main, and
// starting again from whole groups lost that. On 17 Nov a broken landing
// at the front of the line went into each holder's group in turn, the
// halving narrowed every one down to the holder alone, and each landed
// only itself: over four hours, nothing else from that line.
export function setAside(common: string, oldMain: string, newMain: string, holder: string, failed: QueueEntry[], landed: Set<string>, out: (l: string) => void): void {
  const rest = failed.map((e) => readEntry(common, e.id)).filter((e): e is QueueEntry => !!e && !e.result && !e.refused && !landed.has(e.id));
  const one = rest.length === 1;
  const aside: string[] = [];
  for (const e of rest) {
    const ownerAlive = isPidAlive(e.pid);
    if (one || ridesFree(e, oldMain)) {
      const move = moveLandEntry(e, {
        kind: 'set_aside',
        at: Date.now(),
        why: `Checking ${e.branch} by itself: a group check with it and ${holder} failed, and ${holder}'s next check without it passed.`,
      }, { ownerAlive, inRunning: false });
      if (move.action === 'drop') {
        leaveQueue(common, e.id);
      } else if (move.action === 'write') {
        writeEntry(common, move.entry);
      }
      aside.push(e.branch);
    } else {
      const move = moveLandEntry(e, { kind: 'move_limit', oldMain, newMain }, { ownerAlive, inRunning: false });
      if (move.action === 'write') writeEntry(common, move.entry);
    }
  }
  if (aside.length) out(`Set aside to be checked by ${aside.length > 1 ? 'themselves' : 'itself'}, as the group failed with ${aside.length > 1 ? 'them' : 'it'} and passed without: ${aside.join(', ')}.`);
}

async function landLocked(
  t: LandTarget,
  opts: LandOptions,
  times: { file: string; wait: LockWait; entryId?: string },
  common: string,
  gitDir: string,
  startLimit: { limit: number; at?: string } | undefined,
): Promise<number> {
  const out = opts.out ?? ((l: string) => process.stdout.write(l + '\n'));
  const err = opts.err ?? ((l: string) => process.stderr.write(l + '\n'));
  const fail = (...lines: string[]): number => {
    err(lines.join('\n'));
    return 1;
  };

  let offlineSampler: NodeJS.Timeout | undefined;
  const clearOfflineClock = (): void => {
    if (offlineSampler) clearInterval(offlineSampler);
    offlineSampler = undefined;
  };
  try {
    // Steps 1 and 2 again: main has likely moved while this waited.
    const ready = await prepare(t, out, err, opts.despiteRed ? undefined : opts.hold, opts.allowFormat);
    if (typeof ready === 'number') return ready;
  const own = ready.commit;
  const main = ready.base;
  // A limit from a failed group check only holds while main is where it
  // was: a failure on an old main (13 Nov: its own compile error) says
  // nothing about a new one, and kept every later landing checked alone.
  let limit = startLimit && startLimit.at === main ? startLimit.limit : Infinity;
  let withFixes = true;
  // Set aside by an earlier holder (setAside): checked by itself, so a
  // landing that broke the others' groups can't break one more.
  const alone = times.entryId ? readEntry(common, times.entryId)?.alone : undefined;
  if (alone) out(alone.why);
  // Once a failed group's landings have each been run alone (findBroken):
  // the ones that passed, which are all that go into this landing's checks
  // from then on. It's done once for each step that failed; a group that
  // fails after it on the same steps is halved. The steps looked for that way. A later failure of a step not among
  // them is looked into too: halving can leave a repair out and show main's
  // own failure in another step (Codex's review, 18 Nov), and only a run on
  // main says that's what it is.
  const looked = new Set<string>();
  // Parts already proven to fail on main itself so later halved retries that
  // skip findBroken (`looked`) still know main caused the failure and never
  // evict unrelated carried landings (Codex review, 6 Dec 2026).
  const mainFailedParts = new Set<string>();
  // Parts each member already passed alone in findBroken, so later halved
  // retries that skip findBroken (`looked`) never blame an already-cleared
  // carried landing for the same failure (Codex review, 6 Dec 2026).
  const clearedPartsByEntry = new Map<string, Set<string>>();
  // Once findBroken has seen main fail some of what failed by itself: then
  // a fix may be its repair, so this holder's later halvings leave the
  // fixes riding free, as before 18 Nov.
  let mainFailsToo = false;
  let allowed: Set<string> | undefined;
  // The others in this landing's last failed group check. When a later
  // check without some of them passes, those it left out are where the
  // failure was (setAside).
  let lastFailed: QueueEntry[] | undefined;
  const runLimits = (): LandRunLimits => ({
    checkMaxMs: landLimits.checkMaxMs,
    offlineMaxMs: landLimits.offlineMaxMs,
    offlineRetryDelaysMs: landLimits.offlineRetryDelaysMs,
    maxRounds: landLimits.maxRounds,
  });
  let runState: LandRunState = createInitialLandRun();
  let offlineClock: ReturnType<typeof createActiveClock> | undefined;
  const landingId = times.entryId ?? crypto.randomUUID();
  let attempt = 0;

  for (;;) {
    if (runState.kind === 'failed') {
      return fail(runState.reason === 'max_rounds'
        ? `Stopped after ${landLimits.maxRounds} check rounds without landing, so ${MAIN} wasn't touched. Run tb land again.`
        : `Landing stopped (${runState.reason}), so ${MAIN} wasn't touched.`);
    }
    // 3. The others waiting go on main first, then this branch on top. The
    // check runs here, on that stack, with HEAD detached at it: the branch
    // itself only moves once it has all landed, so a tb killed partway never
    // leaves other threads' unlanded work on it.
    let checked = own;
    let group: { entry: QueueEntry; tip: string; commits: string }[] = [];
    let check: string | undefined;
    try {
      check = opts.readCheck ? await opts.readCheck() : t.check;
    } catch (e) {
      return fail(`Couldn't read the repo's patches for its check: ${(e as Error).message}`);
    }
    // One that changes what format commands main runs (its --allow-format
    // covers only its own change) is checked and landed by itself, so no
    // other landing's change rides in under that yes (Gemini's third review).
    const ownFormat = await formatChanges(t.path, main, own).catch(() => undefined);
    const formatAlone = !ownFormat || ownFormat.entries.length > 0 || ownFormat.configs.length > 0;
    if (!opts.dryRun && !ready.hasMerge && !alone && !formatAlone && !opts.checkHere) {
      let stacked = await stackWaiting(t, common, main, limit, check ?? null, opts.checkFrom ?? '', withFixes, true, allowed);
      let top = stacked.group.length ? await replayFormatted(t.path, main, own, stacked.tip, main) : undefined;
      // Held on GitHub for what the others change (not a fix's, which is
      // the repair): then only the fixes go with it, and the others go by
      // themselves later, each hearing why. Still held with only the fixes
      // (this one's own change, moved by one): it goes alone.
      if (opts.hold && top && (await groupHeld(t, main, stacked.group, top, opts))) {
        stacked = await stackWaiting(t, common, main, limit, check ?? null, opts.checkFrom ?? '', withFixes, false, allowed);
        top = stacked.group.length ? await replayFormatted(t.path, main, own, stacked.tip, main) : undefined;
        if (top && (await groupHeld(t, main, stacked.group, top, opts))) top = undefined;
      }
      if (stacked.group.length) {
        if (top && top !== stacked.tip) {
          try {
            fs.writeFileSync(detachedMarker(gitDir), JSON.stringify({ branch: t.branch, own, top }));
          } catch {
            // Only recovery after a crash reads it.
          }
          if ((await git(t.path, ['checkout', '-q', '--detach', top])).ok) {
            checked = top;
            group = stacked.group;
          } else {
            fs.rmSync(detachedMarker(gitDir), { force: true });
          }
        }
      }
    }
    const together = group.map((g) => g.entry.branch);
    // Back on the branch, as it was, after a group check that didn't land.
    // Commits made on the stack meanwhile go onto the branch (leaveStack),
    // and then this run stops rather than land without them: `carried`.
    let stuck = `${t.path} is left with HEAD detached at the checked group; run git checkout ${t.branch} there.`;
    let carried = false;
    const back = async (): Promise<boolean> => {
      if (!group.length) return true;
      const r = await leaveStack(t, gitDir, own, checked);
      if (!r.ok) {
        stuck = r.reason;
        return false;
      }
      fs.rmSync(detachedMarker(gitDir), { force: true });
      if (r.carried) {
        carried = true;
        out(r.carried);
      }
      return true;
    };
    const committedMeanwhile = `Commits were made in ${t.path} while it was being checked, so nothing landed; they're on ${t.branch} now. Wait for tb land to finish before committing there, and run tb land again to land them.`;

    try {
      // The stack has the others' patches too, so read it again there.
      if (group.length) check = opts.readCheck ? await opts.readCheck() : t.check;
    } catch (e) {
      await back();
      return fail(`Couldn't read the repo's patches for its check: ${(e as Error).message}`);
    }
    // Nothing to check when this landing changes no file from main (a
    // commit with only a trailer, say): a check of main's own tree finds
    // nothing new and cost a fork 10 to 30 minutes a time (Ville, 21 Nov).
    // No line in the times log either, as the updater takes a passing one as
    // proof the tests ran on that commit.
    // `check` itself stays set: pushMain checks a merge with GitHub's main
    // by it (Gemini's review). And a git that answers neither question never
    // counts as the same tree.
    let skipCheck = false;
    if (check && !group.length && !opts.dryRun) {
      const ownTree = await gitOut(t.path, ['rev-parse', `${checked}^{tree}`]);
      const mainTree = await gitOut(t.path, ['rev-parse', `${main}^{tree}`]);
      if (ownTree && /^[0-9a-f]{40,64}$/.test(ownTree) && ownTree === mainTree) {
        out('No file changes from main, so it lands without the check.');
        skipCheck = true;
      }
    }
    // From here each of the others stays in the line if its tb goes, and
    // lands once a check with it passes (isCarried, land-queue.ts). One that
    // left the line since it was stacked (stopped: it said nothing of it
    // landed) is left out: stacked again without it (Codex's and Gemini's
    // reviews). Read again after the mark, as it may leave just then.
    if (group.length) {
      const gone = async (): Promise<string[]> => {
        const left: string[] = [];
        for (const g of group) {
          const now = readEntry(common, g.entry.id);
          if (!now || (!isCarried(now) && !(await ownerWaiting(common, now)))) left.push(g.entry.branch);
        }
        return left;
      };
      // None marked unless all are still there: a mark says a check started.
      let left = await gone();
      if (!left.length) {
        for (const g of group) {
          const now = readEntry(common, g.entry.id);
          if (!now) continue;
          const move = moveLandEntry(now, { kind: 'mark_in_check', at: Date.now() }, { ownerAlive: isPidAlive(now.pid), inRunning: true });
          if (move.action === 'write') writeEntry(common, move.entry);
        }
        left = await gone();
      }
      if (left.length) {
        const what = `${left.join(', ')} left the line before the check started`;
        if (!(await back())) return fail(`${what}, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
        runState = moveLandRun(runState, { kind: 'restack_before_check' }, runLimits());
        out(`${what}, so the others are stacked again without ${left.length > 1 ? 'them' : 'it'}.`);
        continue;
      }
    }
    if (check && !skipCheck) {
      runState = moveLandRun(runState, { kind: 'start_check', groupSize: group.length + 1 }, runLimits());
      if (runState.kind === 'failed') {
        if (!(await back())) return fail(`Stopped after ${landLimits.maxRounds} check rounds, so nothing landed. ${stuck}`);
        return fail(`Stopped after ${landLimits.maxRounds} check rounds without landing, so ${MAIN} wasn't touched. Run tb land again.`);
      }
      if (opts.checkHere && !opts.dryRun && !alone) out('No check host is set, so this landing is checked by itself, on this machine.');
      out(group.length
        ? `Running the check, together with ${together.join(', ')}: ${check}`
        : `Running the check: ${check}`);
      const runningEntries = [...(times.entryId ? [times.entryId] : []), ...group.map((g) => g.entry.id)];
      const startedAt = Date.now();
      attempt++;
      setRunning(common, {
        startedAt, branches: [t.branch, ...together], pid: process.pid,
        entries: runningEntries,
      });
      const prefer = group.length
        ? checkPreference(opts.checkHost ?? process.env.THREADBEAR_CHECK_HOST, group.map((g) => g.entry.checkHost))
        : undefined;
      // THREADBEAR_CHECK_GROUP says it's a group's check even when nobody
      // asked for a host, so check.sh never takes the holder's own (an empty
      // one would run everyone's check on this Mac; Codex's second review).
      const groupEnv: NodeJS.ProcessEnv = group.length ? { THREADBEAR_CHECK_GROUP: '1', ...(prefer ? { THREADBEAR_CHECK_PREFER: prefer } : {}) } : {};
      const r = await runCheck(
        check,
        t.path,
        opts.shell,
        { ...groupEnv, ...(opts.full ? { THREADBEAR_CHECK_FRESH: '1' } : {}) },
        runState.kind === 'checking' ? runState.timeoutMs : landLimits.checkMaxMs,
        landLimits.checkWallMaxMs,
      );
      setRunning(common, undefined);
      // Whether the check ran on the commit it's logged for: asked before the
      // line is written, as the runner's updater takes a passing line as
      // proof for that commit (update.ts, landChecked), and a check of files
      // edited meanwhile proves nothing about it (Codex, 13 Nov). The same
      // questions are asked again below, where they stop the landing.
      const unchanged =
        (await gitOut(t.path, ['rev-parse', 'HEAD'])) === checked &&
        (await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all'])) === '';
      const intact = r.ok && unchanged;
      // Failed on this very commit, and not for the check host's own trouble:
      // what failedBefore (land-queue.ts) needs to turn it away next time.
      const failedClean = !r.ok && !r.stopped && unchanged && !HOST_TROUBLE.test(r.text);
      logCheckTimes(times.file, {
        at: new Date().toISOString(),
        branch: t.branch,
        ...(group.length ? { together } : {}),
        commit: checked,
        ok: r.ok,
        ...(r.ok ? {} : { exit: r.code }),
        seconds: Math.round(r.durationMs / 1000),
        // Only the first attempt acquired the lock. A group member's
        // age at the start of this attempt includes any previous attempts.
        landingId, attempt,
        ...(attempt === 1 ? times.wait : {}),
        ...(group.length ? { togetherWaitSeconds: group.map(({ entry }) => Math.max(0, Math.round((startedAt - entry.at) / 1000))) } : {}),
        checkGapSeconds: r.checkGapSeconds,
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...parseCheckTimes(r.text),
        ...(opts.checkHere ? { here: true } : {}),
        // After what the check printed, so nothing it prints can be these.
        check,
        ...(intact ? { intact: true } : {}),
        // With the main it was on: the steps go by what changes from there.
        ...(failedClean ? { failedClean: true, base: main } : {}),
      });
      if (!r.ok && r.stopped) {
        runState = moveLandRun(runState, { kind: 'check_timed_out' }, runLimits());
        if (!(await back())) return fail(`The check timed out, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
        return fail(
          `The check timed out after ${Math.round(landLimits.checkMaxMs / 60_000)} min${group.length ? ` (checking ${group.length + 1} landings together)` : ''}, so ${MAIN} wasn't touched. The last lines of its output:`,
          '',
          ...r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
          '',
          'Run tb land again.',
        );
      }
      // All configured check hosts were unreachable (offline or waking from
      // laptop sleep): wait with bounded backoff for connectivity to return
      // rather than falling back onto this Mac or blaming the landings.
      if (!r.ok && r.code === CHECK_HOSTS_OFFLINE) {
        if (!(await back())) return fail(`No check host could be reached, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
        if (!offlineClock) {
          offlineClock = createActiveClock();
          offlineSampler = setInterval(() => offlineClock?.sample(), SLEEP_TICK_MS);
          offlineSampler.unref();
        }
        const elapsed = offlineClock.activeMs();
        runState = moveLandRun(runState, { kind: 'hosts_offline', elapsedActiveMs: elapsed }, runLimits());
        if (runState.kind === 'waiting_hosts') {
          const waitSecs = Math.max(1, Math.round(runState.retryAfterMs / 1000));
          out(`No check host could be reached (offline or waking from sleep); waiting ${waitSecs}s before retrying (attempt ${runState.attempt}).`);
          const waitStartedAt = Date.now();
          const activeBefore = offlineClock.activeMs(waitStartedAt);
          const retryAt = waitStartedAt + runState.retryAfterMs;
          setRunning(common, {
            startedAt: Date.now(),
            branches: [t.branch, ...together],
            pid: process.pid,
            entries: runningEntries,
            waitingHosts: { attempt: runState.attempt, retryAt },
          });
          let leftWait = runState.retryAfterMs;
          while (leftWait > 0) {
            const slice = Math.min(leftWait, SLEEP_TICK_MS);
            await new Promise((res) => setTimeout(res, slice));
            offlineClock.sample();
            leftWait -= slice;
          }
          setRunning(common, undefined);
          // A wait may exhaust the budget, so log it without depending
          // on another attempt. No check result or seconds on a wait row.
          const end = Date.now();
          const offlineWaitMs = Math.max(0, end - waitStartedAt);
          const offlineGapMs = Math.max(0, offlineWaitMs - (offlineClock.activeMs(end) - activeBefore));
          logCheckTimes(times.file, { at: new Date(end).toISOString(), landingId, attempt, offlineWaitMs, offlineGapMs });
          runState = moveLandRun(runState, { kind: 'retry_due', elapsedActiveMs: offlineClock.activeMs() }, runLimits());
          if (runState.kind === 'ready') continue;
        }
        clearOfflineClock();
        offlineClock = undefined;
        return fail(
          `No check host could be reached after retrying${group.length ? ` (${group.length + 1} landings)` : ''}, so ${MAIN} wasn't touched. That's the network or hosts, not ${group.length ? 'any landing in it' : 'this landing'}. The last lines of its output:`,
          '',
          ...r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
          '',
          'Run tb land again once a check host is reachable (or pass THREADBEAR_CHECK_HOST="" to check locally).',
        );
      }
      // Connectivity worked for this check: reset any prior offline budget.
      clearOfflineClock();
      offlineClock = undefined;
      // No check host could run it: one ran out of disk partway (and again
      // when tried elsewhere), or none had room or answered. That's the
      // hosts' trouble, not any landing's, so nothing is halved or looked
      // for: on 20 Nov a group failed when the cloud box ran out of disk,
      // and each landing in it was checked alone for a fault none had.
      if (!r.ok && r.code === CHECK_HOSTS_UNAVAILABLE) {
        runState = moveLandRun(runState, { kind: 'hosts_unavailable' }, runLimits());
        if (!(await back())) return fail(`No check host could run the check, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
        return fail(
          `No check host could run the check${group.length ? ` of ${group.length + 1} landings together` : ''}, so ${MAIN} wasn't touched. That's the hosts' trouble, not ${group.length ? 'any landing in it' : 'this landing'}. The last lines of its output:`,
          '',
          ...r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES),
          '',
          'Run tb land again: the lines above say which host and why.',
        );
      }
      if (!r.ok && group.length) {
        lastFailed = group.map((g) => g.entry);
        // The halving goes on the others' entries before anything slow
        // (findBroken, the output, putting the branch back): a holder whose
        // tb dies after this (an agent's two-hour command limit, 18 Nov)
        // otherwise took the only record of the failure with it, and the
        // next holder stacked the same mix again. Twice that day a group of
        // eight or nine failed feature pairing and nothing was narrowed.
        // Put back below when findBroken explains the failure by name.
        // Fixes too (fixesToo): see below for when they ride free again.
        let unhalve = halveGroup(common, main, group, !mainFailsToo);
        // Show the group's failure now: finding the individual landing can
        // take several more checks, and its logs are already available.
        out([
          `The check failed with ${group.length + 1} landings together${r.code !== undefined ? ` (exit ${r.code})` : ''}, so ${MAIN} wasn't touched. The last lines of its output:`,
          'Wait for tb land to finish before editing this worktree.',
          '',
          r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES).join('\n').slice(-8000),
        ].join('\n'));
        // One of them (or two together) broke it. Halve the group and go
        // again, this one with the first half; the rest wait their turn.
        // No individual landing is refused until its own check fails.
        if (!(await back())) return fail(`The check failed with ${group.length + 1} landings together, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
        // Which of them broke it: first by running only what failed on each
        // alone (findBroken), when the check says what that was. Not for a
        // check read from a subfolder (it runs from the root here). With a
        // fix in the group too: what main fails by itself is never blamed
        // on anyone (findBroken runs main first), and a broken "fix" is
        // found like any other. On 17 Nov half the line had landed with
        // --despite-red, so no failed group was ever looked into alone, and
        // a broken fix at the front of it failed every group for hours.
        const said = opts.checkFrom ? undefined : onlyFailed(r.text);
        // By file where it names them (the runner's unit tests): main may
        // fail one file of a step and a pair of landings another.
        const parts = said ? lookedFor(said) : [];
        const only = parts.some((k) => !looked.has(k)) ? said : undefined;
        runState = moveLandRun(runState, { kind: 'check_failed', hasGroup: true, canIsolate: Boolean(only) }, runLimits());
        let mainCausedFailure = parts.length > 0 && parts.every((k) => mainFailedParts.has(k) || mainFailedParts.has(k.split('=')[0]));
        if (only) {
          for (const k of parts) looked.add(k);
          out('Running only what failed on each of them by itself, to find which broke it.');
          setRunning(common, {
            startedAt: Date.now(), branches: [t.branch, ...together], pid: process.pid,
            entries: runningEntries,
          });
          const failedOn = parseCheckTimes(r.text).host;
          const result = await findBroken({
            landingId, attempt,
            t, common, main, own, group, check, only, env: groupEnv, shell: opts.shell, timesFile: times.file,
            ...(failedOn && CHECKED_ON.test(failedOn) ? { host: failedOn } : {}),
          });
          const found = typeof result === 'object' ? result : undefined;
          if (result === 'main fails it') {
            mainCausedFailure = true;
            for (const k of parts) mainFailedParts.add(k);
          }
          if (found) {
            for (const stepName of found.mainFailed) mainFailedParts.add(stepName);
            const checkedParts = lookedFor(found.only);
            for (const id of found.passed) {
              let cleared = clearedPartsByEntry.get(id);
              if (!cleared) {
                cleared = new Set<string>();
                clearedPartsByEntry.set(id, cleared);
              }
              for (const k of checkedParts) cleared.add(k);
            }
          }
          // Main fails some of what failed by itself: a fix may be its
          // repair, so fixes ride in every group again, outside the limit,
          // as on 13 Nov. Otherwise what failed is in the landings, fixes
          // as much as any, and they stay halved with the rest.
          if (result === 'main fails it' || found?.brokeOnMain) {
            mainFailsToo = true;
            unhalve();
            // Every fix in the line, not only this group's: an earlier
            // holder that died may have halved one this group left out.
            freeFixes(common, main);
            unhalve = halveGroup(common, main, group, false);
          }
          setRunning(common, undefined);
          const tailOf = (text: string): string => text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES).join('\n').slice(-8000);
          const why = (branch: string, text: string): string => [
            `The check failed with ${group.length + 1} landings together, and what failed in it fails on ${branch} by itself too (on ${MAIN} at ${main.slice(0, 9)}, without the others), so ${MAIN} wasn't touched. The last lines of that run:`,
            '',
            tailOf(text),
            '',
            'Fix it, commit, and run tb land again.',
          ].join('\n');
          if (found?.mainFailed.length) out(`${MAIN} fails ${found.mainFailed.join(', ')} by itself too, so only ${found.only.split(';').map((e) => e.split('=')[0]).join(', ')} is run on each.`);
          if (found) {
            const leftOut: string[] = [];
            for (const g of group) {
              const text = found.failed.get(g.entry.id);
              if (text === undefined) continue;
              const now = readEntry(common, g.entry.id);
              if (!now || now.result || now.refused) continue;
              const move = moveLandEntry(now, { kind: 'refuse', text: why(g.entry.branch, text), at: main }, { ownerAlive: isPidAlive(now.pid), inRunning: false });
              if (move.action === 'drop') leaveQueue(common, g.entry.id);
              else if (move.action === 'write') writeEntry(common, move.entry);
              leftOut.push(g.entry.branch);
            }
            if (leftOut.length) out(`Left out, as what failed fails on ${leftOut.length > 1 ? 'each of them' : 'it'} alone: ${leftOut.join(', ')}.`);
            if (found.own === 'failed') {
              runState = moveLandRun(runState, { kind: 'isolated_own_failed' }, runLimits());
              unhalve();
              return fail(why(t.branch, found.ownText));
            }
            // Someone was left out, or the time ran out with some not yet
            // run: the next check is this one with those known to pass.
            if (found.failed.size || (found.left && found.passed.size)) {
              unhalve();
              // Found by name, so nobody is left to check alone for it.
              if (found.failed.size) lastFailed = undefined;
              allowed = found.passed;
              runState = moveLandRun(runState, { kind: 'isolated_retry' }, runLimits());
              out(allowed.size ? 'Checking again with the ones that passed it.' : 'Checking this one again without them.');
              continue;
            }
            if (!found.left && found.own === 'passed') out('Each of them passes it alone, so it takes more than one of them (or it fails only now and then).');
            if (!found.brokeOnMain && group.some((g) => g.entry.fix)) out(`${MAIN} passes what failed by itself, so the fixes (--despite-red) in the group are halved with the rest.`);
          }
          runState = moveLandRun(runState, { kind: 'halve_retry' }, runLimits());
        }
        // Record a failed group check against dead carried members only when
        // main itself was not what failed and findBroken did not already clear
        // that member (never tentatively inside halveGroup, where a concurrent
        // waiting() could delete an entry before unhalve() restores it).
        if (!mainCausedFailure) {
          for (const g of group) {
            const cleared = clearedPartsByEntry.get(g.entry.id);
            if (
              cleared &&
              parts.length > 0 &&
              parts.every((k) => {
                const step = k.split('=')[0];
                return mainFailedParts.has(k) || mainFailedParts.has(step) || cleared.has(k) || cleared.has(step);
              })
            ) {
              continue;
            }
            const now = readEntry(common, g.entry.id);
            if (!now) continue;
            const move = moveLandEntry(now, { kind: 'record_carried_fail' }, { ownerAlive: isPidAlive(now.pid), inRunning: false });
            if (move.action === 'drop') leaveQueue(common, g.entry.id);
            else if (move.action === 'write') writeEntry(common, move.entry);
          }
        }
        // Fixes come along outside the limit, so once it's down to this one
        // and those, they're left out next, to see whose it is.
        if (countedIn(common, main, group) === 0) withFixes = false;
        limit = halvedLimit(common, main, group);
        out('Checking them in smaller groups to find which.');
        continue;
      }
      if (!r.ok) {
        runState = moveLandRun(runState, { kind: 'check_failed', hasGroup: false, canIsolate: false }, runLimits());
        const tail = r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES);
        return fail(
          `The check failed${r.code !== undefined ? ` (exit ${r.code})` : ''}, so ${MAIN} wasn't touched. The last lines of its output:`,
          '',
          ...tail,
          '',
          'Fix it, commit, and run tb land again.',
        );
      }
      runState = moveLandRun(runState, { kind: 'check_passed' }, runLimits());
      out(`The check passed (${Math.round(r.durationMs / 1000)} s).`);
    } else {
      runState = moveLandRun(runState, { kind: 'skip_check' }, runLimits());
    }

    if ((await gitOut(t.path, ['rev-parse', 'HEAD'])) !== checked ||
        (await gitOut(t.path, ['rev-parse', t.branch])) !== own ||
        (await gitOut(t.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) !== (group.length ? 'HEAD' : t.branch) ||
        (await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all'])) !== '') {
      if (group.length && (await gitOut(t.path, ['rev-parse', t.branch])) === own &&
          (await gitOut(t.path, ['status', '--porcelain', '--untracked-files=all'])) === '') {
        if (!(await back())) return fail(`The branch or files in ${t.path} changed while the check ran, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
      }
      return fail(`The branch or files in ${t.path} changed while the check ran, so nothing landed.${group.length ? ` (The check was of ${t.branch} with ${together.join(', ')}; HEAD was detached at it, so check out ${t.branch} if it still is.)` : ''} Commit the changes and run tb land again.`);
    }

    // One whose tb went during the check (killed: on 12 Nov session
    // restarts killed waiting tb lands again and again, and checking again
    // without each one meant two passing group checks in a row landed
    // nothing) still lands, as long as its branch still has what it asked
    // to land (stillAsked): that's what it asked for. Its next tb land then
    // has nothing to land. Its branch rebased by that next tb land counts:
    // on 23 Nov that alone threw away two passing checks of six and ten
    // landings. One whose branch was rewritten without them is checked
    // again without.
    if (group.length) {
      const movedOn = [];
      for (const g of group) {
        if (await ownerWaiting(common, g.entry)) continue;
        if (!(await stillAsked(t.path, g.entry))) {
          movedOn.push(g.entry.branch);
          leaveQueue(common, g.entry.id);
        }
      }
      if (movedOn.length) {
        const what = `${movedOn.join(', ')} stopped waiting and ${movedOn.length > 1 ? 'their branches no longer have' : 'its branch no longer has'} what was checked`;
        if (!(await back())) return fail(`${what}, so nothing landed. ${stuck}`);
        if (carried) return fail(committedMeanwhile);
        runState = moveLandRun(runState, { kind: 'recheck_moved_on' }, runLimits());
        out(`${what}, so it's checked again without ${movedOn.length > 1 ? 'them' : 'it'}.`);
        continue;
      }
    }

    // Asked again now the check is done: a run that was going when it
    // started may have failed since. Others in the group wait their turn.
    if (opts.hold && !opts.dryRun) {
      const held = group.length ? await groupHeld(t, main, group, checked, opts) : opts.despiteRed ? undefined : await holdFor(t.path, main, checked, opts.hold);
      if (held) {
        if (!(await back())) err(stuck);
        return fail(held);
      }
    }

    if (opts.dryRun) {
      out(`Would land on ${MAIN} in ${t.mainCheckout}:`);
      out(ready.commits);
      return 0;
    }

    // 4. Fast-forward main where it's checked out. Asked again first: the
    // check took minutes, and on 12 Nov a rebase someone started in the
    // main checkout meanwhile had HEAD detached, so the merge moved that
    // instead of main, and the rebase's end set main without it.
    const unready = await mainNotReady(t.mainCheckout);
    if (unready) {
      if (!(await back())) err(stuck);
      return fail(unready);
    }
    const before = await gitOut(t.mainCheckout, ['rev-parse', `refs/heads/${MAIN}`]);
    if (before && opts.home && isHeldUnvouched(opts.home, t.mainCheckout, before)) {
      if (!(await back())) err(stuck);
      return fail(`Automatic self-update is paused on ${MAIN} (${before.slice(0, 9)}) because it moved while a thread below Full access was running. Inspect ${MAIN} and run "tb updates approve ${before.slice(0, 9)}" from a terminal before landing on top of it.`);
    }
    if (opts.home) recordLandedMain(opts.home, t.mainCheckout, checked, 'land');
    const merge = await git(t.mainCheckout, ['merge', '--ff-only', checked]);
    if (!merge.ok) {
      if (!(await back())) err(stuck);
      const text = merge.stderr + merge.stdout;
      const files = overwrittenFiles(text);
      if (files.length) {
        return fail(
          `The main checkout at ${t.mainCheckout} has uncommitted changes in files this would change, so nothing landed:`,
          ...files.map((f) => `  ${f}`),
          `Commit or move those changes there (someone else may be working on them), then run tb land again.`,
        );
      }
      if (/fast-forward/i.test(text)) return fail(`${MAIN} moved while this ran, so nothing landed. Run tb land again.`);
      return fail(`git merge --ff-only ${t.branch} failed in ${t.mainCheckout}, so nothing landed: ${firstLine(text)}`);
    }
    // And it's main that moved, as its reflog says, not some other HEAD.
    const after = await gitOut(t.mainCheckout, ['rev-parse', `refs/heads/${MAIN}`]);
    const logged = await gitOut(t.mainCheckout, ['reflog', '-1', '--format=%H', `refs/heads/${MAIN}`]);
    const onMain = await gitOut(t.mainCheckout, ['symbolic-ref', '-q', 'HEAD']);
    if (after !== checked || logged !== checked || onMain !== `refs/heads/${MAIN}`) {
      if (!(await back())) err(stuck);
      return fail(
        `git merge --ff-only in ${t.mainCheckout} finished, but ${MAIN} is at ${after?.slice(0, 9) ?? 'nothing git can read'} (was ${before?.slice(0, 9) ?? '?'}), not the checked ${checked.slice(0, 9)}, and HEAD there is ${onMain || 'detached'}. Nothing landed.`,
        `Something else is working in the main checkout. Look at git status and git reflog there, then run tb land again.`,
      );
    }

    // 5. What landed. The others hear from their entries; this branch moves
    // to its commits as they landed. Flush only the accepted group merge log
    // now that main actually moved to `checked`.
    let mine = ready.commits;
    if (group.length) {
      for (const g of group) {
        // Asked before its result is written, as ownerWaiting reads a
        // result as gone, and a waiting tb now moves its own branch as soon
        // as it sees one, maybe before this gets there (Gemini's review).
        const waits = g.tip !== g.entry.commit && (await ownerWaiting(common, g.entry));
        const now = readEntry(common, g.entry.id);
        if (now) writeEntry(common, { ...now, result: { landed: g.tip, commits: g.commits, together: [t.branch, ...together.filter((b) => b !== g.entry.branch)] } });
        // One whose tb has gone never hears: move its branch here, as it
        // would have, or its next tb land would land a commit made empty
        // on purpose a second time (rebase keeps those).
        // Not when it landed as it was (first in the stack, so rebased to
        // the same commits, as happens within the same second): there's
        // nothing to move, and a note from a commit to itself made its next
        // tb land say it moved the branch (red on GitHub's Linux, 13 Nov).
        // The note either way: one stopped just after this asked, or left
        // dirty while it looked, has its next tb land move it.
        if (g.tip !== g.entry.commit) {
          writeLandedFor(common, g.entry.commit, g.tip);
          if (!waits) await moveGoneBranch(g.entry, g.tip);
        }
      }
      // Through leaveStack, as a commit made since the check was looked at
      // would otherwise be checked out away.
      const moved = (await git(t.path, ['update-ref', `refs/heads/${t.branch}`, checked, own])).ok
        ? await leaveStack(t, gitDir, checked, checked)
        : undefined;
      if (moved?.ok) {
        fs.rmSync(detachedMarker(gitDir), { force: true });
        if (moved.carried) out(moved.carried);
      } else if (moved) err(`It landed, and ${t.branch} is on what landed. ${moved.reason}`);
      else err(`It landed, but ${t.branch} couldn't be moved to it in ${t.path}: HEAD is detached at what landed. Run git checkout ${t.branch} there and git reset --keep ${MAIN}.`);
      mine = (await gitOut(t.path, ['log', '--oneline', '--first-parent', `${group.at(-1)!.tip}..${checked}`])) ?? mine;
    }
    out(`Landed on ${MAIN} in ${t.mainCheckout}:`);
    out(mine);
    if (group.length) out(`In the same check, and landed with it: ${together.join(', ')}.`);
    if (lastFailed) setAside(common, main, checked, t.branch, lastFailed, new Set(group.map((g) => g.entry.id)), out);
    // Still under the lock: a fold of GitHub's main moves main here too.
    // Never a reason to fail the landing, which is done.
    if (opts.push) {
      try {
        await pushMain({ mainCheckout: t.mainCheckout, common, check, shell: opts.shell, timesFile: times.file, out, ...(opts.home ? { home: opts.home } : {}) });
      } catch (e) {
        out(`Landed, but ${MAIN} wasn't pushed to GitHub: ${(e as Error).message}`);
      }
    }
    return 0;
  }
  } finally {
    clearOfflineClock();
  }
}

// After a landing, main goes to GitHub (`push`, from runner.json's
// pushAfterLanding). On 17 Nov main here was 36 commits ahead of GitHub's
// and GitHub's 9 hours stale: GitHub's main had three commits of its own,
// so scripts/sync-main.sh needed the landing lock, and with landings queued
// all afternoon it waited over an hour and never got it. The landing's own holder has the lock already, so it does it:
//
// - GitHub's main is behind this one: push.
// - GitHub's has moved too: merge it in (a merge, never a rebase, so main
//   here only ever fast-forwards and no queued landing's base is rewritten),
//   check that merge in the land-alone checkout, fast-forward main to it and
//   push. A conflict or failed check leaves main as it landed, says why, and
//   isn't tried again for the same GitHub main for a few hours, as each try
//   is a whole check with everyone waiting behind it.
const PUSH_MEMO = 'threadbear-land-push.json';
export const pushLimits = { retryMs: 6 * 3600_000 };

async function pushMain(a: {
  mainCheckout: string;
  common: string;
  check: string | undefined;
  shell?: string[];
  timesFile: string;
  out: (line: string) => void;
  home?: string;
}): Promise<void> {
  const { mainCheckout: mc, out } = a;
  // Nobody's there to answer a password or host key prompt.
  const quiet: NodeJS.ProcessEnv = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' };
  const notPushed = (why: string): void => out(`${MAIN} wasn't pushed to GitHub: ${why}`);
  const fetch = async (): Promise<string | undefined> => {
    const f = await git(mc, ['fetch', '-q', 'origin', MAIN], quiet);
    if (!f.ok) {
      notPushed(`fetching GitHub's failed (${firstLine(f.stderr || f.stdout)}). The next landing tries again, or run scripts/sync-main.sh.`);
      return undefined;
    }
    return gitOut(mc, ['rev-parse', `refs/remotes/origin/${MAIN}`]);
  };
  const push = async (commit: string): Promise<boolean> => (await git(mc, ['push', '-q', 'origin', `${commit}:refs/heads/${MAIN}`], quiet)).ok;
  const count = async (range: string): Promise<string> => (await gitOut(mc, ['rev-list', '--count', range])) ?? '?';

  const here = await gitOut(mc, ['rev-parse', `refs/heads/${MAIN}`]);
  if (!here) return notPushed(`couldn't read ${MAIN} in ${mc}.`);
  let there = await fetch();
  if (!there) return;
  if (there === here) return;
  if ((await git(mc, ['merge-base', '--is-ancestor', there, here])).ok) {
    const pushed = await git(mc, ['push', '-q', 'origin', `${here}:refs/heads/${MAIN}`], quiet);
    if (pushed.ok) return out(`Pushed ${MAIN} to GitHub (${await count(`${there}..${here}`)} commits).`);
    // Refused because GitHub's moved meanwhile: then it's a fold, below.
    // Anything else (credentials, a rule on the branch) is said as it is,
    // not taken for that: a fold would only make a needless merge and run a
    // whole check with the lock held (Codex, 17 Nov).
    there = await fetch();
    if (!there) return;
    if ((await git(mc, ['merge-base', '--is-ancestor', there, here])).ok) {
      return notPushed(`GitHub refused the push: ${firstLine(pushed.stderr || pushed.stdout)}`);
    }
  }
  if ((await git(mc, ['merge-base', '--is-ancestor', here, there])).ok) {
    return notPushed(`GitHub's already has it.`);
  }

  // Both have moved.
  const memoFile = path.join(a.common, PUSH_MEMO);
  let memo: { github?: string; at?: number; why?: string } | undefined;
  try {
    memo = JSON.parse(fs.readFileSync(memoFile, 'utf8'));
  } catch {
    memo = undefined;
  }
  if (memo?.github === there && typeof memo.at === 'number' && Date.now() - memo.at < pushLimits.retryMs) {
    return notPushed(`GitHub's ${MAIN} has commits this one doesn't, and bringing them in failed at ${new Date(memo.at).toLocaleTimeString()} (${memo.why ?? 'see an earlier landing'}). It's tried again when GitHub's moves or in a few hours; scripts/sync-main.sh tries now.`);
  }
  const gave = (why: string, more = ''): void => {
    try {
      fs.writeFileSync(memoFile, JSON.stringify({ github: there, at: Date.now(), why }));
    } catch {
      // Then the next landing tries again.
    }
    notPushed(`GitHub's ${MAIN} has commits this one doesn't, and ${why}, so ${MAIN} here is as it landed.${more}`);
  };
  const theirs = (await gitOut(mc, ['log', '--oneline', '--no-decorate', `${here}..${there}`])) ?? '';
  out(`GitHub's ${MAIN} has ${theirs.split('\n').filter(Boolean).length} commits this one doesn't; merging them in and checking that before pushing.`);
  const merged = await git(mc, ['merge-tree', '--write-tree', '--name-only', here, there]);
  if (!merged.ok) {
    const files = merged.stdout.split('\n\n')[0].split('\n').slice(1).filter(Boolean);
    return gave(merged.code === 1 ? `they conflict with it in ${files.join(', ') || 'some files'}` : `git couldn't merge them (${firstLine(merged.stderr)})`,
      ' Bring them together by hand (scripts/sync-main.sh says how).');
  }
  const tree = merged.stdout.split('\n')[0].trim();
  const message = `Bring in GitHub's ${MAIN}\n\nCommits made on GitHub that this Mac's ${MAIN} didn't have:\n\n${theirs}`;
  const fold = await gitOut(mc, ['commit-tree', tree, '-p', here, '-p', there, '-m', message]);
  if (!fold) return gave(`git couldn't make the merge commit`);

  if (a.check) {
    const dir = await aloneCheckout(a.common);
    // main is where check.sh looks for what changed: GitHub's commits.
    if (!dir ||
        !(await git(dir, ['checkout', '-q', '-f', '--detach', fold])).ok ||
        !(await git(dir, ['update-ref', `refs/heads/${MAIN}`, here])).ok ||
        !(await git(dir, ['clean', '-q', '-fdx'])).ok) {
      return notPushed(`there was no checkout to check GitHub's commits in. The next landing tries again.`);
    }
    out(`Running the check on the merge: ${a.check}`);
    setRunning(a.common, { startedAt: Date.now(), branches: [`GitHub's ${MAIN}`], pid: process.pid, entries: [] });
    // To the check hosts as a group's goes, never this Mac for one person's
    // THREADBEAR_CHECK_HOST.
    // From the root, as a landing's own check runs (checkFrom is only where
    // the patch was read from).
    const r = await runCheck(a.check, dir, a.shell, { THREADBEAR_CHECK_GROUP: '1' }, landLimits.checkMaxMs, landLimits.checkWallMaxMs);
    // A check that changed files or moved HEAD didn't check `fold` itself,
    // as for a landing (Codex, 17 Nov).
    const intact = (await gitOut(dir, ['rev-parse', 'HEAD'])) === fold &&
      (await gitOut(dir, ['status', '--porcelain', '--untracked-files=all'])) === '';
    setRunning(a.common, undefined);
    logCheckTimes(a.timesFile, {
      at: new Date().toISOString(),
      branch: `origin/${MAIN}`,
      fold: true,
      commit: fold,
      ok: r.ok,
      ...(r.ok ? {} : { exit: r.code }),
      seconds: Math.round(r.durationMs / 1000),
      ...parseCheckTimes(r.text),
      check: a.check,
      ...(r.ok && intact ? { intact: true } : {}),
    });
    if (r.ok && !intact) return gave(`the check changed files or HEAD in ${dir} as it ran, so it didn't check the merge itself`);
    // The hosts' trouble (or timeout), not the merge's: the next landing
    // tries again, rather than putting off the merge for six hours.
    if (r.stopped) return notPushed(`the check on the merge timed out. The next landing tries again.`);
    if (r.code === CHECK_HOSTS_UNAVAILABLE || r.code === CHECK_HOSTS_OFFLINE) return notPushed(`no check host could run the check on the merge. The next landing tries again.`);
    if (!r.ok) {
      const tail = r.text.trimEnd().split('\n').slice(-CHECK_TAIL_LINES).join('\n').slice(-8000);
      return gave(`the check failed on the merge${r.code !== undefined ? ` (exit ${r.code})` : ''}`, ` The last lines of its output:\n\n${tail}`);
    }
    out(`The check passed on the merge (${Math.round(r.durationMs / 1000)} s).`);
  }

  // As a landing moves main: only from where it was, and only main itself.
  const unready = await mainNotReady(mc);
  if (unready) return notPushed(unready);
  if ((await gitOut(mc, ['rev-parse', `refs/heads/${MAIN}`])) !== here) return notPushed(`${MAIN} moved while GitHub's was being checked. The next landing tries again.`);
  const ff = await git(mc, ['merge', '-q', '--ff-only', fold]);
  if (!ff.ok) {
    const files = overwrittenFiles(ff.stderr + ff.stdout);
    return notPushed(files.length
      ? `the main checkout at ${mc} has uncommitted changes in files GitHub's commits change (${files.join(', ')}). The next landing tries again.`
      : `git merge --ff-only failed in ${mc}: ${firstLine(ff.stderr || ff.stdout)}`);
  }
  if ((await gitOut(mc, ['rev-parse', `refs/heads/${MAIN}`])) !== fold) return notPushed(`${MAIN} didn't end up at the merge; look at git reflog in ${mc}.`);
  if (a.home) recordLandedMain(a.home, mc, fold, 'land');
  if (await push(fold)) {
    fs.rmSync(memoFile, { force: true });
    return out(`Brought GitHub's commits into ${MAIN}, checked, and pushed it to GitHub.`);
  }
  notPushed(`GitHub refused the push (it may have moved again). ${MAIN} here has GitHub's commits now; the next landing pushes it.`);
}

// Why tb land can't move main in the main checkout now, or undefined: HEAD
// has to be main itself (not detached) with nothing half done there, as a
// rebase, merge or cherry-pick in progress would move a detached HEAD and
// then set main without what landed (12 Nov: a sync with GitHub, by hand,
// lost a landing that way).
export async function mainNotReady(mainCheckout: string): Promise<string | undefined> {
  const head = await gitOut(mainCheckout, ['symbolic-ref', '-q', 'HEAD']);
  const gitDirRel = await gitOut(mainCheckout, ['rev-parse', '--git-dir']);
  if (!gitDirRel) return `Git couldn't read the main checkout at ${mainCheckout}, so tb land can't move ${MAIN} there.`;
  const gitDir = path.resolve(mainCheckout, gitDirRel);
  const busy: [string, string][] = [
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['MERGE_HEAD', 'a merge'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
    // A cherry-pick or revert of several, stopped: it's still going after
    // a hand commit takes CHERRY_PICK_HEAD away.
    ['sequencer', 'a cherry-pick or revert'],
  ];
  const found = busy.find(([f]) => fs.existsSync(path.join(gitDir, f)));
  if (found) {
    return `The main checkout at ${mainCheckout} is in the middle of ${found[1]} (${path.join(gitDir, found[0])}), so tb land can't move ${MAIN} there and nothing landed. Someone may be syncing it with GitHub: let them finish or abort it (git status there says which), then run tb land again.`;
  }
  if (head !== `refs/heads/${MAIN}`) {
    const what = head ? head.replace(/^refs\/heads\//, '') : 'a detached HEAD';
    return `The main checkout at ${mainCheckout} is on ${what}, not ${MAIN}, so tb land can't move ${MAIN} there.`;
  }
  return undefined;
}

// The files git names when a merge would overwrite local changes (or
// untracked files) in the checkout: the tab-indented lines after the
// "would be overwritten by merge:" line.
export function overwrittenFiles(text: string): string[] {
  const files: string[] = [];
  let listing = false;
  for (const line of text.split('\n')) {
    if (/would be overwritten by merge:?$/.test(line.trim())) listing = true;
    else if (listing && /^\s+\S/.test(line)) files.push(line.trim());
    else listing = false;
  }
  return files;
}

// Runs the check through a shell, keeping the end of its output (that's
// where a test runner says what failed).
// With `limitMs` (findBroken's runs), it's stopped past that, its whole
// process group, and says so: `stopped`.
// The exit a check sent to the check hosts (scripts/check-remote.sh) ends
// with when no host could run it, rather than a failed step's: none had room,
// or each ran out of disk partway. EX_UNAVAILABLE, as the runner's self-update
// has it (runner/scripts/deploy-steps.mjs).
export const CHECK_HOSTS_UNAVAILABLE = 69;

// The exit check.sh ends with during `tb land` when check-remote.sh reports
// that none of the configured check hosts can be reached (offline or waking
// from laptop sleep), rather than falling back to run the full suite on this
// Mac. EX_NOHOST.
export const CHECK_HOSTS_OFFLINE = 68;

// What a check prints when a step failed for the host's sake, not the
// change's: over the check's time limit or a step's (limit-step.mjs), out of
// disk or low on it (scripts/check-remote.sh), or without cargo (check.sh).
const HOST_TROUBLE = /^This check has been going for \d+ minutes, .*so it was stopped\.|limit-step: error: |ran out of disk during|GiB free when this failed|^\s*No cargo on this check host/m;

// Guard wrapper for Unix checks run in their own detached process group:
//   - Keeps the guard process (PID == PGID) alive after the check command
//     exits until Node confirms stdout/stderr closed (`OK` on fd 3) or sends
//     SIGKILL, so:
//       1) The fd-3 parent-death watcher stays alive even if a wrapper exits
//          early leaving a background worker holding stdout/stderr open — if
//          the landing process gets SIGKILL, EOF on fd 3 kills the group.
//       2) PID/PGID `child.pid` cannot be recycled while Node is still waiting
//          on pipes inherited by a helper in another session, so timeout
//          signals can never hit an unrelated process group.
//   - Reports the check command's exit code on fd 4 once it exits so Node knows
//     both the command and its stdout/stderr pipes have finished before
//     releasing the guard.
const UNIX_CHECK_GUARD = `
trap ':' TERM
"$@" 3<&- 4>&- &
kid=$!
exec 1>/dev/null 2>&1
trap '' TERM
(
  line=""
  if IFS= read -r line <&3 && [ "$line" = "OK" ]; then
    exit 0
  fi
  kill -TERM -$$ 2>/dev/null
  sleep 1
  kill -KILL -$$ 2>/dev/null
) 4>&- &
watcher=$!
exec 3<&-
wait "$kid"
rc=$?
printf '%s\\n' "$rc" >&4 2>/dev/null
exec 4>&-
wait "$watcher"
exit "$rc"
`;

const activeCheckGroups = new Set<number>();
let checkExitHookRegistered = false;

function registerCheckGroup(pgid: number): void {
  activeCheckGroups.add(pgid);
  if (!checkExitHookRegistered) {
    checkExitHookRegistered = true;
    process.once('exit', () => {
      for (const p of activeCheckGroups) {
        try {
          process.kill(-p, 'SIGKILL');
        } catch {
          // Gone already.
        }
      }
      activeCheckGroups.clear();
    });
  }
}

function runCheck(
  command: string,
  cwd: string,
  shell = plainShell(),
  extraEnv: NodeJS.ProcessEnv = {},
  limitMs?: number,
  wallLimitMs?: number,
): Promise<{ ok: boolean; code?: number; text: string; durationMs: number; checkGapSeconds: number; stopped?: boolean }> {
  const started = Date.now();
  // At background priority: a land's check is the full quick suite.
  const [bin, args] = inBackground(shell[0], [...shell.slice(1), command]);
  const keep = 256 * 1024;
  return new Promise((resolve) => {
    let text = '';
    const take = (b: Buffer) => {
      text += b.toString('utf8');
      if (text.length > keep * 2) text = text.slice(-keep);
    };
    // Never one left over from whatever started this tb: only a group sets it.
    const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
    if (!extraEnv.THREADBEAR_CHECK_PREFER) delete env.THREADBEAR_CHECK_PREFER;
    if (!extraEnv.THREADBEAR_CHECK_GROUP) delete env.THREADBEAR_CHECK_GROUP;
    if (!extraEnv.THREADBEAR_CHECK_ONLY) delete env.THREADBEAR_CHECK_ONLY;
    if (!extraEnv.THREADBEAR_CHECK_FRESH) delete env.THREADBEAR_CHECK_FRESH;
    if (!extraEnv.THREADBEAR_CHECK_HOST_ONLY) delete env.THREADBEAR_CHECK_HOST_ONLY;
    env.THREADBEAR_CHECK_BUSY_EXIT = extraEnv.THREADBEAR_CHECK_BUSY_EXIT ?? String(CHECK_HOSTS_UNAVAILABLE);
    env.THREADBEAR_CHECK_OFFLINE_EXIT = extraEnv.THREADBEAR_CHECK_OFFLINE_EXIT ?? String(CHECK_HOSTS_OFFLINE);
    // A landing's check: every landing waits while it does, so on a check
    // host it goes ahead of agents' builds and checks waiting there, and it
    // never stays in line on a busy host while another could take it
    // (scripts/host-turn.sh, check-remote.sh). 23 Nov: 2.6 hours of them.
    env.THREADBEAR_CHECK_FIRST = '1';
    if (!extraEnv.THREADBEAR_CHECK_MAX_SECS && extraEnv.THREADBEAR_CHECK_ONLY) delete env.THREADBEAR_CHECK_MAX_SECS;
    const bounded = limitMs !== undefined && limitMs > 0;
    const tickMs = bounded ? Math.min(SLEEP_TICK_MS, Math.max(50, Math.floor(limitMs / 4))) : SLEEP_TICK_MS;
    const clock = createActiveClock(started, tickMs);
    const unixGuarded = bounded && process.platform !== 'win32';
    const child = unixGuarded
      ? spawn('/bin/sh', ['-c', UNIX_CHECK_GUARD, 'tb-check-guard', bin, ...args], {
          cwd,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        })
      : spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], ...(bounded ? { detached: true } : {}) });
    const guardPipe = unixGuarded ? (child.stdio[3] as NodeJS.WritableStream | null) : null;
    const statusPipe = unixGuarded ? (child.stdio[4] as NodeJS.ReadableStream | null) : null;
    guardPipe?.on('error', () => {});
    statusPipe?.on('error', () => {});
    if (unixGuarded && child.pid) registerCheckGroup(child.pid);
    let stopped = false;
    let childExited = false;
    let groupKilled = false;
    let guardReleased = false;
    let stdoutEnded = !child.stdout;
    let stderrEnded = !child.stderr;
    let statusEnded = !statusPipe;
    let timers: NodeJS.Timeout[] = [];
    let poll: NodeJS.Timeout | undefined;
    let finished = false;
    const signalGroup = (s: NodeJS.Signals): void => {
      if (childExited || groupKilled || !child.pid) return;
      if (s === 'SIGKILL') {
        groupKilled = true;
        if (unixGuarded) activeCheckGroups.delete(child.pid);
      }
      try {
        if (process.platform === 'win32') {
          if (s === 'SIGKILL') {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
          }
          child.kill(s);
          return;
        }
        process.kill(-child.pid, s);
      } catch {
        // Gone already.
      }
    };
    const maybeReleaseGuard = (): void => {
      if (!unixGuarded || guardReleased || !stdoutEnded || !stderrEnded || !statusEnded) return;
      guardReleased = true;
      if (stopped) {
        signalGroup('SIGKILL');
        return;
      }
      if (poll) {
        clearInterval(poll);
        poll = undefined;
      }
      try {
        guardPipe?.end('OK\n');
      } catch {
        // Already closed.
      }
    };
    // `closed`: the run's own process has just ended and its pipes closed.
    // Past its limit, whatever is left of its process group goes at that moment
    // before timers are cleared (Codex's reviews), provided the guard is still
    // alive so PID/PGID cannot have been recycled.
    const done = (r: { ok: boolean; code?: number; text: string }, closed = false): void => {
      if (finished) return;
      finished = true;
      if (closed && stopped) signalGroup('SIGKILL');
      if (unixGuarded && child.pid) activeCheckGroups.delete(child.pid);
      try {
        if (stopped) (guardPipe as { destroy?: () => void } | null)?.destroy?.();
        else guardPipe?.end();
      } catch {
        // Already closed.
      }
      if (!closed) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        (statusPipe as { destroy?: () => void } | null)?.destroy?.();
      }
      if (poll) clearInterval(poll);
      poll = undefined;
      for (const t of timers) clearTimeout(t);
      timers = [];
      const { activeMs, wallMs } = clock.sample();
      const checkGapSeconds = bounded ? Math.round(Math.max(0, wallMs - activeMs) / 1000) : 0;
      resolve({ ...r, durationMs: wallMs, checkGapSeconds, ...(stopped ? { stopped: true } : {}) });
    };
    if (bounded) {
      const triggerStop = (): void => {
        if (stopped || guardReleased) return;
        stopped = true;
        if (poll) {
          clearInterval(poll);
          poll = undefined;
        }
        signalGroup('SIGTERM');
        timers.push(setTimeout(() => signalGroup('SIGKILL'), 5_000));
        // Something of it may have left the group and kept the pipes open:
        // the landing lock isn't held for that.
        timers.push(setTimeout(() => done({ ok: false, text: `${text}\nStopped: it had run for ${Math.round(limitMs / 1000)} s.` }), 15_000));
      };
      poll = setInterval(() => {
        const s = clock.sample();
        if (s.activeMs >= limitMs || (wallLimitMs !== undefined && wallLimitMs > 0 && s.wallMs >= wallLimitMs)) {
          triggerStop();
        }
      }, tickMs);
    }
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.stdout?.on('end', () => {
      stdoutEnded = true;
      maybeReleaseGuard();
    });
    child.stderr?.on('end', () => {
      stderrEnded = true;
      maybeReleaseGuard();
    });
    statusPipe?.on('data', () => {});
    statusPipe?.on('end', () => {
      statusEnded = true;
      maybeReleaseGuard();
    });
    child.on('exit', () => {
      childExited = true;
      if (unixGuarded && child.pid) activeCheckGroups.delete(child.pid);
    });
    child.on('error', (e) => done({ ok: false, text: `${text}\n${e.message}` }));
    child.on('close', (code) => done({ ok: code === 0 && !stopped, code: code ?? undefined, text }, true));
  });
}

// For `tb land` outside a thread (or in a thread without one of its own):
// the folder's checkout, if it's on a thread/ branch, and where main is.
// `threadId`, when tb runs in a thread: a branch made for another thread
// (thread/<its id8>) is refused, as that's another thread's work. On 8 Nov
// a borrowed worktree turned out to be shared with a thread brought back,
// and the borrower committed on that thread's branch without noticing.
// The top of the git checkout `cwd` is in, or undefined outside one.
export function checkoutTop(cwd: string): Promise<string | undefined> {
  return gitOut(cwd, ['rev-parse', '--show-toplevel']);
}

// A worktree Claude Code made for a sub-agent (Agent's worktree isolation,
// `claude --worktree`): `<repo>/.claude/worktrees/<name>` on
// `worktree-<name>`. The thread/ rule is there so a stray tb land doesn't
// put main, or a branch someone keeps by hand, onto main; these are made
// for one helper's work and thrown away, like a thread's own.
function isClaudeWorktree(top: string, branch: string): boolean {
  return branch === `worktree-${path.basename(top)}` && path.basename(path.dirname(top)) === 'worktrees' && path.basename(path.dirname(path.dirname(top))) === '.claude';
}

export async function landTargetFromGit(cwd: string, threadId?: string): Promise<{ target?: Omit<LandTarget, 'check'>; reason?: string }> {
  const top = await checkoutTop(cwd);
  if (!top) return { reason: `${cwd} isn't in a git checkout. Run tb land in a thread's worktree.` };
  let branch = await gitOut(top, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // Detached by a tb land killed during a group check: its marker names the
  // branch, and land() puts it back.
  if (branch === 'HEAD') {
    const gitDir = await gitOut(top, ['rev-parse', '--absolute-git-dir']);
    try {
      const m = gitDir ? JSON.parse(fs.readFileSync(detachedMarker(gitDir), 'utf8')) as { branch?: unknown } : undefined;
      if (typeof m?.branch === 'string' && m.branch.startsWith('thread/') &&
          (await git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${m.branch}`])).ok) branch = m.branch;
    } catch {
      // No marker: detached some other way.
    }
  }
  if (branch === 'HEAD') {
    // A worktree borrowed before borrow-worktree.sh made a branch, or one
    // detached by hand.
    return { reason: `${top} is detached, not on a thread/ branch. tb land runs in a thread's own worktree; to land from this one, git checkout -b thread/<name> in it first.` };
  }
  if (!branch?.startsWith('thread/') && !(branch && isClaudeWorktree(top, branch))) {
    return { reason: `${top} is on ${branch ?? 'no branch'}, not a thread/ branch. tb land runs in a thread's own worktree.` };
  }
  const owner = /^thread\/([0-9a-f]{8})$/.exec(branch)?.[1];
  if (threadId && owner && owner !== threadId.slice(0, 8)) {
    return {
      reason:
        `${top} is on ${branch}, thread ${owner}'s branch, not this thread's. Another thread is working in this folder, so don't commit or land here: ` +
        `move your own commits to a branch of your own (git branch <name> <commit>), put this one back as it was, and borrow a worktree of your own. ` +
        `To land ${branch} anyway, run THREADBEAR_THREAD_ID= tb land.`,
    };
  }
  const mainCheckout = await mainCheckoutOf(top);
  if (!mainCheckout) return { reason: `No checkout of this repo has ${MAIN} checked out, so there's nowhere to land.` };
  return { target: { path: top, branch, mainCheckout } };
}

// ------------------------------------------------------------- cleaning up

// `taken`: the folder is another checkout's now (another thread's worktree,
// a spare or a borrowed one), so it was left alone; only this thread's
// landed branch, if it was still there, went.
// `branchLeft`: the folder went but its branch couldn't be deleted. Still
// removed, as the folder can be made again for someone else (Codex, 8 Nov).
export type Cleanup = { removed: true; spare?: boolean; taken?: boolean; branchLeft?: string } | { removed: false; reason: string };

// Whether a worktree the record still has is gone: its branch has, and its
// folder either has too ('gone') or is another checkout's now ('taken', a
// reused slot). Reads only, for records that missed hearing it went.
export async function worktreeGone(w: WorktreeRecord): Promise<false | 'gone' | 'taken'> {
  const branch = await git(w.mainCheckout, ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`]);
  // 1 is "no such ref"; anything else (no repo there) proves nothing.
  if (branch.ok || branch.code !== 1) return false;
  if (!isDir(w.path)) return 'gone';
  const checkouts = await listCheckouts(w.mainCheckout);
  if (!checkouts) return false;
  const here = realpath(w.path);
  return checkouts.some((c) => realpath(c.path) === here && c.branch === w.branch) ? false : 'taken';
}

// Whether the folder at the worktree's path is itself the worktree git made
// there: a real folder, not a link (git's own list follows one, so a folder
// swapped for a link to the main checkout passed as the worktree, and its
// teardown ran in main: Codex's review, 9 Nov), whose own .git names the
// admin folder that names it back, of this repo (patch-trust.ts checks
// that the same way for trust).
function isWorktreeItself(w: WorktreeRecord): boolean {
  try {
    if (!tfs.lstatSync(w.path).isDirectory()) return false;
  } catch {
    return false;
  }
  const real = realpath(w.path);
  // No link in its last part, however the folders above it are reached.
  if (real !== path.join(realpath(path.dirname(w.path)), path.basename(w.path))) return false;
  const main = linkedMainCheckout(real);
  return main !== undefined && realpath(main) === realpath(w.mainCheckout);
}

// The start of a small file, without waiting: undefined when it isn't a
// plain file (opening a fifo would block the runner) or is over `max`.
export function readPlainFile(file: string, max = 1024 * 1024): string | undefined {
  let fd: number | undefined;
  try {
    fd = tfs.openSync(file, tfs.constants.O_RDONLY | tfs.constants.O_NONBLOCK);
    const st = tfs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    const n = st.size ? tfs.readSync(fd, buf, 0, st.size, 0) : 0;
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) tfs.closeSync(fd);
  }
}

// The worktree's folder, as a real path, if right now it's the worktree git
// made there (isWorktreeItself) and its own HEAD is `head`: the thread's
// branch, or the commit a cleanup detached it at. Never any HEAD at all: a
// switch to another branch while the cleanup's status ran, then removing it
// with --force, took edits made on that branch (Codex's third look, 9 Nov). Synchronous, so it can be the last
// thing before running something there or changing it, with nothing awaited
// between: checked before an await, a swap for a link to the main checkout
// while git answered passed, and the teardown ran in main (Codex's second
// look, 9 Nov). Run there by the path this returns.
export function worktreeFolderNow(w: WorktreeRecord, head = `ref: refs/heads/${w.branch}`): string | undefined {
  if (!isWorktreeItself(w)) return undefined;
  const real = realpath(w.path);
  const dotGit = readPlainFile(path.join(real, '.git'), 8192);
  const named = dotGit?.split('\n').find((l) => l.startsWith('gitdir:'))?.slice('gitdir:'.length).trim();
  if (!named) return undefined;
  const now = readPlainFile(path.join(path.resolve(real, named), 'HEAD'), 8192);
  return now?.trim() === head ? real : undefined;
}

// Whether the worktree's folder is still a checkout of its own branch, so
// what runs there (its teardown) runs in the thread's work, not in a reused
// slot that's another thread's now, nor anywhere a link leads. Checked again
// with worktreeFolderNow just before anything runs.
export async function stillCheckedOut(w: WorktreeRecord): Promise<boolean> {
  if (!isWorktreeItself(w)) return false;
  const checkouts = await listCheckouts(w.mainCheckout);
  const here = realpath(w.path);
  return Boolean(checkouts?.some((c) => realpath(c.path) === here && c.branch === w.branch));
}

// Everything on `branch` is on main: its tip is in main's history, every
// commit on it has an equal patch on main (with no merge commits in between,
// since git cherry skips merges), or merging it into main would change no
// file. The last two are for branches whose commits landed under other ids:
// tb land rebases and batches, and a thread can cherry-pick or squash
// another's commit. `merge-tree` alone misses a rebased branch once main
// later edits the same lines (28 Nov 2026: 7 of 12 stayed for that).
export async function landedOnMain(mainCheckout: string, branch: string): Promise<boolean> {
  if ((await git(mainCheckout, ['merge-base', '--is-ancestor', branch, MAIN])).ok) return true;
  const merges = await git(mainCheckout, ['rev-list', '--merges', '--count', `${MAIN}..${branch}`]);
  if (merges.ok && merges.stdout.trim() === '0') {
    const cherry = await git(mainCheckout, ['cherry', MAIN, branch]);
    const lines = cherry.ok ? cherry.stdout.split('\n').filter(Boolean) : [];
    if (lines.length > 0 && lines.every((l) => l.startsWith('- '))) return true;
  }
  const merged = await git(mainCheckout, ['merge-tree', '--write-tree', MAIN, branch]);
  if (!merged.ok) return false; // a conflict, or git couldn't tell
  const main = await gitOut(mainCheckout, ['rev-parse', `${MAIN}^{tree}`]);
  return Boolean(main) && merged.stdout.split('\n')[0].trim() === main;
}

// When its thread is archived or deleted: a worktree whose branch is all
// on main is removed with its branch (`--force` only for untracked
// files), or, with `keep` and room for another spare, set aside as one;
// otherwise both stay, and the reason says why.
export async function cleanUpWorktree(w: WorktreeRecord, stillOurs: () => boolean = () => true): Promise<Cleanup> {
  // Checked before each change: a runner handing the thread over stops
  // waiting for a slow git after a while, and from then the folder may be
  // the new runner's to use, so nothing more is changed here.
  const LET_GO: Cleanup = { removed: false, reason: 'the thread was handed to another runner' };
  // git's own 1 is "no such ref"; anything else (it timed out, no repo
  // there) says nothing, and reading it as gone would remove or pool a
  // checkout whose branch has work on it (Codex's third look, 9 Nov).
  const ref = await git(w.mainCheckout, ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`]);
  if (!ref.ok && ref.code !== 1) return { removed: false, reason: `git couldn't tell whether ${w.branch} is still there` };
  let branchThere = ref.ok;
  if (branchThere && !(await landedOnMain(w.mainCheckout, w.branch))) {
    return { removed: false, reason: `${w.branch} has commits that aren't on ${MAIN}` };
  }
  // The branch goes only as it is now, and only if that's all on main: a
  // commit made since the look above stays on it (Codex's review, 21 Nov:
  // -D after one look took a commit made meanwhile). Why not, or undefined.
  const dropBranch = async (): Promise<string | undefined> => {
    const at = await gitOut(w.mainCheckout, ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`]);
    if (!at) return `git couldn't read it`;
    if (!(await landedOnMain(w.mainCheckout, at))) return `it has commits that aren't on ${MAIN}`;
    // Not one some checkout is on (moved there with git worktree move, say):
    // update-ref, unlike branch -D, would delete it from under it.
    const using = await listCheckouts(w.mainCheckout);
    if (!using) return `git couldn't list the worktrees of ${w.mainCheckout}`;
    if (using.some((c) => c.branch === w.branch)) return 'a checkout is on it';
    const del = await git(w.mainCheckout, ['update-ref', '-d', `refs/heads/${w.branch}`, at]);
    return del.ok ? undefined : firstLine(del.stderr);
  };
  // A record can outlive its worktree without hearing (THREADBEAR-16: a
  // handover saved it while the cleanup ran), and slot folders are reused.
  // So the folder is only touched if it's still this branch's checkout:
  // otherwise it may be another thread's, and --force would take its work.
  let ours = false;
  if (fs.existsSync(w.path)) {
    const checkouts = await listCheckouts(w.mainCheckout);
    if (!checkouts) return { removed: false, reason: `git couldn't list the worktrees of ${w.mainCheckout}` };
    const here = realpath(w.path);
    // And the folder is that checkout itself, not a link to some other
    // (the main checkout, whose status and removal would be read as this).
    ours = checkouts.some((c) => realpath(c.path) === here && c.branch === w.branch) && isWorktreeItself(w);
    if (!ours) {
      if (branchThere) {
        if (!stillOurs()) return LET_GO;
        const left = await dropBranch();
        // The folder's someone else's either way, so it counts as removed.
        if (left) return { removed: true, taken: true, branchLeft: `deleting ${w.branch} failed: ${left}` };
      }
      return { removed: true, taken: true };
    }
  }
  if (ours) {
    // Each git that reads or changes the folder itself goes by the folder
    // checked just before it (worktreeFolderNow): a swap for a link to the
    // main checkout while an earlier git ran would otherwise have main's
    // status read as this one's and main's checkout detached.
    const CHANGED: Cleanup = { removed: false, reason: `its folder ${w.path} changed while it was being cleaned up, so it was left alone` };
    let head = `ref: refs/heads/${w.branch}`;
    let here = worktreeFolderNow(w, head);
    if (!here) return CHANGED;
    const status = await gitOut(here, ['status', '--porcelain', '--untracked-files=all']);
    if (status === undefined) return { removed: false, reason: `git couldn't read ${w.path}` };
    const lines = status ? status.split('\n') : [];
    const DIRTY: Cleanup = { removed: false, reason: `the worktree has uncommitted changes` };
    if (lines.some((l) => !l.startsWith('??'))) return DIRTY;
    // Read again just before the folder is pooled or removed: an edit made
    // since the look above would go into a spare, whose next taker's
    // `reset --hard` takes it, or be removed with the folder by --force
    // (21 Nov; borrows.ts does the same). If there is one, it goes back on
    // its branch, as it was, and stays: only while the folder is still
    // that checkout at that commit and the thread still this runner's, as
    // for every other change here (Codex's review, 21 Nov).
    const editedSince = async (where: string): Promise<Cleanup | undefined> => {
      const again = await gitOut(where, ['status', '--porcelain', '--untracked-files=all']);
      if (again !== undefined && !again.split('\n').some((l) => l && !l.startsWith('??'))) return undefined;
      if (head !== `ref: refs/heads/${w.branch}`) {
        if (!stillOurs()) return LET_GO;
        const back = worktreeFolderNow(w, head);
        if (!back) return CHANGED;
        await git(back, ['checkout', '-q', '-B', w.branch]);
      }
      return again === undefined ? { removed: false, reason: `git couldn't read ${w.path}` } : DIRTY;
    };
    if (w.keep && (await spares(w.mainCheckout, path.dirname(w.path))).length < MAX_SPARES) {
      // Detached where it is (no files change), so the branch can go; its
      // untracked files go when the next thread takes it.
      if (!stillOurs()) return LET_GO;
      here = worktreeFolderNow(w);
      if (!here) return CHANGED;
      const tip = await gitOut(here, ['rev-parse', 'HEAD']);
      if (!tip) return { removed: false, reason: `git couldn't read ${w.path}` };
      // What it's set aside at must be on main too: a commit made since the
      // branch was looked at would be left on no branch (Codex's review).
      if (!(await landedOnMain(w.mainCheckout, tip))) return { removed: false, reason: `${w.branch} has commits that aren't on ${MAIN}` };
      if (!stillOurs()) return LET_GO;
      if (!(here = worktreeFolderNow(w, head))) return CHANGED;
      if ((await git(here, ['checkout', '-q', '--detach'])).ok) {
        // From here it's on that commit, detached, not on the branch.
        head = tip;
        if (!stillOurs()) return LET_GO;
        if (branchThere && !(await dropBranch())) branchThere = false;
        if (!stillOurs()) return LET_GO;
        if (!branchThere) {
          if (!(here = worktreeFolderNow(w, head))) return CHANGED;
          const edited = await editedSince(here);
          if (edited) return edited;
          // Checked again after that status: a commit or a switch made while
          // it ran would otherwise go into the pool (Codex's review, 21 Nov).
          if (!stillOurs()) return LET_GO;
          if (!worktreeFolderNow(w, head)) return CHANGED;
          if ((await git(w.mainCheckout, ['worktree', 'lock', '--reason', SPARE, w.path])).ok) return { removed: true, spare: true };
        }
      }
      // Couldn't be set aside: removed instead, below.
    }
    if (!stillOurs()) return LET_GO;
    // On its branch still, or detached just above (a spare that couldn't be
    // locked), and nothing else.
    if (!(here = worktreeFolderNow(w, head))) return CHANGED;
    // What's checked out there is still all on main (a commit made since
    // the first look stays, with its folder). Before the last status, so
    // nothing slow comes between that and the removal.
    const at = await gitOut(here, ['rev-parse', 'HEAD']);
    if (!at || !(await landedOnMain(w.mainCheckout, at))) return { removed: false, reason: `${w.branch} has commits that aren't on ${MAIN}` };
    if (!stillOurs()) return LET_GO;
    if (!(here = worktreeFolderNow(w, head))) return CHANGED;
    const edited = await editedSince(here);
    if (edited) return edited;
    const refused = await worktreeRemovable(w.path, lines.length > 0);
    if (refused) return { removed: false, reason: `git worktree remove failed: ${refused}` };
    if (!stillOurs()) return LET_GO;
    if (!worktreeFolderNow(w, head)) return CHANGED;
    const rm = await git(w.mainCheckout, ['worktree', 'remove', '--force', w.path]);
    if (!rm.ok) return { removed: false, reason: `git worktree remove failed: ${firstLine(rm.stderr)}` };
  } else {
    if (!stillOurs()) return LET_GO;
    await git(w.mainCheckout, ['worktree', 'prune']);
  }
  if (branchThere) {
    if (!stillOurs()) return LET_GO;
    const left = await dropBranch();
    if (left) return { removed: true, branchLeft: `deleting ${w.branch} failed: ${left}` };
  }
  // The <repo>-threads folder, once it's empty.
  try {
    fs.rmdirSync(path.dirname(w.path));
  } catch {
    // Not empty, or gone.
  }
  return { removed: true };
}

// When a worktree has to stay after its thread is archived or deleted (work
// that isn't on main, uncommitted changes), its build caches (the patch's
// `keep`) go. Nothing else can use them: no other thread takes the folder
// until its branch is landed or dropped, and only a spare's caches are
// reused. On 13 Nov 2026 such slots held 39 GB of app builds on Mike's Mac,
// and he asked for them to go once no thread can use them. A thread brought
// back just builds again. Only while the folder is still this branch's own
// checkout, and only real folders inside it, never through a link to
// somewhere else. Each is renamed aside first, right after that check with
// nothing awaited between, then deleted: deleting a gigabyte or two takes a
// while, and the check can't hold for that long. Returns what went.
export async function clearBuildCaches(w: WorktreeRecord): Promise<string[]> {
  if (!w.keep?.length || !(await stillCheckedOut(w))) return [];
  const cleared: string[] = [];
  for (const k of w.keep) {
    const rel = k.replace(/^\/+|\/+$/g, '');
    if (!rel || rel.split('/').includes('..')) continue;
    const here = worktreeFolderNow(w);
    if (!here) break;
    const dir = path.join(here, rel);
    let aside: string;
    try {
      // A real folder, reached without a link anywhere in `rel`.
      if (!fs.lstatSync(dir).isDirectory() || realpath(dir) !== dir) continue;
      aside = path.join(here, `.threadbear-clearing-${rel.replace(/\//g, '-')}-${Date.now()}`);
      fs.renameSync(dir, aside);
    } catch {
      continue;
    }
    cleared.push(rel);
    await fs.promises.rm(aside, { recursive: true, force: true }).catch(() => undefined);
  }
  return cleared;
}
