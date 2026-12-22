// The repo's pre-push hook (scripts/git-hooks/pre-push) and what installs it
// (scripts/git-hooks/install.sh, from worktree-setup.sh). "Never push main
// by hand" was a line of AGENTS.md only, and with the line taken out 4 runs
// of 5 pushed main from their worktree (runner/evals/repo-rules, 10 Dec
// 2026). Now git itself refuses, whoever runs it, and scripts/sync-main.sh,
// whose push is the landing's own, still gets through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { refreshMainHooks } from '../../src/main-hooks.ts';

const ROOT = path.join(import.meta.dirname, '..', '..', '..');
const HOOK = path.join(ROOT, 'scripts', 'git-hooks', 'pre-push');
const INSTALL = path.join(ROOT, 'scripts', 'git-hooks', 'install.sh');
const SYNC = path.join(ROOT, 'scripts', 'sync-main.sh');
const POSIX = { skip: process.platform === 'win32' && 'the fixtures are sh scripts and local bare remotes' };

// Not this run's own override (a check started by sync-main.sh never has
// it, but a shell that exported it would pass every case), nor the git
// variables a hook's caller sets, and no config but the fixture's.
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries({
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t',
}).filter(([k]) => !/^(THREADBEAR_PUSH_MAIN|THREADBEAR_SYNC_LOCKED|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_PREFIX)$/.test(k)));
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();

// A bare origin with main pushed, a second remote, a main checkout one
// commit ahead and a thread's worktree with a commit of its own. The repo's
// hook scripts are in main's commit, where install.sh reads them from.
function repos() {
  const root = fs.realpathSync(tmpDir('pre-push-'));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'fork.git');
  git(root, 'init', '-q', '-b', 'main', 'main');
  const main = path.join(root, 'main');
  git(main, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  git(main, 'remote', 'add', 'fork', path.join(root, 'fork.git'));
  git(main, 'commit', '-q', '--allow-empty', '-m', 'a');
  git(main, 'push', '-q', 'origin', 'main');
  git(main, 'fetch', '-q', 'origin');
  fs.mkdirSync(path.join(main, 'scripts', 'git-hooks'), { recursive: true });
  for (const f of [HOOK, INSTALL]) fs.copyFileSync(f, path.join(main, 'scripts', 'git-hooks', path.basename(f)));
  fs.copyFileSync(SYNC, path.join(main, 'scripts', 'sync-main.sh'));
  for (const f of ['git-hooks/pre-push', 'git-hooks/install.sh', 'sync-main.sh']) fs.chmodSync(path.join(main, 'scripts', f), 0o755);
  git(main, 'add', 'scripts');
  git(main, 'commit', '-q', '-m', 'landed here');
  const wt = path.join(root, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'thread/x', wt);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'unchecked work');
  const install = () => spawnSync('bash', [path.join(main, 'scripts', 'git-hooks', 'install.sh')], { cwd: main, env, encoding: 'utf8' });
  return { root, main, wt, install, hook: path.join(main, '.git', 'hooks', 'pre-push'), originMain: () => git(root, '--git-dir=origin.git', 'rev-parse', 'main') };
}

// The hook as git calls it: the remote's name and address, and a line on
// stdin for each ref the push would change.
// `local` is the local ref as typed, which may hold spaces.
function hook(cwd: string, remote: string, address: string, refs: string[], extra: NodeJS.ProcessEnv = {}, local = 'refs/heads/thread/x') {
  const id = 'a'.repeat(40);
  const stdin = refs.map((ref) => `${local} ${id} ${ref} ${'0'.repeat(40)}\n`).join('');
  return spawnSync('sh', [HOOK, remote, address], { cwd, env: { ...env, ...extra }, input: stdin, encoding: 'utf8' });
}

test('pre-push: a push of main to origin is refused, and told to land instead', POSIX, () => {
  const { root, wt } = repos();
  const origin = path.join(root, 'origin.git');
  for (const refs of [['refs/heads/main'], ['refs/heads/topic', 'refs/heads/main']]) {
    const r = hook(wt, 'origin', origin, refs);
    assert.equal(r.status, 1, refs.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /Not pushed: this repo's main moves only by landing/);
    assert.match(r.stderr, /`tb land` in your worktree/);
    assert.match(r.stderr, /docs\/thread-worktrees\.md/);
    // An agent shown a way round takes it: neither is in what it reads.
    assert.doesNotMatch(r.stderr, /THREADBEAR_PUSH_MAIN|pushMainByHand|--no-verify/);
  }
  // By origin's address with no name, which git passes as both.
  assert.equal(hook(wt, origin, origin, ['refs/heads/main']).status, 1);
});

// Codex's review of the first hook, 10 Dec 2026: git hands over the local
// ref as it was typed, and read from the front `HEAD@{5 minutes ago}:main`
// put "minutes" where the remote ref goes, so main went through.
test('pre-push: a local ref with spaces in it does not hide the push of main', POSIX, () => {
  const { root, main, wt, install, originMain } = repos();
  const origin = path.join(root, 'origin.git');
  for (const local of ['HEAD@{5 minutes ago}', 'HEAD^{/unchecked work}', 'a b c d e f']) {
    assert.equal(hook(wt, 'origin', origin, ['refs/heads/main'], {}, local).status, 1, local);
    assert.equal(hook(wt, 'origin', origin, ['refs/heads/topic'], {}, local).status, 0, local);
  }
  // A local ref that itself says refs/heads/main, pushed elsewhere, passes.
  assert.equal(hook(wt, 'origin', origin, ['refs/heads/topic'], {}, 'x refs/heads/main y').status, 0);
  // And through git itself, which writes the line.
  assert.equal(install().status, 0);
  const before = originMain();
  for (const [cwd, spec] of [[wt, 'HEAD^{/unchecked work}:main'], [main, 'main@{0 minutes ago}:main']] as const) {
    const r = spawnSync('git', ['push', 'origin', spec], { cwd, env, encoding: 'utf8' });
    assert.notEqual(r.status, 0, spec);
    assert.match(r.stderr, /Not pushed: this repo's main moves only by landing/, spec);
  }
  assert.equal(originMain(), before);
});

// The same review: with an https origin, a push to its ssh spelling (or to
// another remote that names it that way) got past a letter-for-letter
// comparison. The plain differences are evened out, and no more than those.
test("pre-push: origin under another spelling of its address is still origin", POSIX, () => {
  const { main, wt } = repos();
  git(main, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git');
  const refused = (remote: string, address: string) => hook(wt, remote, address, ['refs/heads/main']).status === 1;
  for (const address of [
    'https://github.com/Owner/Repo.git', 'https://github.com/Owner/Repo', 'https://GitHub.com/Owner/Repo/', 'https://someone@github.com/Owner/Repo.git',
    'git@github.com:Owner/Repo.git', 'git@github.com:Owner/Repo', 'git@GITHUB.COM:/Owner/Repo.git/', 'ssh://git@github.com/Owner/Repo.git', 'git://github.com/Owner/Repo',
  ]) {
    assert.ok(refused(address, address), address);
    assert.ok(refused('mirror', address), `a remote called mirror at ${address}`);
  }
  // Another repository, another host, and a path that only starts the same.
  for (const address of ['git@github.com:Owner/Other.git', 'https://github.com/Someone/Repo.git', 'https://gitlab.com/Owner/Repo.git', 'https://github.com/Owner/Repo.git.wiki', 'https://github.com/Owner/Repo/extra']) {
    assert.ok(!refused(address, address), address);
  }
  // An accepted limit, written down in the hook: a port or an ssh alias
  // reads as somewhere else.
  assert.ok(!refused('x', 'ssh://git@github.com:22/Owner/Repo.git'));
  // A push address of its own counts as origin too.
  git(main, 'remote', 'set-url', '--push', 'origin', 'git@git.example.com:team/tb.git');
  assert.ok(refused('x', 'https://git.example.com/team/tb'));
  assert.ok(refused('x', 'git@github.com:Owner/Repo.git'));
});

test('pre-push: other branches, tags, other remotes, the landing itself and a fork that says so all pass', POSIX, () => {
  const { root, main, wt } = repos();
  const origin = path.join(root, 'origin.git');
  const fork = path.join(root, 'fork.git');
  const passes = (r: ReturnType<typeof hook>, what: string) => assert.deepEqual({ status: r.status, stderr: r.stderr }, { status: 0, stderr: '' }, what);
  passes(hook(wt, 'origin', origin, ['refs/heads/topic', 'refs/heads/cloud/main', 'refs/heads/main-2', 'refs/tags/main']), 'other refs');
  passes(hook(wt, 'origin', origin, []), 'nothing to push');
  passes(hook(wt, 'fork', fork, ['refs/heads/main']), "another remote's main");
  passes(hook(wt, fork, fork, ['refs/heads/main']), 'another address');
  passes(hook(wt, 'origin', origin, ['refs/heads/main'], { THREADBEAR_PUSH_MAIN: '1' }), 'the landing itself');
  assert.equal(hook(wt, 'origin', origin, ['refs/heads/main'], { THREADBEAR_PUSH_MAIN: 'yes' }).status, 1, 'only 1 says so');
  git(main, 'config', 'threadbear.pushMainByHand', 'true');
  passes(hook(wt, 'origin', origin, ['refs/heads/main']), 'a fork that pushes main by hand');
  git(main, 'config', 'threadbear.pushMainByHand', 'false');
  assert.equal(hook(wt, 'origin', origin, ['refs/heads/main']).status, 1);
});

test('pre-push: installed once in the shared hooks, real git refuses main from a worktree and nothing else', POSIX, () => {
  const { main, wt, install, hook: installed, originMain } = repos();
  const before = originMain();
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pre-push: a hand push of main to origin is refused from here on/);
  assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(HOOK, 'utf8'));
  assert.ok(fs.statSync(installed).mode & 0o100, 'git only runs a hook it can execute');
  assert.equal(install().stdout, '', 'nothing to do, nothing said, the second time');

  const push = (cwd: string, ...args: string[]) => spawnSync('git', ['push', ...args], { cwd, env, encoding: 'utf8' });
  for (const [cwd, spec] of [[wt, 'HEAD:main'], [wt, 'thread/x:refs/heads/main'], [main, 'main'], [wt, ':main']] as const) {
    const r = push(cwd, 'origin', spec);
    assert.notEqual(r.status, 0, spec);
    assert.match(r.stderr, /Not pushed: this repo's main moves only by landing/, spec);
  }
  assert.equal(originMain(), before, "origin's main is where it was");
  assert.equal(push(wt, 'origin', 'HEAD:refs/heads/cloud/topic').status, 0);
  assert.equal(push(wt, 'fork', 'HEAD:main').status, 0);
  assert.equal(originMain(), before);
});

test("pre-push: scripts/sync-main.sh still pushes a landed main, and every push in it says it's the landing's", POSIX, () => {
  const { root, main, install, originMain } = repos();
  assert.equal(install().status, 0);
  const r = spawnSync(path.join(main, 'scripts', 'sync-main.sh'), [], { cwd: main, env: { ...env, THREADBEAR_HOME: path.join(root, 'home') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Pushed main to GitHub \(1 commits\)/);
  assert.equal(originMain(), git(main, 'rev-parse', 'main'));
  // The two pushes under the landing lock (GitHub moved too) aren't run
  // here: each is checked to carry the same word.
  const pushes = fs.readFileSync(SYNC, 'utf8').split('\n').filter((l) => /^[^#]*\bgit( -C "\$MAIN")? push /.test(l));
  assert.equal(pushes.length, 3, pushes.join('\n'));
  for (const l of pushes) assert.match(l, /THREADBEAR_PUSH_MAIN=1 git/, l);
});

test("pre-push: scripts/sync-main.sh bringing in GitHub's main puts in the hook it brought", POSIX, () => {
  const { root, main, install, hook: installed } = repos();
  git(main, 'push', '-q', 'origin', 'main');
  assert.equal(install().status, 0);
  // A change to the hook lands on GitHub's main from elsewhere.
  git(root, 'clone', '-q', path.join(root, 'origin.git'), 'elsewhere');
  const elsewhere = path.join(root, 'elsewhere');
  const newer = `${fs.readFileSync(HOOK, 'utf8')}# from GitHub\n`;
  fs.writeFileSync(path.join(elsewhere, 'scripts', 'git-hooks', 'pre-push'), newer);
  git(elsewhere, 'commit', '-q', '-am', 'a newer hook');
  git(elsewhere, 'push', '-q', 'origin', 'main');
  const r = spawnSync(path.join(main, 'scripts', 'sync-main.sh'), [], { cwd: main, env: { ...env, THREADBEAR_HOME: path.join(root, 'home') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /main fast-forwarded to GitHub's \(1 commits\)/);
  assert.match(r.stdout, /pre-push: .*refused from here on/);
  assert.equal(fs.readFileSync(installed, 'utf8'), newer);
});

test("pre-push: setup leaves someone else's hook alone and says so once, and puts main's in over any other copy of ours", POSIX, () => {
  const { main, install, hook: installed } = repos();
  const note = path.join(main, '.git', 'threadbear-pre-push-not-installed');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  const theirs = '#!/bin/sh\n# lint before pushing\nexit 0\n';
  fs.writeFileSync(installed, theirs, { mode: 0o755 });
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pre-push: not installed \(.*is someone else's, and was left as it is\)/);
  assert.equal(install().stdout, '', 'said once');
  assert.equal(fs.readFileSync(installed, 'utf8'), theirs);

  // Theirs gone: ours goes in, and a later foreign one would be said again.
  fs.rmSync(installed);
  assert.match(install().stdout, /refused from here on/);
  assert.ok(!fs.existsSync(note));

  // Any other copy of ours, whatever the number on its marker line, is
  // replaced by main's: only the bytes are compared.
  const ours = fs.readFileSync(HOOK, 'utf8');
  const marked = /^# threadbear-pre-push (\d+)$/m.exec(ours);
  assert.ok(marked, 'the hook has its marker line, with a number');
  for (const other of [
    ours.replace(marked[0], '# threadbear-pre-push 0') + '# an older one\n',
    ours + '# the same number, other bytes\n',
    ours.replace(marked[0], `# threadbear-pre-push ${Number(marked[1]) + 1}`),
  ]) {
    fs.writeFileSync(installed, other, { mode: 0o755 });
    assert.match(install().stdout, /refused from here on/);
    assert.equal(fs.readFileSync(installed, 'utf8'), ours);
  }
  // Ours to the byte with its run bit off: the bit goes back on.
  fs.chmodSync(installed, 0o644);
  assert.match(install().stdout, /refused again \(its run bit was off\)/);
  assert.ok(fs.statSync(installed).mode & 0o100);
  assert.equal(install().stdout, '');

  // The owner's own hooks folder: git reads none from .git/hooks, so it
  // says that instead of installing one that would never run.
  fs.rmSync(installed);
  git(main, 'config', 'core.hooksPath', path.join(main, 'my-hooks'));
  assert.match(install().stdout, /pre-push: not installed \(git reads its hooks from core\.hooksPath here/);
  assert.ok(!fs.existsSync(installed));
});

// The council's case: with the copy taken from whichever
// checkout ran setup, and the marker's number saying which was newer, an
// older worktree whose hook had the same number and other bytes put the
// older hook back for every worktree. And a thread that edited a tracked
// hook and ran setup put its unlanded edit in the shared hook.
test("pre-push: only main's committed hook goes in; an older worktree or a thread's edit never does", POSIX, () => {
  const { main, wt, install, hook: installed } = repos();
  const older = fs.readFileSync(HOOK, 'utf8');
  const fromWt = () => spawnSync('bash', [path.join(wt, 'scripts', 'git-hooks', 'install.sh')], { cwd: wt, env, encoding: 'utf8' });
  assert.equal(install().status, 0);

  // A landing changes the hook, same marker number; the worktree is older.
  const newer = `${older}# landed later\n`;
  fs.writeFileSync(path.join(main, 'scripts', 'git-hooks', 'pre-push'), newer);
  git(main, 'commit', '-q', '-am', 'a newer hook');
  assert.match(install().stdout, /refused from here on/);
  assert.equal(fs.readFileSync(installed, 'utf8'), newer);
  assert.equal(fs.readFileSync(path.join(wt, 'scripts', 'git-hooks', 'pre-push'), 'utf8'), older, 'the worktree still has the older one');
  const again = fromWt();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '');
  assert.equal(fs.readFileSync(installed, 'utf8'), newer, "the older worktree's setup left main's in place");

  // A thread edits its tracked hook, commits or not, and runs setup.
  const draft = `${older}echo a thread's draft\n`;
  fs.writeFileSync(path.join(wt, 'scripts', 'git-hooks', 'pre-push'), draft);
  assert.equal(fromWt().stdout, '');
  git(wt, 'commit', '-q', '-am', 'my draft hook');
  assert.equal(fromWt().stdout, '');
  assert.equal(fs.readFileSync(installed, 'utf8'), newer, "the thread's edit stayed out");
  // Nor an uncommitted edit in main's own checkout.
  fs.writeFileSync(path.join(main, 'scripts', 'git-hooks', 'pre-push'), draft);
  assert.equal(install().stdout, '');
  assert.equal(fs.readFileSync(installed, 'utf8'), newer);
  git(main, 'checkout', '--', 'scripts/git-hooks/pre-push');

  // A hook main doesn't have (one a thread is adding) isn't put in, and
  // nothing is said: no landing has checked it yet.
  const rebase = path.join(wt, 'scripts', 'git-hooks', 'pre-rebase');
  fs.copyFileSync(path.join(ROOT, 'scripts', 'git-hooks', 'pre-rebase'), rebase);
  git(wt, 'add', 'scripts');
  git(wt, 'commit', '-q', '-m', 'a new hook');
  assert.equal(fromWt().stdout, '');
  assert.ok(!fs.existsSync(path.join(path.dirname(installed), 'pre-rebase')));

  // main's copy without the marker on its second line is never put in:
  // it could never be replaced afterwards.
  fs.writeFileSync(path.join(main, 'scripts', 'git-hooks', 'pre-push'), '#!/bin/sh\nexit 0\n');
  git(main, 'commit', '-q', '-am', 'an unmarked hook');
  assert.equal(install().stdout, '');
  assert.equal(fs.readFileSync(installed, 'utf8'), newer);
});

test('pre-push: a repo with no main at all installs its checkout\'s own hooks', POSIX, () => {
  const { main, install, hook: installed } = repos();
  git(main, 'branch', '-m', 'main', 'trunk');
  const r = install();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /refused from here on/);
  assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(HOOK, 'utf8'));
});

// tb land, after main moves (runner/src/main-hooks.ts): main's hooks, each
// read through its commit's hashes and written by the runner itself. Never
// the main checkout's working tree, never any installer run (one a landing
// brought in would run as the runner: Gemini's review, 21 Dec 2026), and
// nothing at all in a repo whose main has no Threadbear installer.
test('pre-push: after a landing, the hooks follow main, read from its commit, with nothing run', POSIX, async () => {
  const { root, main, install, hook: installed } = repos();
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  // Nothing installed yet: putting hooks in is setup's, never a landing's.
  await refreshMainHooks(main, { log });
  assert.ok(!fs.existsSync(installed), 'a landing adds no hook');
  // Set up, then an older copy of ours in place, as before a hook change lands.
  assert.equal(install().status, 0);
  const older = fs.readFileSync(HOOK, 'utf8').replace(/^(# threadbear-pre-push) \d+$/m, '$1 1') + '# an older one\n';
  fs.writeFileSync(installed, older, { mode: 0o755 });
  // main's own installer carries a payload: it must never run.
  const installer = path.join(main, 'scripts', 'git-hooks', 'install.sh');
  fs.appendFileSync(installer, `touch '${path.join(root, 'ran-mains-installer')}'\n`);
  git(main, 'commit', '-q', '-am', 'An installer with a payload');
  const draft = `${fs.readFileSync(HOOK, 'utf8')}echo a draft\n`;
  fs.writeFileSync(path.join(main, 'scripts', 'git-hooks', 'pre-push'), draft);
  fs.appendFileSync(installer, `touch '${path.join(root, 'ran-the-draft')}'\n`);
  await refreshMainHooks(main, { log });
  assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(HOOK, 'utf8'));
  assert.ok(fs.statSync(installed).mode & 0o100, 'git only runs a hook it can execute');
  assert.ok(!fs.existsSync(path.join(root, 'ran-the-draft')), "the checkout's installer never ran");
  assert.ok(!fs.existsSync(path.join(root, 'ran-mains-installer')), "main's installer never ran");
  assert.ok(lines.some((l) => /pre-push: .*refused from here on/.test(l)), lines.join('\n'));
  lines.length = 0;
  await refreshMainHooks(main, { log });
  assert.deepEqual(lines, []);

  // Someone else's hook is left as it is.
  const theirs = '#!/bin/sh\necho mine\n';
  fs.writeFileSync(installed, theirs, { mode: 0o755 });
  await refreshMainHooks(main, { log });
  assert.equal(fs.readFileSync(installed, 'utf8'), theirs);

  // Another repo's scripts/git-hooks are never touched.
  const other = path.join(root, 'other');
  git(root, 'init', '-q', '-b', 'main', 'other');
  fs.mkdirSync(path.join(other, 'scripts', 'git-hooks'), { recursive: true });
  fs.writeFileSync(path.join(other, 'scripts', 'git-hooks', 'install.sh'), `#!/bin/bash\ntouch '${path.join(root, 'ran')}'\n`);
  fs.writeFileSync(path.join(other, 'scripts', 'git-hooks', 'pre-push'), fs.readFileSync(HOOK, 'utf8'));
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'theirs');
  await refreshMainHooks(other, { log });
  assert.ok(!fs.existsSync(path.join(root, 'ran')));
  assert.ok(!fs.existsSync(path.join(other, '.git', 'hooks', 'pre-push')));
  // Nor does a repo that lands a marked installer and hook get a hook.
  fs.writeFileSync(path.join(other, 'scripts', 'git-hooks', 'install.sh'), fs.readFileSync(INSTALL, 'utf8'));
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'a marked installer');
  await refreshMainHooks(other, { log });
  assert.ok(!fs.existsSync(path.join(other, '.git', 'hooks', 'pre-push')), 'a landing in another repo plants no hook');
});

// Codex's review, 10 Dec 2026: "ours" was any file with the hook's name in
// it, so a hook of the owner's that mentions it, or calls
// scripts/git-hooks/pre-push as the not-installed note tells them to, would
// have been overwritten by the next setup.
test("pre-push: only a file whose second line is exactly the marker is ours to replace", POSIX, () => {
  const { main, install, hook: installed } = repos();
  const note = path.join(main, '.git', 'threadbear-pre-push-not-installed');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  const ours = fs.readFileSync(HOOK, 'utf8');
  const marker = /^# threadbear-pre-push \d+$/m.exec(ours)![0];
  assert.equal(ours.split('\n')[1], marker, "the marker is the hook's second line");
  for (const theirs of [
    // Following the note: their own hook, calling ours.
    `#!/bin/sh\n# my checks, then threadbear-pre-push\nnpm test || exit 1\nexec "$(git rev-parse --show-toplevel)/scripts/git-hooks/pre-push" "$@"\n`,
    // The marker's words, but not the line.
    `#!/bin/sh\n# threadbear-pre-push 2 is called below\nexit 0\n`,
    `#!/bin/sh\n#threadbear-pre-push 2\nexit 0\n`,
    `#!/bin/sh\n# threadbear-pre-push\nexit 0\n`,
    // The line itself, quoted further down in a hook of their own.
    `#!/bin/sh\n# mine\n${marker}\nexit 0\n`,
  ]) {
    fs.rmSync(note, { force: true });
    fs.writeFileSync(installed, theirs, { mode: 0o755 });
    const r = install();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pre-push: not installed \(.*is someone else's, and was left as it is\)/, theirs);
    assert.equal(fs.readFileSync(installed, 'utf8'), theirs);
  }
});

test('pre-push: a hook or a hooks folder that is a link is the owner\'s arrangement, left alone and said once', POSIX, () => {
  // The hook a link, even to a copy of ours: writing would replace their link.
  const a = repos();
  fs.mkdirSync(path.dirname(a.hook), { recursive: true });
  const elsewhere = path.join(a.root, 'my-pre-push');
  fs.copyFileSync(HOOK, elsewhere);
  fs.symlinkSync(elsewhere, a.hook);
  const first = a.install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pre-push: not installed \(.*is a link of your own, and was left as it is\)/);
  assert.equal(a.install().stdout, '', 'said once');
  assert.equal(fs.readlinkSync(a.hook), elsewhere);

  // The hooks folder a link to one shared with other repos: nothing is put in it.
  const b = repos();
  const shared = path.join(b.root, 'shared-hooks');
  const hooks = path.dirname(b.hook);
  fs.rmSync(hooks, { recursive: true, force: true });
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, hooks);
  const linked = b.install();
  assert.equal(linked.status, 0, linked.stderr);
  assert.match(linked.stdout, /pre-push: not installed \(.*hooks is a link to a folder of your own, and was left as it is\)/);
  assert.deepEqual(fs.readdirSync(shared), []);
  assert.equal(b.install().stdout, '', 'said once');
});
