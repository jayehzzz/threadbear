// The read side of `<home>/runner/landed-main.json` (main-vouch.ts says what
// it guards): which commits of a repo's main a landing, a fetch from GitHub
// or the owner vouched for. Builtins and platform.ts only, so
// main-installs.ts can ask from a checkout whose node_modules is stale.
import fs from 'node:fs';
import path from 'node:path';
import { realPathSync } from './platform.ts';

export const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type VouchEntry = { repo: string; commit: string; by: 'land' | 'owner'; at: string };
export type VouchFile = {
  version: 1;
  entries: VouchEntry[];
  // Persisted per-repo held unvouched commit so `git gc` or restarts (including
  // Windows) cannot clear a paused self-update without owner approval (#5/#7).
  held?: Record<string, string>;
  // Last timestamp a trusted/vouched main commit was observed per repo.
  lastTrustedAt?: Record<string, number>;
};

export function canonical(p: string): string {
  const abs = path.resolve(p);
  try {
    return realPathSync(abs);
  } catch {
    return abs;
  }
}

export function landedMainFile(home: string): string {
  return path.join(home, 'runner', 'landed-main.json');
}

// Resolves the git dir and common git dir for `checkout` (handles both a main
// checkout where `.git` is a directory and a linked worktree where `.git` is a
// file with a `commondir` pointer).
export function resolveCommonGitDir(checkout: string): string | undefined {
  const dotGit = path.join(checkout, '.git');
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) return canonical(dotGit);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return undefined;
      const gitDir = path.resolve(checkout, m[1].trim());
      const commonFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonFile)) {
        const rel = fs.readFileSync(commonFile, 'utf8').trim();
        if (rel) return canonical(path.resolve(gitDir, rel));
      }
      return canonical(gitDir);
    }
  } catch {
    // Missing or unreadable .git.
  }
  return undefined;
}

// Stable key for a repository across its main checkout and any linked worktree.
export function repoKeyFor(checkout: string): string {
  return resolveCommonGitDir(checkout) ?? canonical(checkout);
}

export function readState(home: string): VouchFile {
  try {
    const raw = JSON.parse(fs.readFileSync(landedMainFile(home), 'utf8')) as Partial<VouchFile>;
    const entries = Array.isArray(raw.entries)
      ? raw.entries.filter(
          (e): e is VouchEntry =>
            Boolean(e) &&
            typeof e.repo === 'string' &&
            typeof e.commit === 'string' &&
            COMMIT_RE.test(e.commit) &&
            (e.by === 'land' || e.by === 'owner') &&
            typeof e.at === 'string',
        )
      : [];
    const held: Record<string, string> = {};
    if (raw.held && typeof raw.held === 'object') {
      for (const [k, v] of Object.entries(raw.held)) {
        if (typeof v === 'string' && COMMIT_RE.test(v)) held[k] = v;
      }
    }
    const lastTrustedAt: Record<string, number> = {};
    if (raw.lastTrustedAt && typeof raw.lastTrustedAt === 'object') {
      for (const [k, v] of Object.entries(raw.lastTrustedAt)) {
        if (typeof v === 'number' && Number.isFinite(v)) lastTrustedAt[k] = v;
      }
    }
    return { version: 1, entries, held, lastTrustedAt };
  } catch {
    return { version: 1, entries: [], held: {}, lastTrustedAt: {} };
  }
}

// Whether a landing, a fetch or the owner vouched for `commit` on
// `mainCheckout`'s main.
export function isMainVouched(home: string, mainCheckout: string, commit: string): boolean {
  if (!home || !mainCheckout || !COMMIT_RE.test(commit)) return false;
  const repo = repoKeyFor(mainCheckout);
  return readState(home).entries.some((e) => e.repo === repo && e.commit === commit);
}
