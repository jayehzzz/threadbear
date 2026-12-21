// A throwaway copy of a folder as it stands, for another agent to build and
// test in without touching the folder itself (docs/council-plan.md, "The
// copies"). The copy is a clone with a git folder of its own, at
// <root>/<id>, with the runner's record of it beside it at <root>/<id>.json:
// not a worktree, so nothing that lists worktrees meets it and it takes no
// spare, and with no remote, so nothing in it can push or fetch into the
// folder it came from. It borrows the folder's objects (`--shared`), so it's
// for the length of one job, not for keeps.
//
// The folder's work in progress comes too: every file git doesn't ignore,
// tracked or not, changed or not, goes into one commit on top of HEAD, made
// the way a move's is (move-git.ts packGit) from a throwaway index. That
// commit's objects are written into the copy, not the folder's repo
// (GIT_OBJECT_DIRECTORY), so the folder, its index, its refs and its objects
// are left exactly as they were. `.gitignore`d files (node_modules, build
// output, .env) stay behind, and so does what's inside a submodule.
//
// Every git here is untrustedGit: the folder may have come from anywhere,
// and its own config must not get to run anything (safe-git.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFileSync } from './fsutil.ts';
import { untrustedGit, type UntrustedGitOptions } from './safe-git.ts';

export type FolderCopy = {
  id: string;
  // Whoever asked for it (a thread's id), so what a crash left can be told
  // from what's still wanted.
  owner: string;
  // The clone's top, and the folder inside it that stands for `source`
  // (the same, unless `source` was a folder inside its repo).
  dir: string;
  folder: string;
  source: string;
  // The repo's HEAD when the copy was made, and what the copy has checked
  // out: a commit on top of it holding the uncommitted and untracked work,
  // or `head` itself when there was none. `git diff <base>` in the copy,
  // with its untracked files, is what was changed there since.
  head: string;
  base: string;
  createdAt: number;
};

export type FolderCopyResult =
  | { kind: 'copy'; copy: FolderCopy }
  // No copy to work in: whoever asked reads the folder where it is, and is
  // told not to write there.
  | { kind: 'none'; reason: 'not-a-repo' | 'no-commits' | 'too-big'; detail: string };

export type FolderCopyOptions = {
  // The runner's folder for copies (folderCopiesRoot).
  root: string;
  source: string;
  owner: string;
  // The most untracked files may add up to before the folder counts as too
  // big to copy: a repo with no .gitignore for its installed packages or
  // its data would otherwise be hashed and written out whole, once a copy.
  maxUntrackedBytes?: number;
  now?: () => number;
};

const DEFAULT_MAX_UNTRACKED_BYTES = 1024 * 1024 * 1024;
const GIT_TIMEOUT_MS = 5 * 60_000;
const ID = /^[a-f0-9]{12}$/;
const RECORD = '.json';

// Compares files by their contents, whatever the repo's config says of stat
// data, as a move's snapshot does (move-git.ts FRESH_STAT).
const FRESH_STAT = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.checkStat', GIT_CONFIG_VALUE_0: 'default', GIT_CONFIG_KEY_1: 'core.trustctime', GIT_CONFIG_VALUE_1: 'true' };
const AUTHOR = {
  GIT_AUTHOR_NAME: 'Threadbear',
  GIT_AUTHOR_EMAIL: 'copy@threadbear.invalid',
  GIT_COMMITTER_NAME: 'Threadbear',
  GIT_COMMITTER_EMAIL: 'copy@threadbear.invalid',
};

export function folderCopiesRoot(dataDir: string): string {
  return path.join(dataDir, 'folder-copies');
}

type Run = { ok: boolean; stdout: string; stderr: string };

function run(cwd: string, args: string[], opts: UntrustedGitOptions = {}): Promise<Run> {
  return untrustedGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS, ...opts });
}

async function readGit(cwd: string, args: string[], env?: Record<string, string>): Promise<string | undefined> {
  const r = await run(cwd, args, env ? { env } : {});
  return r.ok ? r.stdout.trim() : undefined;
}

function why(r: Run): string {
  return (
    r.stderr
      .split('\n')
      .map((l) => l.replace(/^(fatal|error): /, '').trim())
      .find(Boolean) ?? 'git failed'
  );
}

async function mustGit(cwd: string, args: string[], what: string, opts: UntrustedGitOptions = {}): Promise<string> {
  const r = await run(cwd, args, opts);
  if (!r.ok) throw new Error(`Couldn't ${what}: ${why(r)}`);
  return r.stdout.trim();
}

// What the untracked files git doesn't ignore add up to, or undefined when
// git couldn't list them (too many names to read counts as that too).
async function sumUntrackedBytes(top: string): Promise<number | undefined> {
  const listed = await run(top, ['ls-files', '-z', '--others', '--exclude-standard'], { maxOutputBytes: 16 * 1024 * 1024 });
  if (!listed.ok) return undefined;
  let bytes = 0;
  for (const name of listed.stdout.split('\0')) {
    if (!name) continue;
    const st = await fsp.lstat(path.join(top, name)).catch(() => undefined);
    // An untracked folder with a git folder of its own is listed as one
    // name and goes in as a link to a commit, so it adds nothing.
    if (st?.isFile()) bytes += st.size;
  }
  return bytes;
}

/**
 * Copies the repo around `source` as it stands into a new folder under
 * `root`. Throws when git fails part way, with nothing left behind.
 */
export async function createFolderCopy(opts: FolderCopyOptions): Promise<FolderCopyResult> {
  const source = path.resolve(opts.source);
  const top = await readGit(source, ['rev-parse', '--show-toplevel']);
  if (!top) return { kind: 'none', reason: 'not-a-repo', detail: `${source} isn't in a git repository.` };
  const head = await readGit(top, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!head) return { kind: 'none', reason: 'no-commits', detail: `${top} has no commits yet.` };
  const max = opts.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  const untracked = await sumUntrackedBytes(top);
  if (untracked === undefined || untracked > max) {
    const size = untracked === undefined ? 'more untracked files than could be listed' : `${Math.round(untracked / 1024 / 1024)} MB of untracked files`;
    return { kind: 'none', reason: 'too-big', detail: `${top} has ${size}, over the ${Math.round(max / 1024 / 1024)} MB a copy takes.` };
  }

  fs.mkdirSync(opts.root, { recursive: true, mode: 0o700 });
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(opts.root, id);
  try {
    await mustGit(opts.root, ['clone', '-q', '--shared', '--no-checkout', '--', top, dir], 'copy the repository', { network: 'remote' });
    // No remote: nothing in the copy pushes to or fetches from the folder.
    await mustGit(dir, ['remote', 'remove', 'origin'], "remove the copy's remote");

    // Every file as it is now, in a tree of its own. The index is a
    // throwaway, so the folder's own staging is left alone, and the objects
    // go into the copy, which reads the folder's through its alternates.
    const gitDir = await mustGit(dir, ['rev-parse', '--absolute-git-dir'], "find the copy's git folder");
    const index = path.join(gitDir, 'threadbear-copy.index');
    const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(gitDir, 'objects'), ...FRESH_STAT };
    await mustGit(top, ['read-tree', 'HEAD'], `read ${top}`, { env });
    await mustGit(top, ['add', '-A', '.'], `read the uncommitted changes in ${top}`, { env });
    const tree = await mustGit(top, ['write-tree'], `read the uncommitted changes in ${top}`, { env });
    fs.rmSync(index, { force: true });
    const headTree = await mustGit(dir, ['rev-parse', `${head}^{tree}`], `read ${top}`);
    const base = tree === headTree ? head : await mustGit(dir, ['commit-tree', tree, '-p', head, '-m', 'Uncommitted work when this copy was made'], 'save the uncommitted changes', { env: AUTHOR });
    await mustGit(dir, ['checkout', '-q', '--detach', base], 'check the copy out');

    const subdir = path.relative(top, fs.realpathSync(source));
    const inside = subdir && !subdir.startsWith('..') && !path.isAbsolute(subdir) ? subdir : '';
    const copy: FolderCopy = { id, owner: opts.owner, dir, folder: path.join(dir, inside), source, head, base, createdAt: (opts.now ?? Date.now)() };
    // Written last: a folder with no record is one that was never finished.
    atomicWriteFileSync(path.join(opts.root, id + RECORD), JSON.stringify(copy, null, 2), 0o600);
    return { kind: 'copy', copy };
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

function readRecord(root: string, id: string): FolderCopy | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, id + RECORD), 'utf8')) as Partial<FolderCopy>;
    if (typeof v.owner !== 'string' || typeof v.source !== 'string' || typeof v.head !== 'string' || typeof v.base !== 'string' || typeof v.createdAt !== 'number') return undefined;
    // Where it is comes from its name, never from what the file says: an
    // agent with Full access works right beside its record.
    const dir = path.join(root, id);
    const inside = typeof v.folder === 'string' && typeof v.dir === 'string' ? path.relative(v.dir, v.folder) : '';
    return { id, owner: v.owner, dir, folder: path.join(dir, inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? inside : ''), source: v.source, head: v.head, base: v.base, createdAt: v.createdAt };
  } catch {
    return undefined;
  }
}

/** The finished copies under `root`, oldest first. */
export function listFolderCopies(root: string): FolderCopy[] {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(RECORD) && ID.test(n.slice(0, -RECORD.length)))
    .flatMap((n) => readRecord(root, n.slice(0, -RECORD.length)) ?? [])
    .filter((c) => fs.lstatSync(c.dir, { throwIfNoEntry: false })?.isDirectory())
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Deletes a copy and its record, whatever is in it: no check for edits, as
 * a thread's worktree gets. Throws when the folder couldn't be removed.
 */
export async function deleteFolderCopy(root: string, id: string): Promise<void> {
  if (!ID.test(id)) throw new Error(`${id} isn't a folder copy's id.`);
  // The record first, so a half-removed folder is swept up as unfinished.
  fs.rmSync(path.join(root, id + RECORD), { force: true });
  // A link put where the folder was is removed, not followed.
  await fsp.rm(path.join(root, id), { recursive: true, force: true, maxRetries: 2 });
}

/**
 * Deletes every copy under `root` that `isWanted` doesn't keep, and what a
 * crash left: a folder with no record (once it's older than
 * `unfinishedAfterMs`, so one being made right now is left) and a record
 * with no folder. For when a runner starts, and when an owner is archived.
 */
export async function deleteUnwantedFolderCopies(root: string, isWanted: (copy: FolderCopy) => boolean, opts: { unfinishedAfterMs?: number; now?: () => number } = {}): Promise<{ deleted: string[]; failed: { id: string; reason: string }[] }> {
  const deleted: string[] = [];
  const failed: { id: string; reason: string }[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return { deleted, failed };
  }
  const now = (opts.now ?? Date.now)();
  const ids = new Set(names.map((n) => (n.endsWith(RECORD) ? n.slice(0, -RECORD.length) : n)).filter((n) => ID.test(n)));
  for (const id of ids) {
    const dir = fs.lstatSync(path.join(root, id), { throwIfNoEntry: false });
    const copy = dir?.isDirectory() ? readRecord(root, id) : undefined;
    if (copy && isWanted(copy)) continue;
    if (!copy && dir && now - dir.mtimeMs < (opts.unfinishedAfterMs ?? 10 * 60_000)) continue;
    try {
      await deleteFolderCopy(root, id);
      deleted.push(id);
    } catch (e) {
      failed.push({ id, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { deleted, failed };
}
