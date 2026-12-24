// The repos whose patches you trust (docs/protocol/trust.md, "Trusting a
// repo's patches"), kept per runner in patch-trust-repos.json beside the
// trust file.
//
// A repo is the folder holding `.threadbear/`, a git worktree counting as
// its main checkout (patch-trust.ts, folderKey), so every worktree of a
// trusted repo shares it. Trusting it is like installing an extension:
// its patches load as they are, and the versions an edit or a pull brings
// load too. What's kept for each:
//
// - `scripts`: what you approved of the files outside `.threadbear/` that
//   its patches run by themselves (a hook's `./scripts/check.sh`, what a
//   live `sh` command reaches), by their path from the repo's folder
//   (absolute outside it) and the SHA-256 of each version approved. Those
//   files are anyone's to edit, an agent's that asks first included, so a
//   changed one waits for you before it runs by itself.
// - `dirs`: each actual `.threadbear` folder seen (the main checkout's, a
//   worktree's), by real path: `at`, when you last trusted it (where the
//   check for writes it didn't make starts, patch-trust.ts), `fp` and
//   `seen`, what it held when last looked at and when (Windows), `held`,
//   why it waits for you now, and `pinned`, what you trusted of a worktree
//   moved in from another Mac.
//
// In a file of its own, as an older runner still finishing turns after a
// handover rewrites patch-trust.json with only what it knows.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './fsutil.ts';
import { digestOf } from './trusted-fs.ts';

export type DirRecord = { at: number; fp?: string; seen?: number; held?: string; heldAt?: number; heldFp?: string; pinned?: string };
// `worktreeJson`: its worktree.json has had a yes too, which the repo's patches
// don't give it.
export type RepoRecord = { at: number; scripts: Record<string, string[]>; dirs: Record<string, DirRecord>; patchHashes?: Record<string, string>; vouchedFps?: string[]; migrated?: true; worktreeJson?: true };

const VERSION = 1;
// Versions kept per script: enough for a few branches.
const SCRIPT_SHAS_KEPT = 20;
const VOUCHED_FPS_KEPT = 20;
const DIRS_KEPT = 200;

export class RepoStore {
  private repos = new Map<string, RepoRecord>();
  private mtime?: number | null;
  private state: 'missing' | 'read' | 'broken' = 'missing';
  readonly file: string | undefined;

  constructor(file?: string) {
    this.file = file;
    this.load();
  }

  // 'missing': no file yet (a first start, or a runner from before repo
  // trust, which migrate() fills from the old per-version list).
  get status(): 'missing' | 'read' | 'broken' {
    this.load();
    return this.state;
  }

  load(): void {
    if (!this.file) return;
    let mtime: number | null;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      mtime = null;
    }
    if (mtime === this.mtime) return;
    this.mtime = mtime;
    if (mtime === null) {
      // Gone: what was known stays (another process deleting it doesn't
      // forget a revoke), and it's written again on the next change.
      if (this.state !== 'read') this.state = 'missing';
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { repos?: Record<string, unknown> };
      if (!raw || typeof raw !== 'object' || !raw.repos || typeof raw.repos !== 'object') throw new Error('no repos');
      this.repos.clear();
      for (const [key, v] of Object.entries(raw.repos)) {
        const r = readRecord(v);
        if (r) this.repos.set(key, r);
      }
      this.state = 'read';
    } catch {
      // Unreadable: nothing is trusted from it, and it isn't written over
      // until something is trusted again.
      this.repos.clear();
      this.state = 'broken';
    }
  }

  get(key: string): RepoRecord | undefined {
    this.load();
    return this.repos.get(key);
  }

  keys(): string[] {
    this.load();
    return [...this.repos.keys()];
  }

  // The repo's record, made if it's new.
  ensure(key: string, at = Date.now()): RepoRecord {
    this.load();
    let r = this.repos.get(key);
    if (!r) {
      // No prototype: a script named `__proto__` or `constructor` is a key.
      r = { at, scripts: Object.create(null) as Record<string, string[]>, dirs: Object.create(null) as Record<string, DirRecord> };
      this.repos.set(key, r);
    }
    return r;
  }

  remove(key: string): boolean {
    this.load();
    return this.repos.delete(key);
  }

  approveScript(r: RepoRecord, name: string, sha: string): boolean {
    const list = (r.scripts[name] ?? []).filter((s) => s !== sha);
    const had = list.length !== (r.scripts[name] ?? []).length;
    list.push(sha);
    r.scripts[name] = list.slice(-SCRIPT_SHAS_KEPT);
    return !had;
  }

  vouchFp(r: RepoRecord, fp: string): boolean {
    const prev = r.vouchedFps ?? [];
    const list = prev.filter((s) => s !== fp);
    const had = list.length !== prev.length;
    list.push(fp);
    r.vouchedFps = list.slice(-VOUCHED_FPS_KEPT);
    return !had;
  }

  setDir(r: RepoRecord, dir: string, rec: DirRecord): void {
    delete r.dirs[dir];
    r.dirs[dir] = rec;
    // The oldest go past the limit, but never a held one: a new worktree's
    // record (patch-trust.ts madeFresh) mustn't end another folder's hold.
    const names = Object.keys(r.dirs);
    let over = names.length - DIRS_KEPT;
    for (const old of names) {
      if (over <= 0) return;
      if (old === dir || r.dirs[old]?.held) continue;
      delete r.dirs[old];
      over--;
    }
  }

  save(): void {
    if (!this.file) return;
    atomicWriteFileSync(this.file, JSON.stringify({ version: VERSION, repos: Object.fromEntries(this.repos) }, null, 1) + '\n', 0o600);
    this.state = 'read';
    try {
      this.mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      this.mtime = undefined;
    }
  }
}

function readRecord(v: unknown): RepoRecord | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== 'number') return undefined;
  const scripts: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  if (o.scripts && typeof o.scripts === 'object') {
    for (const [k, list] of Object.entries(o.scripts as Record<string, unknown>)) {
      if (Array.isArray(list)) scripts[k] = list.filter((s): s is string => typeof s === 'string');
    }
  }
  const dirs: Record<string, DirRecord> = Object.create(null) as Record<string, DirRecord>;
  if (o.dirs && typeof o.dirs === 'object') {
    for (const [k, d] of Object.entries(o.dirs as Record<string, unknown>)) {
      if (!d || typeof d !== 'object' || typeof (d as DirRecord).at !== 'number') continue;
      const { at, fp, seen, held, heldAt, heldFp, pinned } = d as DirRecord;
      dirs[k] = {
        at,
        ...(typeof fp === 'string' ? { fp } : {}),
        ...(typeof seen === 'number' ? { seen } : {}),
        ...(typeof held === 'string' ? { held } : {}),
        ...(typeof heldAt === 'number' ? { heldAt } : {}),
        ...(typeof heldFp === 'string' ? { heldFp } : {}),
        ...(typeof pinned === 'string' ? { pinned } : {}),
      };
    }
  }
  const patchHashes: Record<string, string> = Object.create(null) as Record<string, string>;
  if (o.patchHashes && typeof o.patchHashes === 'object') {
    for (const [file, hash] of Object.entries(o.patchHashes)) {
      if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) patchHashes[file] = hash;
    }
  }
  const vouchedFps = Array.isArray(o.vouchedFps) ? o.vouchedFps.filter((s): s is string => typeof s === 'string').slice(-VOUCHED_FPS_KEPT) : undefined;
  return {
    at: o.at,
    scripts,
    dirs,
    ...(Object.keys(patchHashes).length ? { patchHashes } : {}),
    ...(vouchedFps?.length ? { vouchedFps } : {}),
    ...(o.migrated === true ? { migrated: true as const } : {}),
    ...(o.worktreeJson === true ? { worktreeJson: true as const } : {}),
  };
}

// Each entry of a `.threadbear` folder (the folder itself too), by real
// path, without following links inside it: at most MAX_ENTRIES of them,
// `more` when there were more, or a folder in it couldn't be read (so not
// everything was seen).
export const MAX_ENTRIES = 2000;
export type FolderEntry = { path: string; rel: string; st: fs.Stats };
export function folderEntries(dir: string): { entries: FolderEntry[]; more: boolean } {
  const entries: FolderEntry[] = [];
  let more = false;
  const walk = (d: string, rel: string) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(d);
    } catch {
      return;
    }
    if (entries.length >= MAX_ENTRIES) {
      more = true;
      return;
    }
    entries.push({ path: d, rel, st });
    if (!st.isDirectory()) return;
    let names: string[];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      more = true;
      return;
    }
    for (const n of names) walk(path.join(d, n), rel ? `${rel}/${n}` : n);
  };
  walk(dir, '');
  return { entries, more };
}

// What a `.threadbear` folder holds, as one hash: each entry's path, kind,
// and for a file its bytes' hash, read afresh every time (on Windows a
// program can put a file's times back, so nothing is cached by them).
// `complete` is false when it couldn't all be read (too many entries, a
// folder it can't list, a file too big or unreadable): then the hash can't
// show every change, and the caller fails closed.
const FP_FILE_BYTES = 32 * 1024 * 1024;
const FP_TOTAL_BYTES = 128 * 1024 * 1024;
export function folderScan(dir: string): { fp: string; complete: boolean; more: boolean; digests: Record<string, string> } {
  const { entries, more } = folderEntries(dir);
  const parts: unknown[] = [];
  const digests: Record<string, string> = Object.create(null) as Record<string, string>;
  let complete = !more;
  let total = 0;
  for (const e of entries) {
    const kind = e.st.isDirectory() ? 'd' : e.st.isSymbolicLink() ? 'l' : e.st.isFile() ? 'f' : 'o';
    if (kind === 'l') {
      let to = '';
      try {
        to = fs.readlinkSync(e.path);
      } catch {
        complete = false;
      }
      parts.push([e.rel, kind, to]);
    } else if (kind === 'f') {
      total += e.st.size;
      if (e.st.size > FP_FILE_BYTES || total > FP_TOTAL_BYTES) {
        complete = false;
        parts.push([e.rel, kind, e.st.size, e.st.mtimeMs, e.st.ino]);
        continue;
      }
      let sha = 'unreadable';
      try {
        sha = digestOf('sha256', fs.readFileSync(e.path));
        digests[e.path] = sha;
      } catch {
        complete = false;
      }
      parts.push([e.rel, kind, sha]);
    } else parts.push([e.rel, kind]);
  }
  if (more) parts.push(['more']);
  return { fp: digestOf('sha256', JSON.stringify(parts)), complete, more, digests };
}

export function folderFp(dir: string): string {
  return folderScan(dir).fp;
}

// Same canonical fingerprint as `folderScan`, computed directly from already-read
// verified file SHA-256s and directory relative paths (no second disk read,
// closing the A->B->A scan/verify race in `worktrees.ts` `asGitFrom`).
export function fingerprintFromFiles(fileShas: ReadonlyMap<string, string>, dirs: ReadonlySet<string>): string {
  const children = new Map<string, { name: string; rel: string; kind: 'd' | 'f' }[]>();
  const add = (parent: string, item: { name: string; rel: string; kind: 'd' | 'f' }) => {
    let list = children.get(parent);
    if (!list) {
      list = [];
      children.set(parent, list);
    }
    list.push(item);
  };
  const seenDirs = new Set<string>(['']);
  const ensureDir = (rel: string) => {
    if (!rel || seenDirs.has(rel)) return;
    const slash = rel.lastIndexOf('/');
    const parent = slash < 0 ? '' : rel.slice(0, slash);
    const name = slash < 0 ? rel : rel.slice(slash + 1);
    ensureDir(parent);
    seenDirs.add(rel);
    add(parent, { name, rel, kind: 'd' });
  };
  for (const d of dirs) ensureDir(d);
  for (const rel of fileShas.keys()) {
    const slash = rel.lastIndexOf('/');
    const parent = slash < 0 ? '' : rel.slice(0, slash);
    const name = slash < 0 ? rel : rel.slice(slash + 1);
    ensureDir(parent);
    add(parent, { name, rel, kind: 'f' });
  }
  const parts: unknown[] = [];
  const walk = (rel: string) => {
    parts.push([rel, 'd']);
    const list = children.get(rel);
    if (!list) return;
    // Match `fs.readdirSync(d).sort()` UTF-16 code-unit order.
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of list) {
      if (item.kind === 'd') walk(item.rel);
      else parts.push([item.rel, 'f', fileShas.get(item.rel)!]);
    }
  };
  walk('');
  return digestOf('sha256', JSON.stringify(parts));
}
