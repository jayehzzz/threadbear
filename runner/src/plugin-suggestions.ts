// The plugins a repo suggests: `.threadbear/plugins.json` at the top of its
// main checkout, and your own: the same file in your home folder, where each
// says which project it's for (docs/protocol/plugins.md, "Requests"). Only
// ever read as data; looking at one loads its manifest and nothing more.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.ts';
import { realpath, repoTop } from './module-scan.ts';
import { worktreeOf } from './patch-trust.ts';
import { isInside } from './patches.ts';
import { isLocalPath } from './platform.ts';
import { mainProject } from './plugin-projects.ts';
import { shownLine } from './plugin-ui.ts';

const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 20;
const MAX_REPOS = 500;
const MAX_IN_ALL = 40;
const MAX_PROJECTS = 50;

/**
 * `repo` is where it's offered: the repo that suggests it, or for your `own`
 * the project it's for. Your own can be for several (`projects`, `repo` the
 * first of them) or for every one (`everywhere`, `repo` your home folder).
 */
export type Suggestion = { repo: string; repoName: string; path: string; dir: string; why?: string; own?: true; projects?: string[]; everywhere?: true };

/** Your own, then each one once for the repos the folders are in. A file that can't be used suggests nothing. */
export function readSuggestions(folders: string[], home: string = os.homedir()): Suggestion[] {
  const repos = new Set<string>();
  for (const f of new Set(folders)) {
    if (repos.size >= MAX_REPOS) break;
    const real = realpath(f);
    const top = worktreeOf(real)?.main ?? repoTop(real);
    if (fs.existsSync(path.join(top, '.git'))) repos.add(top);
  }
  const mine = trueName(home);
  const own = ownIn(mine);
  const suggested = [...repos].flatMap((repo) => {
    // `for` is only yours to say: in a repo it's a word this doesn't know.
    const entries = entriesIn(repo).filter((e) => (e.for === undefined || trueName(repo) !== mine) && !own.some((o) => o.dir === e.dir));
    return entries.map(({ for: _, ...e }) => ({ repo, repoName: path.basename(repo), ...e }));
  });
  return [...own, ...suggested].slice(0, MAX_IN_ALL);
}

function ownIn(home: string): Suggestion[] {
  const out: Suggestion[] = [];
  for (const { for: at, ...e } of entriesIn(home)) {
    if (out.some((o) => o.dir === e.dir)) continue;
    if (at === '*') {
      out.push({ repo: home, repoName: 'every project', ...e, own: true, everywhere: true });
      continue;
    }
    const named = (Array.isArray(at) ? (at as unknown[]).slice(0, MAX_PROJECTS) : [at]).flatMap((x) => {
      const repo = typeof x === 'string' ? projectAt(expandHome(x.trim(), home)) : undefined;
      // A folder your home folder is in has every project of yours in it, so it isn't one. Nor is a whole drive.
      return !repo || isInside(home, repo) || path.dirname(repo) === repo ? [] : [repo];
    });
    const projects = [...new Set(named)];
    const repo = projects[0];
    if (repo === undefined) continue;
    out.push({ repo, repoName: path.basename(repo), ...e, own: true, ...(projects.length > 1 ? { projects } : {}) });
  }
  return out;
}

// As it'll be when it's agreed to, or nothing: a folder in a worktree is its
// main checkout's, which might not have it, or have a link out in its place.
// Nothing too for one that isn't on this computer, as several can share the file.
function projectAt(folder: string): string | undefined {
  if (!path.isAbsolute(folder) || !isLocalPath(folder) || !isFolder(folder)) return undefined;
  const at = mainProject(trueName(folder));
  return isFolder(at) && trueName(at) === at && mainProject(at) === at ? at : undefined;
}

function isFolder(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// As the disk spells it: a Mac doesn't mind the case it's asked for in.
function trueName(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

type Entry = Pick<Suggestion, 'path' | 'dir' | 'why'> & { for?: unknown };

function entriesIn(top: string): Entry[] {
  const out: Entry[] = [];
  try {
    const file = path.join(top, '.threadbear', 'plugins.json');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    let text: string;
    try {
      if (!fs.fstatSync(fd).isFile()) return [];
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      const got = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (got > MAX_BYTES) return [];
      text = bytes.toString('utf8', 0, got);
    } finally {
      fs.closeSync(fd);
    }
    const raw = JSON.parse(text) as { suggests?: unknown };
    if (!Array.isArray(raw?.suggests)) return [];
    for (const s of raw.suggests.slice(0, MAX_ENTRIES) as unknown[]) {
      const at = (s as { path?: unknown })?.path;
      if (typeof at !== 'string' || !at || path.isAbsolute(at)) continue;
      if (at.includes('\0') || !fs.existsSync(path.join(top, at))) continue;
      const dir = realpath(path.join(top, at));
      const rel = path.relative(top, dir);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || !isFolder(dir)) continue;
      const project = (s as { for?: unknown }).for;
      if (out.some((o) => o.dir === dir && JSON.stringify(o.for) === JSON.stringify(project))) continue;
      const why = shownLine((s as { why?: unknown }).why, 200);
      out.push({ path: rel, dir, ...(why ? { why } : {}), ...(project === undefined ? {} : { for: project }) });
    }
  } catch {
    // no file, or not one that can be read
  }
  return out;
}
