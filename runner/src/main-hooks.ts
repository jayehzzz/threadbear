// After tb land moves main, the repo's shared git hooks follow it, so a
// landed change to a hook is in place at once rather than at the next
// thread's setup. The same rules as scripts/git-hooks/install.sh, which
// setup runs: main's committed copy of each hook, put in when its bytes
// differ, and only over a hook of ours.
//
// Nothing of the repo's is run. An approval-pinned landing runs as the
// runner, and a branch can carry any install.sh it likes, so running main's
// installer here would run whatever that landing brought in (Gemini's
// review, 21 Dec 2026). Each hook is read through its commit's hashes
// (verifiedGitBlob) and written by this file. Only in a repo whose main has
// Threadbear's installer (its second line is the marker below), so another
// repo's scripts/git-hooks are never touched, and only while main is still
// the commit read: a landing that moved it since puts in its own, and an
// older one mustn't put its hooks back over them (Codex's review).
//
// It only ever replaces a hook of ours that's already there, never adds
// one: putting hooks into a repo is setup's (worktree-setup.sh), where the
// repo's owner runs it. So a landing in some other repo that brings in a
// marked installer and hooks, approved on a card that may not show them,
// can't plant a hook git then runs for everyone (both reviews' second
// round, 21 Dec 2026). Here it does what the next setup would do from the
// new main anyway, only sooner.
//
// Never a reason to fail the landing: every failure is a line in its output.
// Someone else's hook, a core.hooksPath, or a hooks folder or hook that is a
// link is left alone without a word: setup says so, once.
import fs from 'node:fs';
import path from 'node:path';
import { untrustedGit, verifiedGitBlob } from './safe-git.ts';

const DIR = 'scripts/git-hooks';
const MARK = '# threadbear-git-hooks-install';
// The hooks install.sh puts in, and what each refuses, as it says it.
const HOOKS: [string, string][] = [
  ['pre-push', 'a hand push of main to origin'],
  ['reference-transaction', 'an agent moving main here by hand'],
  ['pre-rebase', 'an agent rebasing main itself'],
];

// The second line of a hook of ours: `# threadbear-<hook> <number>`.
function ours(name: string, text: string): boolean {
  return new RegExp(`^# threadbear-${name} [0-9]+$`).test(text.split('\n')[1] ?? '');
}

async function mainAt(checkout: string): Promise<string | undefined> {
  const at = await untrustedGit(checkout, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/main^{commit}']);
  const commit = at.ok ? at.stdout.trim() : '';
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ? commit : undefined;
}

export async function refreshMainHooks(mainCheckout: string, opts: { log: (line: string) => void }): Promise<void> {
  if (process.platform === 'win32') return;
  const commit = await mainAt(mainCheckout);
  if (!commit) return;
  const installer = await verifiedGitBlob(mainCheckout, `${commit}:${DIR}/install.sh`);
  if (!installer || installer.toString('utf8').split('\n')[1] !== MARK) return;
  // The owner's core.hooksPath, from any of their config files: not the
  // one untrustedGit sets on its own command line to run no hooks.
  const hooksPath = await untrustedGit(mainCheckout, ['config', '--show-origin', '--get-all', 'core.hooksPath']);
  // (Exit 1 is git config's "not set".)
  if (!hooksPath.ok && hooksPath.code !== 1) return;
  if (hooksPath.stdout.split('\n').some((l) => l.trim() && !l.startsWith('command line:'))) return;
  const common = await untrustedGit(mainCheckout, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok || !common.stdout.trim()) return;
  const hooks = path.join(common.stdout.trim(), 'hooks');
  try {
    if (!fs.lstatSync(hooks).isDirectory()) return;
  } catch {
    return;
  }

  const wanted: { name: string; does: string; bytes: Buffer }[] = [];
  for (const [name, does] of HOOKS) {
    const bytes = await verifiedGitBlob(mainCheckout, `${commit}:${DIR}/${name}`);
    if (bytes && ours(name, bytes.toString('utf8'))) wanted.push({ name, does, bytes });
  }
  for (const { name, does, bytes } of wanted) {
    const hook = path.join(hooks, name);
    const tmp = `${hook}.new.${process.pid}`;
    try {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(hook);
      } catch {
        continue; // none there: setup's to put in
      }
      if (st.isSymbolicLink() || !st.isFile() || !ours(name, fs.readFileSync(hook, 'utf8'))) continue;
      if (fs.readFileSync(hook).equals(bytes)) continue;
      // Read again just before each write: moved meanwhile, it's the later
      // landing's to put in, and this one's mustn't go back over it.
      if ((await mainAt(mainCheckout)) !== commit) return;
      // Whole or not at all: git meanwhile runs the old one or the new.
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, bytes, { mode: 0o755, flag: 'wx' });
      fs.renameSync(tmp, hook);
      opts.log(`${name}: ${does} is refused from here on (scripts/git-hooks/${name}); tb land is how main moves`);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      opts.log(`Landed, but the ${name} git hook couldn't be brought up to main's: ${(e as Error).message}`);
    }
  }
}
