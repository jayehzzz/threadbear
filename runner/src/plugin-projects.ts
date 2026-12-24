// Which project a folder is in, for the ones a plugin is on for
// (docs/protocol/plugins.md): a repo's main checkout, with its worktrees
// counting as it, or a folder inside either, or a folder in no repo.
import fs from 'node:fs';
import path from 'node:path';
import { realpath, repoTop } from './module-scan.ts';
import { worktreeOf } from './patch-trust.ts';
import { isLocalPath } from './platform.ts';
import { parseCheckouts, type Checkout } from './worktrees.ts';

// Where `folder` is as if it were in the main checkout. A worktree counts only
// if the main checkout's own git names it back (patch-trust.ts mainCheckoutOf):
// a folder from a stranger can claim to be a worktree of anything.
function inMain(folder: string): { top: string; at: string } {
  const real = realpath(path.resolve(folder));
  const top = repoTop(real);
  const tree = worktreeOf(real);
  if (!tree) return { top, at: real };
  return { top: tree.main, at: path.join(tree.main, path.relative(tree.top, real)) };
}

/**
 * The checkouts of the repo `cwd` is in, from what `git worktree list
 * --porcelain` said there: its main one, and the worktrees that name it back.
 * The list is the repo's own say, and could name any folder there is.
 */
export function repoCheckouts(cwd: string, listed: string): Checkout[] {
  const main = inMain(cwd).top;
  // On Windows only looking at a network path sends that computer your login.
  return parseCheckouts(listed).filter((c) => isLocalPath(c.path) && fs.existsSync(c.path) && (realpath(c.path) === main || worktreeOf(c.path)?.main === main));
}

/** `folder` as it's kept: its real path, in the main checkout if it's in a worktree. */
export function mainProject(folder: string): string {
  return inMain(folder).at;
}

/**
 * Whether a thread in `cwd` is in one of `projects`. In the same repo as it
 * too, so a stranger's repo cloned inside a project isn't that project, nor
 * is every repo under a folder of repos.
 */
export function projectHas(projects: string[], cwd: string): boolean {
  if (!projects.length) return false;
  const here = inMain(cwd);
  const isRepo = (top: string) => fs.existsSync(path.join(top, '.git'));
  return projects.some((p) => {
    const rel = path.relative(p, here.at);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
    const its = repoTop(p);
    // Outside a repo repoTop gives the folder itself back, so no top to compare.
    return isRepo(its) || isRepo(here.top) ? its === here.top : true;
  });
}
