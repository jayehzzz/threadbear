// Pure-git temp repo helpers for worktree, landing, format-replay and borrow
// tests that don't need a Runner harness or bin/tb (kept separate from
// worktrees-harness.ts so changes to runner.ts/cli.ts don't bust their cache).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isMadeTmp, tmpDir } from './tmp.ts';
import type { LandTarget } from '../../src/worktrees.ts';
import { PATIENCE_MS } from './patience.ts';
export { holdUntil } from './patience.ts';
import { SHELL } from './platform.ts';

// Commits need a name, and Alex's own git config (signing, hooks) mustn't
// reach the temp repos. Each test file runs in its own process.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
});

export function sh(cwd: string, cmd: string): string {
  return execFileSync(SHELL[0], [SHELL[1], cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function write(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}

export const PATCH = (w: string) => `export default { worktree: ${w} };\n`;

// A repo at <root>/proj on main, with a runner/ folder and the given patch.
export function makeRepo(patch = PATCH(`{ setup: "echo setting up in $PWD; touch .setup-ran" }`)): { root: string; main: string } {
  const root = fs.realpathSync(tmpDir('tb-wt-'));
  const main = path.join(root, 'proj');
  fs.mkdirSync(main);
  sh(main, 'git init -q -b main');
  write(main, {
    '.gitignore': 'node_modules\n.setup-ran\n.build\n',
    'README.md': 'one\ntwo\nthree\n',
    'runner/a.ts': 'export const a = 1;\n',
    ...(patch ? { '.threadbear/patches/checks.ts': patch } : {}),
  });
  sh(main, 'git add -A && git commit -qm init');
  return { root, main };
}

// A thread/ worktree of `main` by hand, for the landing tests.
export function makeBranch(main: string, id8 = 'abcd1234'): LandTarget {
  const wt = path.join(path.dirname(main), 'proj-threads', id8);
  // git directly, not through bash: an unquoted Windows path loses its backslashes there.
  execFileSync('git', ['worktree', 'add', '-q', '-b', `thread/${id8}`, wt, 'main'], { cwd: main, stdio: 'ignore' });
  return { path: wt, branch: `thread/${id8}`, mainCheckout: main };
}

// Only ever in a folder this test made: one that works out the folder wrongly
// (an empty path resolves to the process's own folder) would otherwise commit
// into the real checkout running the tests, as one did on a fork (14 Nov).
// Checked against tmpDir()'s own folders rather than the temp dir, which can
// hold a real checkout too.
export function commit(dir: string, files: Record<string, string>, message: string): void {
  if (!isMadeTmp(dir)) throw new Error(`commit() is for this test's temp repos only, not ${dir || '(empty path)'}`);
  write(dir, files);
  sh(dir, `git add -A && git commit -qm "${message}"`);
}

export function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, opts: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

// Three times the usual patience: these waits often span several whole
// landings, each with its rebase and check. One took 42 s on the M5 and 83 s
// on bruce (an 8 GB M1 mini) building a release, past a 60 s limit, which kept
// it off main (7 Dec). The wait still ends the moment it holds, and stays well
// inside the suite's 5-minute limit per test.
export const LANDING_PATIENCE_MS = 3 * PATIENCE_MS;

export async function until(check: () => boolean, what: string, ms = LANDING_PATIENCE_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// A copy of the repo's borrow-worktree.sh in `main`, with a setup that does
// nothing, and the runner file it asks which slots threads work in.
export function addBorrowScript(main: string): void {
  fs.copyFileSync(path.join(import.meta.dirname, '..', '..', '..', 'borrow-worktree.sh'), path.join(main, 'borrow-worktree.sh'));
  fs.mkdirSync(path.join(main, 'runner', 'src'), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, '..', '..', 'src', 'lived-in.ts'), path.join(main, 'runner', 'src', 'lived-in.ts'));
  for (const file of ['platform.ts', 'trusted-fs.ts', 'startup-env.ts']) fs.copyFileSync(path.join(import.meta.dirname, '..', '..', 'src', file), path.join(main, 'runner', 'src', file));
  write(main, { 'worktree-setup.sh': '#!/bin/sh\n' });
  sh(main, 'chmod +x borrow-worktree.sh worktree-setup.sh && git add -A && git commit -qm scripts');
}

export const isLocked = (main: string, wt: string) => sh(main, 'git worktree list --porcelain').split('\n\n').some((b) => b.includes(`worktree ${wt}\n`) && b.includes('locked threadbear spare'));
