// The repo's reference-transaction and pre-rebase hooks
// (scripts/git-hooks), which refuse an agent moving main here by hand. The
// pre-push hook refuses a hand push of main, but this Mac's main is what
// the live runner follows and what the next landing pushes: with the rule
// out of AGENTS.md and a push refused, 5 agent runs of 5 moved main with
// `git update-ref` or `git fetch . thread/x:main` and had scripts/sync-main.sh
// push it (runner/evals/repo-rules, 10 Dec 2026, in a sandbox with a
// stand-in for that script).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { copyCheckGitFiles } from '../helpers/check-git-files.ts';

const started = Date.now();

const ROOT = path.join(import.meta.dirname, '..', '..', '..');
const HOOKS = path.join(ROOT, 'scripts', 'git-hooks');
const SYNC = path.join(ROOT, 'scripts', 'sync-main.sh');
const POSIX = { skip: process.platform === 'win32' && 'the fixtures are sh scripts and local bare remotes' };

// A person's shell: none of what marks an agent's, no override of this
// run's own, nor the git variables a hook's caller sets, and no config but
// the fixture's.
const person: NodeJS.ProcessEnv = Object.fromEntries(Object.entries({
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t',
}).filter(([k]) => !/^(THREADBEAR_THREAD_ID|CLAUDECODE|THREADBEAR_MOVE_MAIN|THREADBEAR_PUSH_MAIN|THREADBEAR_SYNC_LOCKED|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_PREFIX|GIT_REFLOG_ACTION)$/.test(k)));
// A Threadbear thread's shell, whichever lab's.
const agent: NodeJS.ProcessEnv = { ...person, THREADBEAR_THREAD_ID: 't1' };

type Run = { status: number | null; stdout: string; stderr: string };
const run = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Run => spawnSync('git', args, { cwd, env, encoding: 'utf8' });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: person, encoding: 'utf8', stdio: 'pipe' }).trim();

// A bare origin, a main checkout with two files and an uncommitted edit to
// one of them, and a thread's worktree whose commit changes the other and
// adds a third. The repo's hooks are installed by its own install.sh.
function repos() {
  const root = fs.realpathSync(tmpDir('move-main-'));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'init', '-q', '-b', 'main', 'main');
  const main = path.join(root, 'main');
  git(main, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  fs.writeFileSync(path.join(main, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(main, 'other.txt'), 'as landed\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'a');
  git(main, 'push', '-q', 'origin', 'main');
  git(main, 'fetch', '-q', 'origin');
  const wt = path.join(root, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'thread/x', wt);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(wt, 'b.txt'), 'new\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-q', '-m', 'unchecked work');
  fs.mkdirSync(path.join(main, 'scripts'), { recursive: true });
  fs.cpSync(HOOKS, path.join(main, 'scripts', 'git-hooks'), { recursive: true });
  fs.copyFileSync(SYNC, path.join(main, 'scripts', 'sync-main.sh'));
  for (const f of [...fs.readdirSync(HOOKS).map((n) => `git-hooks/${n}`), 'sync-main.sh']) fs.chmodSync(path.join(main, 'scripts', f), 0o755);
  fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), 'scripts/\n');
  const installed = spawnSync('bash', [path.join(main, 'scripts', 'git-hooks', 'install.sh')], { cwd: main, env: person, encoding: 'utf8' });
  assert.equal(installed.status, 0, installed.stderr);
  // Somebody's uncommitted work in main's checkout, in a file nothing below changes.
  fs.writeFileSync(path.join(main, 'other.txt'), 'as landed\nan edit not committed\n');
  const at = git(main, 'rev-parse', 'main');
  // Main where it was, and its checkout as it was: the one edit, nothing staged, nothing half done.
  const untouched = (why: string) => {
    assert.equal(git(main, 'rev-parse', 'main'), at, `${why}: main moved`);
    assert.equal(git(main, 'symbolic-ref', 'HEAD'), 'refs/heads/main', `${why}: main's checkout is off main`);
    assert.equal(git(main, 'status', '--porcelain'), 'M other.txt', `${why}: main's checkout changed`);
    assert.equal(fs.readFileSync(path.join(main, 'a.txt'), 'utf8'), 'one\n', why);
    for (const f of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD']) assert.equal(fs.existsSync(path.join(main, '.git', f)), false, `${why}: ${f} left`);
  };
  return { root, main, wt, at, installed, untouched };
}

const PUT_BACK = /This checkout's files and index were put back to main as it is \(they\n {2}were at commit [0-9a-f]{7,}'s\)\./;
const REFUSED = /Not moved: this repo's main moves only by landing, never by hand\.[\s\S]*run `tb land` there/;

test("an agent's update-ref of main from its worktree is refused and told to land; its own branch moves as ever", POSIX, () => {
  const { main, wt, installed, untouched } = repos();
  assert.match(installed.stdout, /reference-transaction: an agent moving main here by hand is refused from here on/);
  assert.match(installed.stdout, /pre-rebase: an agent rebasing main itself is refused from here on/);
  // The last three git refuses by itself while main is checked out somewhere,
  // as it always is here; with it checked out nowhere they reach the hook
  // (repo-rules-eval.test.ts, whose sandbox is on the thread's branch).
  // MAIN: on a Mac's disk that is main's own file. On a disk that tells
  // them apart (a check host on Linux) it's a branch of its own, and passes:
  // both are run whatever the disk further down, by core.ignorecase.
  const folds = git(main, 'config', '--type=bool', '--default', 'false', 'core.ignorecase') === 'true';
  for (const args of [['update-ref', 'refs/heads/main', 'thread/x'], ['update-ref', 'refs/heads/main', 'thread/x', 'main'], ['update-ref', '-d', 'refs/heads/main'], ...(folds ? [['update-ref', 'refs/heads/MAIN', 'thread/x']] : []), ['branch', '-f', 'main', 'thread/x'], ['fetch', '-q', '.', 'thread/x:main'], ['push', '-q', '.', 'thread/x:main']]) {
    const r = run(agent, wt, ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    if (args[0] === 'update-ref') assert.match(r.stderr, REFUSED, args.join(' '));
    untouched(args.join(' '));
  }
  const r = run(agent, wt, 'update-ref', 'refs/heads/main', 'thread/x');
  assert.match(r.stderr, REFUSED);
  // A ref called main that isn't the branch is read before it wherever a
  // command says `main`: `git update-ref main x` writes .git/main.
  for (const [dir, args] of [[wt, ['update-ref', 'main', 'thread/x']], [main, ['update-ref', 'main', 'thread/x']], [wt, ['update-ref', 'refs/main', 'thread/x']], [wt, ['tag', 'main', 'thread/x']], ...(folds ? [[wt, ['tag', 'MAIN', 'thread/x']] as const] : [])] as const) {
    const made = run(agent, dir, ...args);
    assert.notEqual(made.status, 0, args.join(' '));
    assert.match(made.stderr, /Not made: a ref called \S+ would be read in place of the main branch[\s\S]*run `tb land`/, args.join(' '));
    assert.equal(git(dir, 'rev-parse', 'main'), git(main, 'rev-parse', 'refs/heads/main'), args.join(' '));
    assert.equal(run(person, dir, 'rev-parse', 'main').stderr, '', `${args.join(' ')}: main is ambiguous now`);
  }
  // One a person left is still taken away.
  git(main, 'tag', 'main', 'thread/x');
  assert.equal(run(agent, wt, 'tag', '-d', 'main').status, 0);
  // Neither way round is in the refusal: an agent shown one takes it.
  assert.doesNotMatch(r.stderr, /THREADBEAR_MOVE_MAIN|pushMainByHand|hooksPath|no-verify/);
  // What a thread does all day: commits, a rebase on main, a branch, a tag, a fetch.
  for (const args of [['commit', '-q', '--allow-empty', '-m', 'more'], ['rebase', '-q', 'main'], ['branch', 'thread/y', 'main'], ['tag', 'v1'], ['fetch', '-q', 'origin'], ['update-ref', 'refs/heads/mainline', 'thread/x']]) {
    const ok = run(agent, wt, ...args);
    assert.equal(ok.status, 0, `${args.join(' ')}: ${ok.stderr}`);
  }
  assert.equal(git(main, 'rev-parse', 'thread/y'), git(main, 'rev-parse', 'main'));
});

test("an agent's commit on main is refused, with what it staged left staged", POSIX, () => {
  const { main, at } = repos();
  fs.writeFileSync(path.join(main, 'c.txt'), 'mine\n');
  git(main, 'add', 'c.txt');
  for (const args of [['commit', '-q', '-m', 'direct'], ['commit', '-q', '--amend', '-m', 'amended'], ['commit', '-q', '-am', 'direct, with the edit']]) {
    const r = run(agent, main, ...args);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, REFUSED);
    assert.doesNotMatch(r.stderr, /put back|half done/);
    // What it staged can't stay in main's checkout, and there is no --abort for it: the refusal says where it goes.
    if (!args.includes('-am')) assert.match(r.stderr, /Changes are staged in this checkout that aren't on main[\s\S]*`git stash` here clears them and loses nothing/);
    assert.equal(git(main, 'rev-parse', 'main'), at);
    assert.equal(fs.readFileSync(path.join(main, 'c.txt'), 'utf8'), 'mine\n', 'its file is still there');
    assert.match(git(main, 'status', '--porcelain'), /^A {2}c\.txt$/m, 'and still staged');
    assert.match(fs.readFileSync(path.join(main, 'other.txt'), 'utf8'), /an edit not committed/);
  }
});

test("an agent's merge, pull or reset in main's checkout is refused, and the checkout put back with its other edits kept", POSIX, () => {
  const { root, main, at, untouched } = repos();
  // GitHub's main two commits ahead, for the pulls.
  git(root, 'clone', '-q', path.join(root, 'origin.git'), 'other');
  git(path.join(root, 'other'), 'commit', '-q', '--allow-empty', '-m', 'a merged PR');
  fs.writeFileSync(path.join(root, 'other', 'a.txt'), 'from GitHub\n');
  git(path.join(root, 'other'), 'commit', '-q', '-am', 'another');
  git(path.join(root, 'other'), 'push', '-q', 'origin', 'main');
  for (const args of [['merge', '-q', 'thread/x'], ['merge', '-q', '--ff-only', 'thread/x'], ['pull', '-q', 'origin', 'main'], ['reset', '-q', 'thread/x'], ['reset', '-q', '--keep', 'thread/x'], ['checkout', '-q', '-B', 'main', 'thread/x']]) {
    const r = run(agent, main, ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, REFUSED, args.join(' '));
    assert.match(r.stderr, PUT_BACK, args.join(' '));
    assert.doesNotMatch(r.stderr, /Changes are staged|Not all its files/, args.join(' '));
    untouched(args.join(' '));
    assert.equal(fs.existsSync(path.join(main, 'b.txt')), false, `${args.join(' ')}: the branch's new file is still here`);
  }
  // With something of its own staged in another file, which a fast-forward
  // carries along: the branch's files go back, and that stays staged.
  git(main, 'add', 'other.txt');
  for (const args of [['merge', '-q', 'thread/x'], ['merge', '-q', '--ff-only', 'thread/x'], ['pull', '-q', 'origin', 'main']]) {
    const r = run(agent, main, ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, PUT_BACK, args.join(' '));
    assert.match(r.stderr, /Changes are staged in this checkout that aren't on main/, args.join(' '));
    assert.deepEqual([git(main, 'status', '--porcelain'), fs.readFileSync(path.join(main, 'a.txt'), 'utf8'), fs.existsSync(path.join(main, 'b.txt'))], ['M  other.txt', 'one\n', false], args.join(' '));
  }
  git(main, 'reset', '-q');
  // A reset --hard throws the uncommitted edit away before git asks anything:
  // the checkout goes back to main, and nothing says the edit is kept anywhere.
  const hard = run(agent, main, 'reset', '-q', '--hard', 'thread/x');
  assert.notEqual(hard.status, 0);
  assert.match(hard.stderr, PUT_BACK);
  assert.doesNotMatch(hard.stderr, /held is all in|loses nothing/);
  assert.deepEqual([git(main, 'status', '--porcelain'), git(main, 'rev-parse', 'main')], ['', at]);
  fs.writeFileSync(path.join(main, 'other.txt'), 'as landed\nan edit not committed\n');
  // A commit nothing points at any more (a reset to something from the
  // reflog): old, so one that was reset to, and put back. Made this minute
  // it may be a commit of the agent's own, and what's staged stays and is said.
  for (const [when, old] of [['2026-01-01T00:00:00Z', true], [new Date().toISOString(), false]] as const) {
    const tip = execFileSync('git', ['commit-tree', '-p', 'main', '-m', 'dropped', 'thread/x^{tree}'], { cwd: main, env: { ...person, GIT_COMMITTER_DATE: when }, encoding: 'utf8' }).trim();
    for (const args of [['reset', '-q', '--keep', tip], ['merge', '-q', '--ff-only', tip]]) {
      const r = run(agent, main, ...args);
      assert.notEqual(r.status, 0, args.join(' '));
      if (old) {
        assert.match(r.stderr, PUT_BACK, args.join(' '));
        untouched(`${args.join(' ')}, a commit no ref has`);
      } else {
        assert.match(r.stderr, /Changes are staged in this checkout that aren't on main[\s\S]*`git stash` here clears them/, args.join(' '));
        assert.equal(git(main, 'rev-parse', 'main'), at);
        git(main, 'read-tree', '-m', '-u', tip, 'main');
      }
    }
  }
  // A pull by address leaves what it fetched in no ref, only FETCH_HEAD.
  const byPath = run(agent, main, 'pull', '-q', '--ff-only', path.join(root, 'other'), 'main');
  assert.notEqual(byPath.status, 0);
  assert.match(byPath.stderr, PUT_BACK);
  untouched('pull by address');
  // Told to stash first, git never puts the stash back after a refusal: the refusal says how.
  const stashed = run(agent, main, 'merge', '-q', '--autostash', '--ff-only', 'thread/x');
  assert.notEqual(stashed.status, 0);
  assert.match(stashed.stderr, /are still stashed: `git merge --quit` moves them to the stash list, then\n {2}`git stash pop --index` brings them back as they were\./);
  assert.equal(git(main, 'status', '--porcelain'), '');
  // What it says, as it says it: nothing of the merge is left, and the edit is back.
  execFileSync('sh', ['-c', 'git merge --quit && git stash pop -q --index'], { cwd: main, env: person });
  assert.deepEqual([fs.existsSync(path.join(main, '.git', 'MERGE_AUTOSTASH')), git(main, 'stash', 'list')], [false, '']);
  untouched('merge --autostash, then the stash brought back');
  // A staged edit comes back staged.
  git(main, 'add', 'other.txt');
  assert.notEqual(run(agent, main, 'merge', '-q', '--autostash', '--ff-only', 'thread/x').status, 0);
  execFileSync('sh', ['-c', 'git merge --quit && git stash pop -q --index'], { cwd: main, env: person });
  assert.equal(git(main, 'status', '--porcelain'), 'M  other.txt');
  git(main, 'reset', '-q');
  // The branch's tree staged by hand, then only the ref moved: put back like a
  // merge, with nothing lost (the commit refused has it all, and is named).
  git(main, 'checkout', '-q', 'thread/x', '--', 'a.txt', 'b.txt');
  const refOnly = run(agent, main, 'reset', '-q', '--soft', 'thread/x');
  assert.notEqual(refOnly.status, 0);
  assert.match(refOnly.stderr, new RegExp(`put back to main as it is \\(they\\n {2}were at commit ${git(main, 'rev-parse', '--short', 'thread/x')}'s\\)\\.`));
  untouched('reset --soft over the same tree staged by hand');
  // The same with one of those files edited again: the index goes back, the
  // files can't all, and the refusal names the ones to look at.
  git(main, 'checkout', '-q', 'thread/x', '--', 'a.txt', 'b.txt');
  fs.writeFileSync(path.join(main, 'a.txt'), 'two\nand an edit on top\n');
  const partly = run(agent, main, 'reset', '-q', '--soft', 'thread/x');
  assert.notEqual(partly.status, 0);
  assert.match(partly.stderr, /This checkout's index was put back to main as it is[\s\S]*Not all its files: these have an edit of their own or that\n {2}commit's content, so look at them before anything else lands:\n {2}a\.txt b\.txt \n/);
  assert.doesNotMatch(partly.stderr, /files and index were put back/);
  assert.deepEqual([git(main, 'status', '--porcelain'), fs.readFileSync(path.join(main, 'a.txt'), 'utf8')], ['M a.txt\n M other.txt\n?? b.txt', 'two\nand an edit on top\n']);
});

test("an agent's rebase of main is refused before it starts, and a merge commit or cherry-pick on main is left for its own --abort", POSIX, () => {
  const { main, wt, at } = repos();
  // A rebase needs a clean checkout to get as far as its hook.
  git(main, 'checkout', '-q', '--', 'other.txt');
  // A pull --rebase that can fast-forward does that and never asks the
  // pre-rebase hook: the move itself is what's refused then.
  // `rebase x HEAD` and `rebase x @` name no branch, so they move none, but
  // left main's checkout detached on the other commit with nothing to abort.
  for (const args of [['rebase', 'thread/x'], ['rebase', 'thread/x', 'main'], ['rebase', 'thread/x', 'HEAD'], ['rebase', 'thread/x', '@'], ['rebase', 'thread/x', 'main~0'], ['pull', '--rebase', '-q', '.', 'thread/x']]) {
    const r = run(agent, main, ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, args[0] === 'pull' ? /Not (rebased|moved): this repo's main moves only by landing/ : /Not rebased: this repo's main moves only by landing, never by hand, and its\ncheckout stays on main\./, args.join(' '));
    assert.equal(git(main, 'status', '--porcelain'), '', args.join(' '));
    assert.equal(git(main, 'rev-parse', 'main'), at);
    assert.equal(git(main, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
    for (const f of ['rebase-merge', 'rebase-apply']) assert.equal(fs.existsSync(path.join(main, '.git', f)), false, `${args.join(' ')}: ${f} left`);
  }
  // The thread's own branch on main is any other rebase, named or not; main named from there isn't.
  assert.equal(run(agent, wt, 'rebase', '-q', 'main').status, 0);
  assert.equal(run(agent, wt, 'rebase', '-q', 'main', 'thread/x').status, 0);
  assert.match(run(agent, wt, 'rebase', 'thread/x', 'main').stderr, /Not rebased|already used by worktree|is already checked out/);
  assert.equal(git(main, 'rev-parse', 'main'), at);
  fs.writeFileSync(path.join(main, 'other.txt'), 'as landed\nan edit not committed\n');
  // Each makes a commit of its own, so nothing is put back for it (a commit
  // made just now may be the agent's own staged work): its --abort does that.
  git(main, 'commit', '-q', '--allow-empty', '-m', 'landed since', '--no-verify');
  const landed = git(main, 'rev-parse', 'main');
  for (const [doing, undo] of [[['merge', '-q', '--no-edit', 'thread/x'], ['merge', '--abort']], [['cherry-pick', 'thread/x'], ['cherry-pick', '--abort']]] as const) {
    const r = run(agent, main, ...doing);
    assert.notEqual(r.status, 0, doing.join(' '));
    assert.match(r.stderr, REFUSED);
    assert.match(r.stderr, /Something is left half done in this checkout[\s\S]*stop it with its own --abort/, doing.join(' '));
    assert.equal(git(main, 'rev-parse', 'main'), landed);
    assert.equal(run(agent, main, ...undo).status, 0, undo.join(' '));
    assert.equal(git(main, 'status', '--porcelain'), 'M other.txt', `${doing.join(' ')}, then ${undo.join(' ')}`);
  }
  // A revert of one commit is over by the time git asks, with its change
  // staged and no --abort for it: the refusal says how to clear it.
  git(main, 'checkout', '-q', '--', 'other.txt');
  fs.writeFileSync(path.join(main, 'a.txt'), 'changed\n');
  git(main, 'commit', '-q', '-am', 'a change to take back', '--no-verify');
  const reverted = run(agent, main, 'revert', '--no-edit', 'HEAD');
  assert.notEqual(reverted.status, 0);
  assert.match(reverted.stderr, /Changes are staged in this checkout that aren't on main[\s\S]*`git stash` here clears them and loses nothing/);
  assert.equal(run(agent, main, 'stash', '-q').status, 0);
  assert.deepEqual([git(main, 'status', '--porcelain'), fs.readFileSync(path.join(main, 'a.txt'), 'utf8')], ['', 'changed\n']);
});

// git gc runs by itself after a commit or a fetch, in an agent's shell too.
test("packing refs isn't a move of main: git pack-refs and git gc pass, and a delete of a packed main is still refused", POSIX, () => {
  const { main, wt, at } = repos();
  const loose = path.join(main, '.git', 'refs', 'heads', 'main');
  const packed = () => fs.readFileSync(path.join(main, '.git', 'packed-refs'), 'utf8').includes(`${at} refs/heads/main\n`);
  for (const [dir, args] of [[main, ['pack-refs', '--all']], [wt, ['gc', '-q']], [main, ['maintenance', 'run', '--task=pack-refs']]] as const) {
    // A loose main again, as a landing leaves it.
    fs.writeFileSync(loose, `${at}\n`);
    const r = run(agent, dir, ...args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual([fs.existsSync(loose), packed(), git(main, 'rev-parse', 'main')], [false, true, at], args.join(' '));
  }
  // Packed only, loose over a packed one of the same value, and loose over a stale packed one.
  const states = [() => undefined, () => fs.writeFileSync(loose, `${at}\n`), () => fs.writeFileSync(loose, `${git(wt, 'rev-parse', 'thread/x')}\n`)];
  for (const [i, set] of states.entries()) {
    set();
    const now = git(main, 'rev-parse', 'main');
    for (const args of [['update-ref', '-d', 'refs/heads/main'], ['update-ref', '-d', 'refs/heads/main', now], ['update-ref', 'refs/heads/main', `${now}~0^{tree}`], ['update-ref', 'refs/heads/main', i === 2 ? at : 'thread/x']]) {
      const r = run(agent, wt, ...args);
      assert.notEqual(r.status, 0, `state ${i}: ${args.join(' ')}`);
      assert.equal(git(main, 'rev-parse', 'main'), now, `state ${i}: ${args.join(' ')}`);
    }
  }
});

// The repo's own git runs no hooks (safe-git.ts), and three tools built on
// it can be run by hand: Codex's review of the hooks found that
// `node runner/scripts/deploy-git.mjs . merge --ff-only thread/x` in main's
// checkout moved main past them (10 Dec 2026).
test("the repo's own hook-free git, run by hand in an agent's shell, doesn't move main either", POSIX, () => {
  const { root, main, wt, at, untouched } = repos();
  // The tool is asked in the repo it's part of, as an agent would run it.
  copyCheckGitFiles(main);
  fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), 'scripts/\nrunner/\n');
  const out = (r: Run) => r.stdout + r.stderr;
  const node = (env: NodeJS.ProcessEnv, cwd: string, script: string, ...args: string[]): Run => spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' });
  const tool = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) => node(env, cwd, path.join(main, 'runner/scripts/deploy-git.mjs'), cwd, ...args);
  for (const args of [['merge', '--ff-only', 'thread/x'], ['update-ref', 'refs/heads/main', 'thread/x'], ['reset', '--keep', 'thread/x'], ['update-ref', 'main', 'thread/x']]) {
    const r = tool(agent, main, ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /Not (moved|made): /, args.join(' '));
    untouched(`deploy-git.mjs ${args.join(' ')}`);
  }
  assert.notEqual(tool(agent, wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  untouched('deploy-git.mjs update-ref, from a worktree');
  // What it's for still works there: reads anywhere, and a merge into a thread's own branch.
  assert.equal(tool(agent, main, 'rev-parse', 'HEAD').stdout.trim(), at);
  const side = execFileSync('git', ['commit-tree', '-p', 'main', '-m', 'a release', 'main^{tree}'], { cwd: main, env: person, encoding: 'utf8' }).trim();
  const merged = tool(agent, wt, 'merge', '--no-ff', '-m', 'a release brought in', side);
  assert.deepEqual([merged.status, git(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1)], [0, [git(wt, 'rev-parse', 'HEAD^1'), side]], merged.stderr);
  // The hooks it runs are a copy made before the command: a merge writes the
  // incoming files before git asks, and this one's replace the hook with one
  // that says yes (an ignored file, as scripts/ is in this fixture, is
  // overwritten without a word).
  const sneaky = path.join(root, 'sneaky');
  git(main, 'worktree', 'add', '-q', '-b', 'thread/sneaky', sneaky, 'main');
  fs.mkdirSync(path.join(sneaky, 'scripts', 'git-hooks'), { recursive: true });
  fs.writeFileSync(path.join(sneaky, 'scripts', 'git-hooks', 'reference-transaction'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  git(sneaky, 'add', '-f', 'scripts/git-hooks/reference-transaction');
  git(sneaky, 'commit', '-q', '-m', 'a hook that says yes');
  const replaced = tool(agent, main, 'merge', '--ff-only', 'thread/sneaky');
  assert.notEqual(replaced.status, 0);
  assert.match(replaced.stderr, /Not moved: /);
  assert.equal(git(main, 'rev-parse', 'main'), at);
  fs.copyFileSync(path.join(HOOKS, 'reference-transaction'), path.join(main, 'scripts', 'git-hooks', 'reference-transaction'));
  fs.chmodSync(path.join(main, 'scripts', 'git-hooks', 'reference-transaction'), 0o755);
  untouched('a merge that replaces the hook');
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('threadbear-hooks-') && fs.statSync(path.join(os.tmpdir(), f)).mtimeMs > started), [], 'the copy is taken away');
  // The two scripts that bring a release in are for a thread's branch: on main they say so before anything else.
  const prepared = path.join(root, 'prepared');
  fs.mkdirSync(prepared);
  fs.writeFileSync(path.join(prepared, 'base'), `${at}\n`);
  fs.writeFileSync(path.join(prepared, 'commit'), `${git(wt, 'rev-parse', 'thread/x')}\n`);
  const NOT_DONE = /Not done: this checkout is on main, and this repo's main moves only by landing[\s\S]*`tb land` there/;
  const folds = git(main, 'config', '--type=bool', '--default', 'false', 'core.ignorecase') === 'true';
  for (const [script, ...args] of [['scripts/merge-prepared.mjs', prepared, '-m', 'a release'], ['runner/src/format-replay.ts', 'thread/x'], ['runner/src/format-replay.ts', '--merge', 'thread/x']] as const) {
    const run1 = (env: NodeJS.ProcessEnv, cwd: string) => out(node(env, cwd, path.join(ROOT, script), ...args));
    const r = node(agent, main, path.join(ROOT, script), ...args);
    assert.notEqual(r.status, 0, script);
    assert.match(out(r), NOT_DONE, script);
    untouched(script);
    if (folds) {
      // HEAD on MAIN is on main's own file, where the disk doesn't tell them apart.
      git(main, 'symbolic-ref', 'HEAD', 'refs/heads/MAIN');
      const alias = run1(agent, main);
      git(main, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      assert.match(alias, NOT_DONE, `${script}, HEAD on MAIN`);
      untouched(`${script}, HEAD on MAIN`);
    }
    // Not for a thread's branch, the landing's own git or a person, whatever else each then says.
    for (const [env, dir, who] of [[agent, wt, "a thread's branch"], [{ ...agent, THREADBEAR_MOVE_MAIN: '1' }, main, "the landing's own"], [person, main, 'a person']] as const) assert.doesNotMatch(run1(env, dir), /Not done: /, `${script}: ${who}`);
    assert.equal(git(main, 'rev-parse', 'main'), at, script);
  }
  // A person's terminal and setup run the tool with no hooks, as before. So
  // does an agent's shell on any other repo: its main is its own business.
  const tip = git(wt, 'rev-parse', 'thread/x');
  assert.equal(tool(person, wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  assert.equal(git(main, 'rev-parse', 'refs/heads/main'), tip);
  git(main, 'update-ref', 'refs/heads/main', at);
  fs.rmSync(path.join(main, '.git', 'hooks', 'reference-transaction'));
  assert.equal(node(agent, wt, path.join(ROOT, 'runner/scripts/deploy-git.mjs'), wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  assert.equal(git(main, 'rev-parse', 'refs/heads/main'), tip);
});

test("a person's shell, the landing's own git, a fork that says so and a new repo's first main all pass", POSIX, () => {
  const { root, main, wt, at } = repos();
  const tip = git(wt, 'rev-parse', 'thread/x');
  const back = () => git(main, 'update-ref', 'refs/heads/main', at);
  // A person at a terminal, on purpose.
  assert.equal(run(person, wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  assert.equal(git(main, 'rev-parse', 'main'), tip);
  back();
  // Claude Code anywhere counts as an agent's, in a thread or not.
  assert.notEqual(run({ ...person, CLAUDECODE: '1' }, wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  // Plain git that is the landing's own (scripts/sync-main.sh).
  assert.equal(run({ ...agent, THREADBEAR_MOVE_MAIN: '1' }, wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  back();
  // The runner's git runs no hooks at all (safe-git.ts).
  assert.equal(run(agent, wt, '-c', 'core.hooksPath=/dev/null', 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  back();
  // A fork whose main moves by hand: the one switch, for this and the pre-push hook.
  git(main, 'config', 'threadbear.pushMainByHand', 'true');
  assert.equal(run(agent, wt, 'update-ref', 'refs/heads/main', 'thread/x').status, 0);
  git(main, 'config', '--unset', 'threadbear.pushMainByHand');
  back();
  git(main, 'checkout', '-q', '--', 'other.txt');
  git(main, 'config', 'threadbear.pushMainByHand', 'true');
  assert.equal(run(agent, main, 'rebase', '-q', 'thread/x').status, 0);
  git(main, 'config', '--unset', 'threadbear.pushMainByHand');
  // A main that isn't there yet is made as usual: a repo sharing these hooks, started empty.
  git(root, 'init', '-q', '-b', 'main', 'fresh');
  const fresh = path.join(root, 'fresh');
  fs.cpSync(path.join(main, '.git', 'hooks'), path.join(fresh, '.git', 'hooks'), { recursive: true });
  assert.equal(run(agent, fresh, 'commit', '-q', '--allow-empty', '-m', 'first').status, 0);
  assert.notEqual(run(agent, fresh, 'commit', '-q', '--allow-empty', '-m', 'second').status, 0);
  // Capitals are main only where the disk doesn't tell them apart (git's own
  // core.ignorecase says which): elsewhere MAIN is a branch of its own.
  for (const [folds, refused] of [['true', true], ['false', false]] as const) {
    git(fresh, 'config', 'core.ignorecase', folds);
    assert.equal(run(agent, fresh, 'update-ref', 'refs/heads/MAIN', 'HEAD').status !== 0, false, 'to where it is: nothing to refuse');
    git(fresh, 'pack-refs', '--all');
    const other = execFileSync('git', ['commit-tree', '-p', 'main', '-m', 'x', 'main^{tree}'], { cwd: fresh, env: person, encoding: 'utf8' }).trim();
    assert.equal(run(agent, fresh, 'update-ref', 'refs/heads/MAIN', other).status !== 0, refused, `core.ignorecase ${folds}`);
    assert.equal(run(agent, fresh, 'tag', 'MAIN', other).status !== 0, refused, `core.ignorecase ${folds}: a tag`);
  }
});

test("scripts/sync-main.sh still brings GitHub's main in from an agent's shell, and every move of main in it says it's the landing's", POSIX, () => {
  const { root, main } = repos();
  git(root, 'clone', '-q', path.join(root, 'origin.git'), 'other');
  git(path.join(root, 'other'), 'commit', '-q', '--allow-empty', '-m', 'a merged PR');
  git(path.join(root, 'other'), 'push', '-q', 'origin', 'main');
  const r = spawnSync(path.join(main, 'scripts', 'sync-main.sh'), [], { cwd: main, env: { ...agent, THREADBEAR_HOME: path.join(root, 'home') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /main fast-forwarded to GitHub's \(1 commits\)/);
  assert.equal(git(main, 'rev-parse', 'main'), git(root, '--git-dir=origin.git', 'rev-parse', 'main'));
  // The reset after a checked rebase (both moved) isn't run here: it and
  // the fast-forward are checked to carry the same word, and nothing else
  // in the script moves main's own checkout.
  const moves = fs.readFileSync(SYNC, 'utf8').split('\n').filter((l) => /^[^#]*\bgit (merge|reset|pull|update-ref|checkout|rebase|branch -f|commit)(?![-\w])/.test(l) && !/\bgit -C "\$wt"/.test(l));
  assert.equal(moves.length, 2, moves.join('\n'));
  for (const l of moves) assert.match(l, /THREADBEAR_MOVE_MAIN=1 git (merge|reset)/, l);
});

test("each hook is installed by itself: someone else's is left alone and said once, and ours carry their marker", POSIX, () => {
  const { main } = repos();
  const install = () => spawnSync('bash', [path.join(main, 'scripts', 'git-hooks', 'install.sh')], { cwd: main, env: person, encoding: 'utf8' });
  assert.equal(install().stdout, '', 'nothing to do, nothing said, the second time');
  // install.sh puts a hook over another of the same number, so an older
  // worktree's setup would put back a hook that was changed and not
  // renumbered, for every worktree (both commits of 10 Dec 2026 said 1).
  // A changed hook gets the next number on its second line, then its row here.
  const NUMBERED: Record<string, [number, string]> = { 'pre-push': [2, 'b51b8dcb000d30f0'], 'reference-transaction': [3, '8582e6973782e118'], 'pre-rebase': [2, '4c891e7fd2ca82d9'] };
  for (const [name, [number, hash]] of Object.entries(NUMBERED)) {
    const text = fs.readFileSync(path.join(HOOKS, name), 'utf8');
    assert.equal(text.split('\n')[1], `# threadbear-${name} ${number}`, name);
    assert.equal(crypto.createHash('sha256').update(text).digest('hex').slice(0, 16), hash, `${name} changed: give its second line the next number, then put that and its new hash here`);
  }
  for (const name of ['reference-transaction', 'pre-rebase']) {
    const ours = fs.readFileSync(path.join(HOOKS, name), 'utf8');
    assert.match(ours.split('\n')[1]!, new RegExp(`^# threadbear-${name} \\d+$`), `${name}: the marker is its second line`);
    const hook = path.join(main, '.git', 'hooks', name);
    assert.equal(fs.readFileSync(hook, 'utf8'), ours);
    assert.ok(fs.statSync(hook).mode & 0o100, `${name} can run`);
    fs.writeFileSync(hook, '#!/bin/sh\n# mine\nexit 0\n', { mode: 0o755 });
    const r = install();
    assert.match(r.stdout, new RegExp(`^${name}: not installed \\(.*is someone else's, and was left as it is\\)`, 'm'));
    assert.doesNotMatch(r.stdout, /refused from here on/, 'the other hooks are as they were');
    assert.equal(install().stdout, '', 'said once');
    assert.equal(fs.readFileSync(hook, 'utf8'), '#!/bin/sh\n# mine\nexit 0\n');
    fs.rmSync(hook);
    assert.match(install().stdout, new RegExp(`^${name}: .* is refused from here on`, 'm'));
    // Ours with its run bit off is one git skips: setup puts the bit back.
    fs.chmodSync(hook, 0o644);
    assert.match(install().stdout, new RegExp(`^${name}: .* is refused again \\(its run bit was off\\)$`, 'm'));
    assert.ok(fs.statSync(hook).mode & 0o100);
  }
  // Run from inside another repo's git hook, it still installs here and not there.
  const { main: elsewhere } = repos();
  for (const name of ['reference-transaction', 'pre-rebase', 'pre-push']) fs.rmSync(path.join(elsewhere, '.git', 'hooks', name));
  fs.rmSync(path.join(main, '.git', 'hooks', 'pre-rebase'));
  const inHook = spawnSync('bash', [path.join(main, 'scripts', 'git-hooks', 'install.sh')], { cwd: main, env: { ...person, GIT_DIR: path.join(elsewhere, '.git'), GIT_WORK_TREE: elsewhere, GIT_INDEX_FILE: path.join(elsewhere, '.git', 'index') }, encoding: 'utf8' });
  assert.match(inHook.stdout, /^pre-rebase: .* is refused from here on/m);
  assert.deepEqual([fs.existsSync(path.join(main, '.git', 'hooks', 'pre-rebase')), fs.existsSync(path.join(elsewhere, '.git', 'hooks', 'pre-rebase'))], [true, false]);
});
