// Guards Threadbear's automatic self-update (`update.ts`) against a thread
// below Full access moving `refs/heads/main` (or `refs/remotes/origin/main`)
// in `release.checkout` directly (e.g. `git update-ref refs/heads/main <evil>`).
//
// Two layers work together:
// 1. Edit tool refusals (`followCheckoutDenies`, `inProtectedFollowTarget`):
//    all of `release.checkout` for threads in other repos, and
//    `.git/refs/heads/main`, `packed-refs`, `refs/remotes/origin/main`,
//    `commondir`, `HEAD`, `config`, `hooks`, `refs/replace` and
//    `info/grafts` for threads working in a worktree (or subfolder) of it.
//    In Auto, Claude's classifier is told the same (auto-mode-rules.ts).
//    Nothing confines a restricted Claude shell (Mike, 17 Dec 2026), so a
//    shell below Full can move main itself: the same-user gap SECURITY.md
//    accepts.
// 2. Provenance gate (`recordLandedMain` / `isMainVouched` /
//    `mainRefChangedInWindow` / persisted `held` & `lastTrustedAt`):
//    `tb land` run by the runner (Full access, Land chip, approved
//    `threads.land`) and successful `followOrigin` fetches stamp
//    `<home>/runner/landed-main.json`. If `main` moves to an unstamped commit
//    while a thread below Full access was active, `RunnerUpdater` records
//    the held commit on disk and pauses before `syncClone`/`deployBackend`/
//    `deploy` until the owner approves it from a terminal (`tb updates
//    approve <commit>`). On a Mac and Linux "while active" goes by the ref's
//    ctime, so a move made later by a program such a thread left running
//    isn't noticed; the stamps are plain JSON a shell could rewrite. Both
//    are part of the accepted gap.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './fsutil.ts';
import { IS_WINDOWS } from './platform.ts';
import { mainCheckoutOf as linkedMainCheckout } from './patch-trust.ts';
import { windowsFileName } from './code-writes.ts';
import { COMMIT_RE, canonical, landedMainFile, readState, repoKeyFor, resolveCommonGitDir, type VouchFile } from './vouched-main.ts';

export { isMainVouched } from './vouched-main.ts';

const MAX_VOUCHED = 200;

export const FOLLOW_CHECKOUT_REFUSED =
  "Threadbear's self-updating main branch can only be changed on Full access (or via tb land approval): Ask and Auto threads cannot edit Threadbear's main checkout or main ref directly.";

function writeState(home: string, state: VouchFile): boolean {
  try {
    atomicWriteFileSync(landedMainFile(home), JSON.stringify(state, null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}

// Records that `commit` was legitimately landed, fetched from GitHub, or
// approved by the owner on `mainCheckout`. Returns true when persisted.
export function recordLandedMain(home: string, mainCheckout: string, commit: string, by: 'land' | 'owner' = 'land'): boolean {
  if (!home || !mainCheckout || !COMMIT_RE.test(commit)) return false;
  const repo = repoKeyFor(mainCheckout);
  const state = readState(home);
  const entries = state.entries.filter((e) => !(e.repo === repo && e.commit === commit));
  entries.push({ repo, commit, by, at: new Date().toISOString() });
  const held = { ...(state.held ?? {}) };
  if (held[repo] === commit) delete held[repo];
  return writeState(home, {
    version: 1,
    entries: entries.slice(-MAX_VOUCHED),
    held,
    lastTrustedAt: { ...(state.lastTrustedAt ?? {}), [repo]: Date.now() },
  });
}


export function isHeldUnvouched(home: string, checkout: string, commit: string): boolean {
  if (!home || !checkout || !COMMIT_RE.test(commit)) return false;
  const repo = repoKeyFor(checkout);
  return readState(home).held?.[repo] === commit;
}

export function markHeldUnvouched(home: string, checkout: string, commit: string): void {
  if (!home || !checkout || !COMMIT_RE.test(commit)) return;
  const repo = repoKeyFor(checkout);
  const state = readState(home);
  if (state.held?.[repo] === commit) return;
  writeState(home, { ...state, held: { ...(state.held ?? {}), [repo]: commit } });
}

export function clearHeldUnvouched(home: string, checkout: string): void {
  if (!home || !checkout) return;
  const repo = repoKeyFor(checkout);
  const state = readState(home);
  if (!state.held || !(repo in state.held)) return;
  const held = { ...state.held };
  delete held[repo];
  writeState(home, { ...state, held });
}

export function markTrustedMain(home: string, checkout: string, atMs: number): void {
  if (!home || !checkout) return;
  const repo = repoKeyFor(checkout);
  const state = readState(home);
  const held = { ...(state.held ?? {}) };
  delete held[repo];
  writeState(home, { ...state, held, lastTrustedAt: { ...(state.lastTrustedAt ?? {}), [repo]: atMs } });
}

export function lastTrustedMainAt(home: string, checkout: string): number | undefined {
  if (!home || !checkout) return undefined;
  const repo = repoKeyFor(checkout);
  return readState(home).lastTrustedAt?.[repo];
}

// Whether `ref` (`refs/heads/main` or `refs/remotes/origin/main`, or
// `packed-refs` when packed) in `checkout` was modified during a
// restricted-thread exposure window. Fail closed if git metadata cannot be
// stat'd while an exposure window is active.
export function mainRefChangedInWindow(
  checkout: string,
  exposed: (ctimeMs: number) => boolean,
  opts: { platform?: NodeJS.Platform; hasAnyWindow?: () => boolean; ref?: string } = {},
): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    // Windows lets userland modify timestamps; hold unvouched commits whenever
    // any restricted thread has run.
    return opts.hasAnyWindow ? opts.hasAnyWindow() : exposed(Date.now());
  }
  const commonDir = resolveCommonGitDir(checkout);
  if (!commonDir) return exposed(Date.now());
  const refPath = (opts.ref ?? 'refs/heads/main').replace(/^\/+/, '');
  const looseRef = path.join(commonDir, ...refPath.split('/'));
  try {
    const st = fs.lstatSync(looseRef);
    return exposed(st.ctimeMs);
  } catch {
    // Loose ref is packed (or missing): check packed-refs and its parent ref dir.
  }
  let sawAny = false;
  for (const p of [path.join(commonDir, 'packed-refs'), path.dirname(looseRef)]) {
    try {
      const st = fs.lstatSync(p);
      sawAny = true;
      if (exposed(st.ctimeMs)) return true;
    } catch {
      // Missing.
    }
  }
  return sawAny ? false : exposed(Date.now());
}

const PROTECTED_GIT_REL = [
  path.join('refs', 'heads', 'main'),
  path.join('refs', 'heads', 'main.lock'),
  path.join('refs', 'remotes', 'origin', 'main'),
  path.join('refs', 'remotes', 'origin', 'main.lock'),
  'packed-refs',
  'packed-refs.lock',
  'commondir',
  'commondir.lock',
  'HEAD',
  'config',
  'hooks',
  path.join('refs', 'replace'),
  path.join('info', 'grafts'),
] as const;

function isInsideDir(child: string, parent: string): boolean {
  const c = canonical(child);
  const p = canonical(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

// Walks upward from `cwd` to find the enclosing git checkout root (works for
// subfolders of linked worktrees like `slot-3/desktop`, #10).
function enclosingGitRoot(cwd: string): string | undefined {
  for (let d = canonical(cwd); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

// Paths a thread below Full access may not write, to protect Threadbear's
// self-updating checkout (`release.checkout`):
// - Threads outside `followCheckout` (and not in one of its worktrees) are
//   denied writing the entire `followCheckout` folder (and its common `.git`).
// - Threads working in `followCheckout` or a worktree/subfolder of it keep
//   `.git/objects` and `.git/worktrees/<slot>` writable for branch commits,
//   while `refs/heads/main`, `refs/remotes/origin/main`, `packed-refs`,
//   `commondir`, `HEAD`, `config`, `hooks`, `refs/replace` and `info/grafts`
//   in the common git dir are write-denied.
export function followCheckoutDenies(cwd: string, followCheckout: string | undefined): string[] {
  if (!followCheckout) return [];
  const abs = path.resolve(followCheckout);
  const real = canonical(followCheckout);
  const commonDir = resolveCommonGitDir(followCheckout);
  const commonRoots = commonDir ? [...new Set([commonDir, path.join(abs, '.git'), path.join(real, '.git')])] : [...new Set([path.join(abs, '.git'), path.join(real, '.git')])];

  const cwdReal = canonical(cwd);
  const cwdGitRoot = enclosingGitRoot(cwdReal);
  const cwdCommon = cwdGitRoot ? resolveCommonGitDir(cwdGitRoot) : undefined;
  const linked = cwdGitRoot ? linkedMainCheckout(cwdGitRoot) : undefined;
  const sameRepo =
    isInsideDir(cwdReal, real) ||
    (commonDir !== undefined && cwdCommon !== undefined && canonical(cwdCommon) === canonical(commonDir)) ||
    (linked !== undefined && canonical(linked) === real);

  if (!sameRepo) {
    return [...new Set([abs, real, ...(commonDir ? [commonDir] : [])])];
  }
  const out = new Set<string>();
  for (const g of commonRoots) {
    for (const rel of PROTECTED_GIT_REL) out.add(path.join(g, rel));
  }
  return [...out];
}

// Whether an Edit/Write tool call from a restricted thread targets a protected
// path in `followCheckout` (`onEditCall`).
export function inProtectedFollowTarget(file: string, cwd: string, followCheckout: string | undefined): boolean {
  if (!followCheckout) return false;
  const denies = followCheckoutDenies(cwd, followCheckout);
  if (!denies.length) return false;
  const forms = IS_WINDOWS ? [file, windowsFileName(file)] : [file];
  return forms.some((f) => {
    const target = canonical(f).toLowerCase();
    return denies.some((d) => {
      const root = canonical(d).toLowerCase();
      return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    });
  });
}
