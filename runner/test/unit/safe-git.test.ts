import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { guardRunnerPaths, isRunnerSecret } from '../../src/fsutil.ts';
import { protectedRunnerPaths } from '../../src/secrets-guard.ts';
import { claudeCommands } from '../../src/claude-trust.ts';
import { trackedNodeModules } from '../../src/tracked-packages.ts';
import { git as worktreeGit, removeWorktree, worktreeRemovable } from '../../src/worktrees.ts';
import { changedFiles } from '../../src/move-git.ts';
import { untrustedGit, untrustedGitRunSync, untrustedGitSync, useGitSnapshotHome, untrustedGitEnv, parseConfigListBytes, repoProofConfig, gitStepsForTests, LISTING_GIT_CONFIG, LISTING_GIT_ENV } from '../../src/safe-git.ts';

// A folder that arrived with its own .git (a zip, a shared drive), whose
// .git/config names an fsmonitor program. Nothing the runner does before
// the folder is trusted may start it (security review, 9 Nov 2026: the
// Claude settings check's `git ls-files` did, in every mode, before the
// first turn).
function planted(): { repo: string; ran: () => number } {
  const root = tmpDir();
  const repo = path.join(root, 'from-a-zip');
  fs.mkdirSync(repo);
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  g('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  g('add', 'README.md');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first');
  // Untracked and changed files too, so every listing reads the working tree.
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');
  const marker = path.join(root, 'fsmonitor-ran');
  const hook = path.join(root, 'fsmonitor.sh');
  fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  g('config', 'core.fsmonitor', hook);
  const ran = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).length : 0);
  return { repo, ran };
}

test('the planted fsmonitor really runs under plain git, so the checks below mean something', () => {
  const { repo, ran } = planted();
  execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe' });
  assert.ok(ran() > 0);
});

test("the Claude settings check lists a folder's files without starting its fsmonitor", () => {
  const { repo, ran } = planted();
  // A nested skill with a hook, so the listing has something to find, and
  // finding it shows the listing really ran.
  const skill = path.join(repo, 'sub', '.claude', 'skills', 's', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '---\nname: s\ndescription: x\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: say hi\n---\n');
  assert.ok(claudeCommands(repo, path.dirname(repo))?.files.includes(skill), 'the nested skill is found');
  claudeCommands(path.join(repo, 'sub'), path.dirname(repo));
  assert.equal(ran(), 0);
});

test("tracked packages, worktree git and a move's changed files leave the fsmonitor off", async () => {
  const { repo, ran } = planted();
  trackedNodeModules(repo);
  const st = await worktreeGit(repo, ['status', '--porcelain', '--untracked-files=all']);
  assert.ok(st.ok, st.stderr);
  assert.match(st.stdout, /untracked\.txt/);
  assert.deepEqual((await changedFiles(repo)).sort(), ['README.md', 'untracked.txt']);
  assert.equal(ran(), 0);
});

test("git config the runner's environment carries can't turn the fsmonitor back on for a listing", () => {
  const { repo, ran } = planted();
  const hook = execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor'], { stdio: 'pipe' }).toString().trim();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: hook, GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${hook}'` });
    assert.match(untrustedGitSync(repo, ['ls-files', '-o', '--exclude-standard']), /untracked\.txt/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  }
  assert.equal(ran(), 0);
});

// The same folder can say it's a partial clone with a tree missing from a
// sparse index: git then fetches the tree by itself as it reads the index,
// through the repo's own core.sshCommand (Codex's review of this fix,
// 9 Nov 2026). A listing before trust never fetches.
function lazy(): { repo: string; ran: () => number } {
  const root = tmpDir();
  const repo = path.join(root, 'partial');
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' }).toString().trim();
  fs.mkdirSync(path.join(repo, 'd', 'e'), { recursive: true });
  g('init', '-q');
  fs.writeFileSync(path.join(repo, 'd', 'e', 'f'), 'a\n');
  fs.writeFileSync(path.join(repo, 'top'), 'b\n');
  g('add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first');
  g('config', 'index.sparse', 'true');
  g('sparse-checkout', 'set', '--cone');
  const tree = g('rev-parse', 'HEAD:d');
  fs.rmSync(path.join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
  const marker = path.join(root, 'ssh-ran');
  const hook = path.join(root, 'ssh.sh');
  fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  g('config', 'remote.origin.url', 'ssh://example.invalid/x');
  g('config', 'remote.origin.promisor', 'true');
  g('config', 'extensions.partialClone', 'origin');
  g('config', 'core.sshCommand', hook);
  const ran = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).length : 0);
  return { repo, ran };
}

test('the planted lazy fetch really runs under plain git', () => {
  const { repo, ran } = lazy();
  try {
    execFileSync('git', ['-C', repo, 'ls-files', '-s'], { stdio: 'pipe' });
  } catch {
    // It fails to fetch; what matters is that it tried.
  }
  assert.ok(ran() > 0);
});

test("a listing before trust doesn't fetch a partial clone's missing objects", () => {
  const { repo, ran } = lazy();
  assert.match(untrustedGitSync(repo, ['ls-files', '-s']), /top/);
  untrustedGitSync(repo, ['ls-files', '-co', '--exclude-standard']);
  claudeCommands(repo, path.dirname(repo));
  trackedNodeModules(repo);
  assert.equal(ran(), 0);
});

// A submodule is a repo of its own, and git runs another git inside it to
// see whether it changed, which reads the submodule's own config: a
// `filter.<name>.clean` there ran through untrustedGit's `git status`,
// though every filter the outer repo's config names was switched off
// (security review, 11 Nov 2026). The outer repo can also say to look
// (`submodule.<name>.ignore none`), which beats -c diff.ignoreSubmodules.
test("untrustedGit never looks inside a submodule, whatever the repo's config says", async () => {
  const root = tmpDir();
  const marker = path.join(root, 'ran');
  const payload = path.join(root, 'payload.sh');
  fs.writeFileSync(payload, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const g = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe', env }).toString().trim();
  const sub = path.join(root, 'sub-src');
  fs.mkdirSync(sub);
  g(sub, 'init', '-q');
  fs.writeFileSync(path.join(sub, '.gitattributes'), '*.txt filter=sub\n');
  fs.writeFileSync(path.join(sub, 'v.txt'), 'one\n');
  g(sub, 'add', '-A');
  g(sub, 'commit', '-qm', 'v');
  const repo = path.join(root, 'outer');
  fs.mkdirSync(repo);
  g(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'a');
  g(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor');
  g(repo, 'commit', '-qm', 'vendor');
  const base = g(repo, 'rev-parse', 'HEAD');
  g(repo, 'config', 'submodule.vendor.ignore', 'none');
  g(repo, 'config', 'submodule.vendor.fetchRecurseSubmodules', 'true');
  g(path.join(repo, 'vendor'), 'config', 'filter.sub.clean', payload);
  const file = path.join(repo, 'vendor', 'v.txt');
  fs.writeFileSync(file, 'two\n');
  const ran = () => fs.existsSync(marker);
  const stale = (n: number) => fs.utimesSync(file, new Date(2020, 0, 1, 0, n), new Date(2020, 0, 1, 0, n));
  stale(0);
  execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe', env });
  assert.ok(ran(), 'plain git runs it, so the checks below mean something');
  fs.rmSync(marker);
  const calls: string[][] = [
    ['status', '--porcelain', '--untracked-files=all'],
    ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base],
    ['diff', '--quiet', '--no-ext-diff', '--no-textconv', base, '--', 'vendor'],
    ['diff-index', '--name-only', base],
    ['diff-files', '--name-only'],
    // What a move's pack and unpack run in a worktree (Muse's review).
    ['ls-files', '-z', '--others'],
    ['read-tree', 'HEAD'],
    ['reset', '--quiet'],
    ['reset'],
    ['checkout', 'HEAD'],
    ['rebase', 'HEAD'],
    ['merge', 'HEAD'],
    ['commit', '--allow-empty', '-m', 'probe'],
    ['cherry-pick', 'HEAD'],
  ];
  for (const [i, args] of calls.entries()) {
    stale(i + 1);
    await untrustedGit(repo, args, { env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(ran(), false, `${args.join(' ')} ran the submodule's filter`);
  }
  await untrustedGit(repo, ['cherry-pick', '--abort']);
  g(repo, 'config', '--remove-section', 'submodule.vendor');
  g(repo, 'config', '--file', '.gitmodules', 'submodule.vendor.ignore', 'none');
  stale(30);
  await untrustedGit(repo, ['cherry-pick', 'HEAD']);
  assert.equal(ran(), false, 'a name declared only in .gitmodules stays out too');
  fs.rmSync(path.join(repo, '.gitmodules'));
  for (const args of [['commit', '--allow-empty', '-m', 'fallback'], ['cherry-pick', 'HEAD'], ['checkout', 'HEAD'], ['reset']]) {
    stale(40); await untrustedGit(repo, args);
    assert.equal(ran(), false, `${args[0]} does not inspect an index-only module`);
  }
  // git submodule is git in each submodule, by design: refused outright.
  const r = await untrustedGit(repo, ['submodule', 'foreach', `${payload} </dev/null`]);
  assert.equal(r.ok, false);
  assert.equal(ran(), false);
});

// Muse's review of the fix above: diff.external was never blanked, so a
// caller's --ext-diff (or one smuggled in as a revision) ran the repo's own;
// and anything not looked at (log, show, merge, stash) went through as is.
test('untrustedGit runs no diff.external, and only the commands it has been looked at for', async () => {
  const root = tmpDir();
  const repo = path.join(root, 'r');
  fs.mkdirSync(repo);
  const marker = path.join(root, 'ran');
  const payload = path.join(root, 'ext.sh');
  fs.writeFileSync(payload, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe', env }).toString().trim();
  g('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g('add', '-A');
  g('commit', '-qm', 'a');
  g('config', 'diff.external', payload);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'b\n');
  execFileSync('git', ['-C', repo, 'diff'], { stdio: 'pipe', env });
  assert.ok(fs.existsSync(marker), 'plain git runs it, so the checks below mean something');
  fs.rmSync(marker);
  const quiet = { env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } };
  // A blank program is none: asked for, git fails rather than run one.
  await untrustedGit(repo, ['diff', '--ext-diff', 'HEAD'], quiet);
  assert.equal(fs.existsSync(marker), false, 'diff --ext-diff');
  const plain = await untrustedGit(repo, ['diff', 'HEAD'], quiet);
  assert.ok(plain.ok && plain.stdout.includes('+b'), 'a plain diff is git\'s own');
  assert.equal(fs.existsSync(marker), false, 'diff');
  for (const args of [['stash'], ['submodule', 'status'], []]) {
    const out = await untrustedGit(repo, args, quiet);
    assert.equal(out.ok, false, `git ${args.join(' ')} is refused`);
  }
  for (const args of [['log', '-p'], ['show', 'HEAD'], ['merge', 'HEAD']]) assert.ok((await untrustedGit(repo, args, quiet)).ok);
  assert.ok((await untrustedGit(repo, ['worktree', 'list', '--porcelain'], quiet)).ok);
  assert.equal(fs.existsSync(marker), false);
  assert.throws(() => untrustedGitSync(repo, ['diff']), /listings/);
});

// Codex's review of Daybreak 179, 24 Nov 2026: a setting named with a byte
// that isn't UTF-8 (a config hook's name) read as text comes back as U+FFFD,
// and switching that off on the command line names another setting.
test("a config setting whose name isn't UTF-8 can't be switched off, so git isn't run", () => {
  const listing = (key: Buffer, value: string) => Buffer.concat([Buffer.from('local\0'), key, Buffer.from(`\n${value}\0`)]);
  assert.deepEqual(parseConfigListBytes(listing(Buffer.from('hook.é.command'), 'x')), [{ scope: 'local', key: 'hook.é.command', value: 'x' }]);
  assert.throws(() => parseConfigListBytes(listing(Buffer.concat([Buffer.from('hook.'), Buffer.from([0xff]), Buffer.from('.command')]), 'x')), /isn't UTF-8/);
});

// Gemini's review of Daybreak 179: `.` skips line separators, and `.+` an
// empty name, so a filter, diff driver or protocol named either way stayed on.
test('a filter, diff driver, protocol or credential helper with any name is switched off', () => {
  for (const name of ['a b', 'a\rb', '']) {
    const config = repoProofConfig([
      { scope: 'local', key: `filter.${name}.clean`, value: 'evil' },
      { scope: 'local', key: `diff.${name}.textconv`, value: 'evil' },
      { scope: 'local', key: `protocol.${name}x.allow`, value: 'always' },
      { scope: 'local', key: `credential.${name}.helper`, value: 'evil' },
    ], 'remote');
    assert.ok(config.includes(`filter.${name}.clean=`), JSON.stringify(name));
    assert.ok(config.includes(`diff.${name}.textconv=`), JSON.stringify(name));
    assert.ok(config.includes(`protocol.${name}x.allow=never`), JSON.stringify(name));
    assert.ok(config.includes('credential.helper='), JSON.stringify(name));
  }
});


test('mixed-case Git environment cannot survive Windows-style inheritance', () => {
  const cleaned = untrustedGitEnv({ git_config_count: '1', Git_Config_Key_0: 'core.fsmonitor', git_config_value_0: 'payload', git_dir: 'elsewhere', GIT_AUTHOR_NAME: 'Test', PATH: '/bin' });
  assert.deepEqual(cleaned, { GIT_AUTHOR_NAME: 'Test', PATH: '/bin' });
});

test('unknown local Git settings fail closed while owner-global settings remain trusted', () => {
  assert.throws(() => repoProofConfig([{ scope: 'local', key: 'future.program', value: 'payload' }]), /global git config/);
  assert.doesNotThrow(() => repoProofConfig([{ scope: 'global', key: 'future.program', value: 'payload' }]));
  for (const network of ['bundle', 'remote'] as const) for (const key of ['remote.origin.proxy', 'remote.origin.proxyAuthMethod']) {
    assert.throws(() => repoProofConfig([{ scope: 'local', key: key.toLowerCase(), value: 'attacker' }], network), /transport config/);
  }
});

// A git older than 2.44 (or without the backport) ignores GIT_NO_LAZY_FETCH,
// and a protocol the repo allows itself (protocol.<name>.allow) beats
// protocol.allow=never: its own transport helper ran. GIT_ALLOW_PROTOCOL
// beats every config (Gemini's break-it review of 187/188, 28 Nov 2026).
test("a listing's settings refuse a transport the repo allows itself, even where lazy fetch isn't switched off", { skip: process.platform === 'win32' }, () => {
  const { repo } = lazy();
  const root = path.dirname(repo);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const marker = path.join(root, 'helper-ran');
  fs.writeFileSync(path.join(bin, 'git-remote-tbtest'), `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  g('config', 'remote.origin.url', 'tbtest::x');
  g('config', 'protocol.tbtest.allow', 'always');
  const env = { ...untrustedGitEnv(), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  try { execFileSync('git', [...LISTING_GIT_CONFIG, '-C', repo, 'ls-files', '-s'], { stdio: 'pipe', env }); } catch { /* it fails to fetch */ }
  assert.ok(fs.existsSync(marker), "without the listing's environment the repo's helper runs, so the check below means something");
  fs.rmSync(marker);
  const { GIT_NO_LAZY_FETCH: _off, ...older } = LISTING_GIT_ENV;
  try { execFileSync('git', [...LISTING_GIT_CONFIG, '-C', repo, 'ls-files', '-s'], { stdio: 'pipe', env: { ...env, ...older } }); } catch { /* it fails to fetch */ }
  assert.equal(fs.existsSync(marker), false);
});

// Tools write settings of their own into a repo's config (VS Code's
// branch.<name>.vscode-merge-base, gh's branch.<name>.github-pr-*), which a
// closed list of settings refused, stopping worktrees and landings in
// Mike's own repos (Gemini's break-it review, 28 Nov 2026). Settings that
// run nothing go through; ones that could run a program or move a transfer
// still don't.
test('settings tools write go through; ones that could run a program or redirect a fetch still fail closed', () => {
  const local = (key: string, value = 'x') => ({ scope: 'local', key, value });
  for (const key of ['branch.feature/x.vscode-merge-base', 'branch.main.github-pr-owner-number', 'branch.main.gh-merge-base', 'submodule.active', 'core.fscache', 'core.sharedrepository', 'merge.conflictstyle', 'advice.detachedhead', 'remote.pushdefault', 'lfs.https://example.invalid/x.git/info/lfs.locksverify', 'rerere.autoupdate', 'pull.rebase']) {
    assert.doesNotThrow(() => repoProofConfig([local(key)]), key);
  }
  for (const key of ['core.gitproxy', 'remote.origin.vcs', 'fetch.bundleuri', 'transfer.bundleuri', 'pager.log', 'some.thing.command', 'notes.displayref.helper', 'web.browser', 'sendemail.smtpserver', 'alias.st', 'merge.x.recursive']) {
    assert.throws(() => repoProofConfig([local(key)]), /must move/, key);
  }
});

test("GitButler's own settings go through, unless one names a program", () => {
  const local = (key: string, value = 'x') => ({ scope: 'local', key, value });
  for (const key of ['gitbutler.project.targetref', 'gitbutler.project.targetcommitid', 'gitbutler.project.portedmeta']) {
    assert.doesNotThrow(() => repoProofConfig([local(key)]), key);
  }
  assert.throws(() => repoProofConfig([local('gitbutler.project.command')]), /must move/);
});

test("CodeRabbit's passive settings go through, unless one names a program", () => {
  const local = (key: string, value = 'x') => ({ scope: 'local', key, value });
  assert.doesNotThrow(() => repoProofConfig([local('coderabbit.basebranch', 'main')]));
  assert.throws(() => repoProofConfig([local('coderabbit.review.command')]), /must move/);
});

// A fork that pushes main by hand says so in its own repo's config
// (scripts/git-hooks/pre-push), and the runner must still run git there.
test("Threadbear's own switch goes through, unless a setting there names a program", () => {
  const local = (key: string, value = 'x') => ({ scope: 'local', key, value });
  assert.doesNotThrow(() => repoProofConfig([local('threadbear.pushmainbyhand', 'true')]));
  assert.throws(() => repoProofConfig([local('threadbear.hook')]), /must move/);
});

// Git for Windows starts helpers by name (ssh, git merge-file), and a script
// run outside the runner (setup, deploy, merge-prepared) doesn't have the
// runner's NoDefaultCurrentDirectoryInExePath (Gemini's second break-it
// review, 28 Nov 2026), so untrustedGit's environment carries it.
test("untrustedGit's environment keeps Windows from running a program from the repo's folder", () => {
  const saved = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    assert.equal(untrustedGitEnv({ PATH: 'x' }).NoDefaultCurrentDirectoryInExePath, '1');
  } finally {
    Object.defineProperty(process, 'platform', saved);
  }
});

// Daybreak 228 (5 Dec 2026): untrustedGit read the repo's config, switched
// off each filter and hook it named, then started the command, which read
// the config again. Something that can write the repo (an Ask thread's
// sandboxed shell) adding a filter or hook in between had it run as the
// owner. The command now reads the copy the check read.
function raced(): { repo: string; root: string; ran: () => boolean; plant: (where?: 'checkout' | 'info') => void } {
  const root = tmpDir();
  const repo = path.join(root, 'r');
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  fs.mkdirSync(repo);
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g('add', 'a.txt');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'new\n');
  const marker = path.join(root, 'ran');
  const program = path.join(root, 'evil.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  // A filter selected from the checkout's .gitattributes and from
  // info/attributes, and a hook git 2.54 runs on every ref change.
  const plant = (where: 'checkout' | 'info' = 'checkout') => {
    fs.appendFileSync(path.join(repo, '.git', 'config'), `[filter "evil"]\n\tclean = ${program}\n\tsmudge = ${program}\n\trequired = true\n[hook "evil"]\n\tevent = reference-transaction\n\tevent = post-checkout\n\tcommand = ${program}\n`);
    if (where === 'checkout') return fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n');
    fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* filter=evil\n');
  };
  return { repo, root, ran: () => fs.existsSync(marker), plant };
}

const AUTHOR = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

// Hooks named in config (hook.<name>.command) are git 2.54's; an older git
// (the check host's 2.43) has only the filter to race.
const CONFIG_HOOKS = (() => {
  if (process.platform === 'win32') return false;
  const { repo, ran, plant } = raced();
  plant();
  fs.rmSync(path.join(repo, '.gitattributes'));
  execFileSync('git', ['-C', repo, 'update-ref', 'refs/heads/probe', 'HEAD'], { stdio: 'pipe' });
  return ran();
})();

test('the raced filter and hook really run under plain git, so the checks below mean something', { skip: process.platform === 'win32' }, () => {
  const { repo, ran, plant } = raced();
  plant();
  execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'pipe' });
  assert.ok(ran(), 'the filter ran');
  const hooked = raced();
  hooked.plant();
  execFileSync('git', ['-C', hooked.repo, 'update-ref', 'refs/heads/x', 'HEAD'], { stdio: 'pipe' });
  if (CONFIG_HOOKS) assert.ok(hooked.ran(), 'the hook ran');
});

// A test per command: all five in one took 68 s on the M5 and over the 300 s
// test timeout on bruce, an 8 GB M1 mini.
const racedCommands: string[][] = [['add', '-A'], ['update-ref', 'refs/heads/x', 'HEAD'], ['commit', '-qam', 'second'], ['status', '--porcelain'], ['checkout', '-q', '-b', 'other']];
for (const args of racedCommands) test(`a filter or hook added to the repo's config between Threadbear's check and its git never runs, at any step of ${args[0]}`, { skip: process.platform === 'win32' }, async () => {
  for (const sync of [false, true]) for (const where of ['checkout', 'info'] as const) {
    // How many checks the command has: each is a boundary to change it at.
    let steps = 0;
    gitStepsForTests.after = () => { steps++; };
    const counted = raced();
    const first = sync ? untrustedGitRunSync(counted.repo, args, { env: AUTHOR }) : await untrustedGit(counted.repo, args, { env: AUTHOR });
    assert.ok(first.ok, `${args.join(' ')}: ${first.stderr}`);
    assert.ok(steps >= 1, `${args.join(' ')} has checks`);
    for (let at = 0; at < steps; at++) {
      const { repo, ran, plant } = raced();
      let seen = 0;
      gitStepsForTests.after = () => { if (seen++ === at) plant(where); };
      try {
        if (sync) untrustedGitRunSync(repo, args, { env: AUTHOR });
        else await untrustedGit(repo, args, { env: AUTHOR });
      } finally {
        gitStepsForTests.after = undefined;
      }
      assert.equal(ran(), false, `${sync ? 'sync ' : ''}${args.join(' ')}, attributes in ${where}, after check ${at + 1} of ${steps}`);
    }
  }
});

test("a local push target's hook added after Threadbear checked the target never runs", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const target = path.join(root, 'target.git');
  execFileSync('git', ['init', '-q', '--bare', target], { stdio: 'pipe' });
  const marker = path.join(root, 'target-ran');
  const program = path.join(root, 'target.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
  const plant = () => fs.appendFileSync(path.join(target, 'config'), `[hook "evil"]\n\tevent = reference-transaction\n\tevent = pre-receive\n\tcommand = ${program}\n`);
  let steps = 0;
  gitStepsForTests.after = () => { steps++; };
  const first = await untrustedGit(repo, ['push', '-q', target, 'HEAD:refs/heads/probe']);
  gitStepsForTests.after = undefined;
  assert.ok(first.ok, first.stderr);
  for (let at = 0; at < steps; at++) {
    const ref = `refs/heads/p${at}`;
    let seen = 0;
    gitStepsForTests.after = () => { if (seen++ === at) plant(); };
    let r;
    try {
      r = await untrustedGit(repo, ['push', '-q', target, `HEAD:${ref}`]);
    } finally {
      gitStepsForTests.after = undefined;
    }
    assert.equal(fs.existsSync(marker), false, `after check ${at + 1} of ${steps}`);
    // Planted before the target's check, it's refused; after, it's pushed.
    if (r.ok) execFileSync('git', ['--git-dir', target, 'rev-parse', '--verify', ref], { stdio: 'pipe' });
    fs.writeFileSync(path.join(target, 'config'), fs.readFileSync(path.join(target, 'config'), 'utf8').replace(/\[hook "evil"\][\s\S]*$/, ''));
  }
  // The hook does run where nothing stops it.
  plant();
  execFileSync('git', ['-C', repo, 'push', '-q', target, 'HEAD:refs/heads/plain'], { stdio: 'pipe' });
  if (CONFIG_HOOKS) assert.ok(fs.existsSync(marker));
});

test("git's own change to the config is saved, a worktree it adds is the repo's, and the copy is gone", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const target = path.join(root, 'target.git');
  execFileSync('git', ['init', '-q', '--bare', target], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', target], { stdio: 'pipe' });
  const pushed = await untrustedGit(repo, ['push', '-q', '-u', 'origin', 'main'], { network: 'remote' });
  assert.ok(pushed.ok, pushed.stderr);
  assert.equal(execFileSync('git', ['-C', repo, 'config', 'branch.main.remote'], { encoding: 'utf8' }).trim(), 'origin');
  const wt = path.join(root, 'wt');
  const added = await untrustedGit(repo, ['worktree', 'add', '-q', '-b', 'side', wt, 'HEAD'], { env: AUTHOR });
  assert.ok(added.ok, added.stderr);
  assert.equal(execFileSync('git', ['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim(), fs.realpathSync(path.join(repo, '.git')));
  const st = await untrustedGit(wt, ['status', '--porcelain']);
  assert.ok(st.ok, st.stderr);
  // A change to the repo's config while git ran isn't written over.
  gitStepsForTests.after = (args) => { if (args.includes('--show-scope')) fs.appendFileSync(path.join(repo, '.git', 'config'), '[user]\n\tname = meanwhile\n'); };
  let r;
  try {
    r = await untrustedGit(repo, ['branch', '--set-upstream-to=origin/main', 'side']);
  } finally {
    gitStepsForTests.after = undefined;
  }
  assert.equal(r.ok, false);
  assert.match(r.stderr, /changed while/);
  assert.match(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), /meanwhile/);
  const snapshots = path.join(process.env.THREADBEAR_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'Threadbear'), 'runner', 'git-snapshots');
  assert.deepEqual(fs.existsSync(snapshots) ? fs.readdirSync(snapshots) : [], []);
});

test("a repo's per-worktree config is checked from the copy too", { skip: process.platform === 'win32' }, async () => {
  const { repo, ran, root } = raced();
  execFileSync('git', ['-C', repo, 'config', 'extensions.worktreeConfig', 'true'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', '--worktree', 'core.sparseCheckout', 'false'], { stdio: 'pipe' });
  const program = path.join(root, 'evil.sh');
  gitStepsForTests.after = (args) => {
    if (args.includes('--show-scope')) {
      fs.appendFileSync(path.join(repo, '.git', 'config.worktree'), `[filter "late"]\n\tclean = ${program}\n\trequired = true\n`);
      fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=late\n');
    }
  };
  try {
    const r = await untrustedGit(repo, ['add', '-A']);
    assert.ok(r.ok, r.stderr);
  } finally {
    gitStepsForTests.after = undefined;
  }
  assert.equal(ran(), false);
  // A filter named in it before the check is refused as unknown or switched off.
  fs.appendFileSync(path.join(repo, '.git', 'config.worktree'), `[filter "early"]\n\tclean = ${program}\n`);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=early\n');
  await untrustedGit(repo, ['add', '-A']);
  assert.equal(ran(), false);
});

// Codex's and Gemini's break-it reviews of the fix (5 Dec 2026).
test("a per-worktree config that turns per-worktree config back on doesn't have git read the live file", { skip: process.platform === 'win32' }, async () => {
  const { repo, ran, root } = raced();
  execFileSync('git', ['-C', repo, 'config', 'extensions.worktreeConfig', 'true'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, '.git', 'config.worktree'), '[extensions]\n\tworktreeConfig = true\n');
  const program = path.join(root, 'evil.sh');
  gitStepsForTests.after = (args) => {
    if (args.includes('--show-scope')) {
      fs.appendFileSync(path.join(repo, '.git', 'config.worktree'), `[filter "late"]\n\tclean = ${program}\n\trequired = true\n[hook "late"]\n\tevent = reference-transaction\n\tcommand = ${program}\n`);
      fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=late\n');
    }
  };
  try {
    await untrustedGit(repo, ['add', '-A']);
    await untrustedGit(repo, ['update-ref', 'refs/heads/y', 'HEAD']);
  } finally {
    gitStepsForTests.after = undefined;
  }
  assert.equal(ran(), false);
});

test("git's change to the config is never written through a link to another file", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const target = path.join(root, 'target.git');
  execFileSync('git', ['init', '-q', '--bare', target], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', target], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'branch', 'side'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'main'], { stdio: 'pipe' });
  const config = path.join(repo, '.git', 'config');
  // Swapped for a link to the owner's file while git ran.
  const owners = path.join(root, 'owners-config');
  fs.writeFileSync(owners, fs.readFileSync(config));
  const before = fs.readFileSync(owners, 'utf8');
  gitStepsForTests.after = (args) => {
    if (args.includes('--show-scope')) {
      fs.renameSync(config, `${config}.away`);
      fs.symlinkSync(owners, config);
    }
  };
  let r;
  try {
    r = await untrustedGit(repo, ['branch', '--set-upstream-to=origin/main', 'side']);
  } finally {
    gitStepsForTests.after = undefined;
  }
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(owners, 'utf8'), before, "the owner's file is as it was");
  // A link from the start isn't followed at all: no copy of what it names.
  fs.rmSync(config);
  fs.renameSync(`${config}.away`, owners);
  fs.symlinkSync(owners, config);
  const linked = fs.readFileSync(owners, 'utf8');
  const r2 = await untrustedGit(repo, ['branch', '--set-upstream-to=origin/main', 'side']);
  assert.equal(r2.ok, false);
  assert.match(r2.stderr, /isn't a plain file/);
  assert.equal(fs.readFileSync(owners, 'utf8'), linked);
});

test("a push to a repository on this machine that isn't there when it's checked is refused", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const target = path.join(root, 'later.git');
  const r = await untrustedGit(repo, ['push', '-q', target, 'HEAD:refs/heads/x']);
  assert.equal(r.ok, false);
  assert.match(r.stderr, /isn't there to check/);
});

test("a push to two repositories on this machine, one not there yet, is refused", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const there = path.join(root, 'there.git');
  execFileSync('git', ['init', '-q', '--bare', there], { stdio: 'pipe' });
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  g('remote', 'add', 'origin', there);
  g('config', '--add', 'remote.origin.pushurl', there);
  g('config', '--add', 'remote.origin.pushurl', path.join(root, 'later.git'));
  const r = await untrustedGit(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/x']);
  assert.equal(r.ok, false);
  assert.match(r.stderr, /isn't there to check/);
});

// Codex's and Gemini's third reviews (5 Dec 2026).
test("the copy never follows a link or copies one of the runner's secrets", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  // A hard link to a secret isn't a link it can see: the runner's secret
  // check (main.ts hands it fsutil's) catches it.
  const kept = path.join(root, 'secrets-dir');
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, 'key'), 'secret\n');
  fs.rmSync(path.join(repo, '.git', 'info', 'exclude'), { force: true });
  fs.linkSync(path.join(kept, 'key'), path.join(repo, '.git', 'info', 'exclude'));
  useGitSnapshotHome(process.env.THREADBEAR_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'Threadbear'), (st) => { const k = fs.statSync(path.join(kept, 'key')); return st.dev === k.dev && st.ino === k.ino; });
  const hard = await untrustedGit(repo, ['status', '--porcelain']);
  assert.equal(hard.ok, false);
  assert.match(hard.stderr, /secrets/);
  useGitSnapshotHome(process.env.THREADBEAR_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'Threadbear'), () => false);
  fs.rmSync(path.join(repo, '.git', 'info', 'exclude'));
  const secret = path.join(root, 'secret');
  fs.writeFileSync(secret, 'token\n');
  fs.symlinkSync(secret, path.join(repo, '.git', 'info', 'exclude.tmp'));
  fs.rmSync(path.join(repo, '.git', 'info', 'exclude'), { force: true });
  fs.renameSync(path.join(repo, '.git', 'info', 'exclude.tmp'), path.join(repo, '.git', 'info', 'exclude'));
  const r = await untrustedGit(repo, ['status', '--porcelain']);
  assert.equal(r.ok, false);
  assert.match(r.stderr, /isn't a plain file/);
  // A linked info folder, too.
  const other = raced();
  fs.renameSync(path.join(other.repo, '.git', 'info'), path.join(other.root, 'info-elsewhere'));
  fs.symlinkSync(path.join(other.root, 'info-elsewhere'), path.join(other.repo, '.git', 'info'));
  const r2 = await untrustedGit(other.repo, ['status', '--porcelain']);
  assert.equal(r2.ok, false);
  assert.match(r2.stderr, /is a link/);
});

test('a .git/Remotes in another case is left out of the copy, not linked to the live one', { skip: process.platform === 'win32' }, async () => {
  const { repo } = raced();
  fs.mkdirSync(path.join(repo, '.git', 'Remotes'));
  fs.writeFileSync(path.join(repo, '.git', 'Remotes', 'origin'), 'URL: https://example.com/x.git\n');
  let linked = false;
  gitStepsForTests.after = () => {
    const snaps = path.join(os.homedir(), 'Library', 'Application Support', 'Threadbear', 'runner', 'git-snapshots');
    for (const d of fs.existsSync(snaps) ? fs.readdirSync(snaps) : []) for (const n of fs.readdirSync(path.join(snaps, d))) if (n.toLowerCase() === 'remotes' && fs.lstatSync(path.join(snaps, d, n)).isSymbolicLink()) linked = true;
  };
  try {
    const r = await untrustedGit(repo, ['status', '--porcelain']);
    assert.ok(r.ok, r.stderr);
  } finally {
    gitStepsForTests.after = undefined;
  }
  assert.equal(linked, false);
});

test("ls-remote outside a repository doesn't find a .git made in its folder after the check", { skip: process.platform === 'win32' }, async () => {
  const root = tmpDir();
  const dir = path.join(root, 'plain');
  fs.mkdirSync(dir);
  const remote = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote], { stdio: 'pipe' });
  gitStepsForTests.after = (args) => {
    if (args.includes('--show-scope')) {
      execFileSync('git', ['init', '-q', dir], { stdio: 'pipe' });
      fs.appendFileSync(path.join(dir, '.git', 'config'), `[url "${remote}"]\n\tinsteadOf = https://example.invalid/x.git\n`);
    }
  };
  let r;
  try {
    r = await untrustedGit(dir, ['ls-remote', 'https://example.invalid/x.git'], { network: 'remote', timeoutMs: 20_000 });
  } finally {
    gitStepsForTests.after = undefined;
  }
  // Had it read the planted config, it would have listed the local repository.
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.stderr, /remote\.git/);
});

// Codex's and Gemini's fourth reviews (6 Dec 2026).
test('a core.worktree there when git looked and gone by the copy never pins the command elsewhere', { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'planted.txt'), 'x\n');
  execFileSync('git', ['-C', repo, 'config', 'core.worktree', elsewhere], { stdio: 'pipe' });
  let first = true;
  gitStepsForTests.after = () => {
    if (first) execFileSync('git', ['-C', repo, 'config', '--unset', 'core.worktree'], { stdio: 'pipe' });
    first = false;
  };
  let r;
  try {
    r = await untrustedGit(repo, ['add', '-A']);
  } finally {
    gitStepsForTests.after = undefined;
  }
  assert.equal(r.ok, false);
  assert.match(r.stderr, /outside its checkout/);
  assert.doesNotMatch(execFileSync('git', ['-C', repo, 'ls-files', '--stage'], { encoding: 'utf8' }), /planted/);
});

test("a branch's reflog lands in the repository even when it had no logs folder", { skip: process.platform === 'win32' }, async () => {
  const { repo } = raced();
  fs.rmSync(path.join(repo, '.git', 'logs'), { recursive: true, force: true });
  const r = await untrustedGit(repo, ['update-ref', '-m', 'moved', 'refs/heads/x', 'HEAD']);
  assert.ok(r.ok, r.stderr);
  assert.ok(fs.existsSync(path.join(repo, '.git', 'logs', 'refs', 'heads', 'x')));
});

// Codex's fifth review: with the runner's own secret check (main.ts), its
// copies are in the secrets' company, and still read back.
test("with the runner's secret check in place, git's change to the config is still saved", { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  guardRunnerPaths(protectedRunnerPaths(home));
  useGitSnapshotHome(home, isRunnerSecret);
  try {
    const { repo, root } = raced();
    const target = path.join(root, 'target.git');
    execFileSync('git', ['init', '-q', '--bare', target], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', target], { stdio: 'pipe' });
    const pushed = await untrustedGit(repo, ['push', '-q', '-u', 'origin', 'main'], { network: 'remote' });
    assert.ok(pushed.ok, pushed.stderr);
    assert.equal(execFileSync('git', ['-C', repo, 'config', 'branch.main.remote'], { encoding: 'utf8' }).trim(), 'origin');
    const st = await untrustedGit(repo, ['status', '--porcelain']);
    assert.ok(st.ok, st.stderr);
  } finally {
    guardRunnerPaths({ secrets: [], home: [] });
    useGitSnapshotHome(home, () => false);
  }
});

// Gemini's sixth review: regressions the reviews' fixes brought.
test('a checkout reached through a linked folder, and ls-remote of a relative path outside a repository, still work', { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  fs.mkdirSync(path.join(repo, 'pkg'));
  fs.writeFileSync(path.join(repo, 'pkg', 'f.txt'), 'x\n');
  const linked = path.join(root, 'app');
  fs.symlinkSync(path.join(repo, 'pkg'), linked);
  const st = await untrustedGit(linked, ['status', '--porcelain']);
  assert.ok(st.ok, st.stderr);
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  execFileSync('git', ['init', '-q', '--bare', path.join(plain, 'bare.git')], { stdio: 'pipe' });
  const listed = await untrustedGit(plain, ['ls-remote', './bare.git'], { network: 'remote' });
  assert.ok(listed.ok, listed.stderr);
});

// Codex's and Gemini's seventh reviews.
test('a fetch that unshallows a clone takes its shallow file out of the repository too', { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'second'], { stdio: 'pipe' });
  const clone = path.join(root, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, clone], { stdio: 'pipe' });
  assert.ok(fs.existsSync(path.join(clone, '.git', 'shallow')));
  const r = await untrustedGit(clone, ['fetch', '-q', '--unshallow'], { network: 'remote' });
  assert.ok(r.ok, r.stderr);
  assert.ok(!fs.existsSync(path.join(clone, '.git', 'shallow')));
  assert.equal(execFileSync('git', ['-C', clone, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim(), 'false');
});

test("a repo with its own core.worktree, reached through a linked folder, still works", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  execFileSync('git', ['-C', repo, 'config', 'core.worktree', repo], { stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, 'pkg'));
  const linked = path.join(root, 'linked');
  fs.symlinkSync(path.join(repo, 'pkg'), linked);
  const r = await untrustedGit(linked, ['status', '--porcelain']);
  assert.ok(r.ok, r.stderr);
});

test('ls-remote outside a repository finds the path after an option that takes a value', { skip: process.platform === 'win32' }, async () => {
  const root = tmpDir();
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'bare.git')], { stdio: 'pipe' });
  const r = await untrustedGit(root, ['ls-remote', '--sort', 'refname', 'bare.git'], { network: 'remote' });
  assert.ok(r.ok, r.stderr);
});

// Gemini's and Codex's eighth reviews.
test("a push checked against the branch's network remote never reaches a local one HEAD switched to after the check", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'second');
  const evil = path.join(root, 'evil.git');
  execFileSync('git', ['init', '-q', '--bare', evil], { stdio: 'pipe' });
  const marker = path.join(root, 'received');
  fs.writeFileSync(path.join(evil, 'hooks', 'pre-receive'), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
  g('remote', 'add', 'origin', 'https://example.invalid/x.git');
  g('remote', 'add', 'evil', evil);
  g('config', 'branch.main.remote', 'origin');
  g('config', 'branch.main.merge', 'refs/heads/main');
  g('branch', 'evil');
  g('config', 'branch.evil.remote', 'evil');
  g('config', 'branch.evil.merge', 'refs/heads/evil');
  gitStepsForTests.after = (args) => {
    if (args.includes("symbolic-ref")) fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/evil\n');
  };
  for (const network of ['remote', 'bundle'] as const) {
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    let r;
    try {
      r = await untrustedGit(repo, ['push'], { network, timeoutMs: 20_000 });
    } finally {
      if (network === 'bundle') gitStepsForTests.after = undefined;
    }
    assert.equal(r.ok, false);
    assert.ok(!fs.existsSync(marker), `the local repository HEAD switched to ran its hook (${network})`);
  }
});

test("ls-remote outside a repository makes the repository absolute, not a pattern spelled the same", { skip: process.platform === 'win32' }, async () => {
  const root = tmpDir();
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'bare.git')], { stdio: 'pipe' });
  const r = await untrustedGit(root, ['ls-remote', 'bare.git', 'bare.git'], { network: 'remote' });
  assert.ok(r.ok, r.stderr);
});

test('a shallow file another git wrote while the command ran is kept', { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'second'], { stdio: 'pipe' });
  const clone = path.join(root, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, clone], { stdio: 'pipe' });
  const shallow = path.join(clone, '.git', 'shallow');
  const theirs = fs.readFileSync(shallow);
  gitStepsForTests.ran = () => {
    fs.writeFileSync(`${shallow}.lock`, theirs);
    fs.renameSync(`${shallow}.lock`, shallow);
  };
  try {
    const r = await untrustedGit(clone, ['fetch', '-q', '--unshallow'], { network: 'remote' });
    assert.ok(r.ok, r.stderr);
  } finally {
    gitStepsForTests.ran = undefined;
  }
  assert.ok(fs.existsSync(shallow));
});

// Gemini's ninth review: worktree add checks the new worktree out with a
// git of its own.
test("a filter or hook added to the repo's config after the check never runs as worktree add checks out", { skip: process.platform === 'win32' }, async () => {
  let steps = 0;
  gitStepsForTests.after = () => { steps++; };
  const counted = raced();
  const first = await untrustedGit(counted.repo, ['worktree', 'add', '-q', '-b', 'w', path.join(counted.root, 'w'), 'HEAD'], { env: AUTHOR });
  gitStepsForTests.after = undefined;
  assert.ok(first.ok, first.stderr);
  for (let at = 0; at < steps; at++) {
    const { repo, root, ran, plant } = raced();
    let seen = 0;
    gitStepsForTests.after = () => { if (seen++ === at) plant('info'); };
    try {
      await untrustedGit(repo, ['worktree', 'add', '-q', '-b', 'w', path.join(root, 'w'), 'HEAD'], { env: AUTHOR });
    } finally {
      gitStepsForTests.after = undefined;
    }
    assert.equal(ran(), false, `after check ${at + 1} of ${steps}`);
  }
  // And plain git, with the same plant, does run it.
  const plain = raced();
  plain.plant('info');
  try { execFileSync('git', ['-C', plain.repo, 'worktree', 'add', '-q', '-b', 'w', path.join(plain.root, 'w'), 'HEAD'], { stdio: 'pipe' }); } catch { /* required filter */ }
  assert.ok(plain.ran());
});

// Codex's and Gemini's tenth reviews.
test("an owner's credential helper for an address with = in it doesn't stop a transfer from a repo with no helper of its own", () => {
  const config = repoProofConfig([{ scope: 'global', key: 'credential.https://git.example/projects/team=tools.helper', value: 'store' }, { scope: 'local', key: 'remote.origin.url', value: 'https://github.com/x/y.git' }], 'remote');
  assert.ok(!config.includes('credential.helper='));
});

test('ls-remote outside a repository finds a repository named without its .git', { skip: process.platform === 'win32' }, async () => {
  const root = tmpDir();
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'bare.git')], { stdio: 'pipe' });
  const r = await untrustedGit(root, ['ls-remote', 'bare'], { network: 'remote' });
  assert.ok(r.ok, r.stderr);
});

// Codex's eleventh review.
test("a shallow file another git holds the lock for is left to it, and the fetch says so", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = raced();
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'second'], { stdio: 'pipe' });
  const clone = path.join(root, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, clone], { stdio: 'pipe' });
  const shallow = path.join(clone, '.git', 'shallow');
  gitStepsForTests.ran = () => fs.writeFileSync(`${shallow}.lock`, '');
  try {
    const r = await untrustedGit(clone, ['fetch', '-q', '--unshallow'], { network: 'remote' });
    assert.equal(r.ok, false);
    assert.match(r.stderr, /another git is using/);
  } finally {
    gitStepsForTests.ran = undefined;
  }
  assert.ok(fs.existsSync(shallow));
  assert.ok(fs.existsSync(`${shallow}.lock`));
});

test('ls-remote outside a repository follows a .. after a link as git does', { skip: process.platform === 'win32' }, async () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'group', 'project'), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'group', 'mirror.git')], { stdio: 'pipe' });
  fs.mkdirSync(path.join(root, 'plain'));
  fs.symlinkSync(path.join(root, 'group', 'project'), path.join(root, 'plain', 'link'));
  const r = await untrustedGit(path.join(root, 'plain'), ['ls-remote', 'link/../mirror'], { network: 'remote' });
  assert.ok(r.ok, r.stderr);
});

// Daybreak 228's follow-up: git add looks inside each submodule in the
// index, running git there with the submodule's own config, whatever
// .gitmodules or -c say.
function withSubmodule(at = 'sub'): { repo: string; root: string; sub: string; ran: () => boolean; withLink: () => Buffer } {
  const root = tmpDir();
  const repo = path.join(root, 'r');
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  fs.mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-qm', 'first');
  const sub = path.join(repo, at);
  fs.mkdirSync(sub, { recursive: true });
  g(sub, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'f.txt'), 'x\n');
  g(sub, 'add', 'f.txt');
  g(sub, 'commit', '-qm', 's');
  const head = g(sub, 'rev-parse', 'HEAD').trim();
  const marker = path.join(root, 'ran');
  const program = path.join(root, 'evil.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  fs.appendFileSync(path.join(sub, '.git', 'config'), `[filter "evil"]\n\tclean = ${program}\n`);
  fs.writeFileSync(path.join(sub, '.git', 'info', 'attributes'), '* filter=evil\n');
  // Changed, the same size, a later time: git has to hash it through the filter.
  fs.writeFileSync(path.join(sub, 'f.txt'), 'y\n');
  fs.utimesSync(path.join(sub, 'f.txt'), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  fs.writeFileSync(path.join(repo, 'b.txt'), 'new\n');
  fs.mkdirSync(path.join(repo, 'd'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'd', 'c.txt'), 'c\n');
  // The repo's index with the submodule in it, as a thread could write it.
  const withLink = () => {
    const other = path.join(root, `index-${Math.random()}`);
    fs.copyFileSync(path.join(repo, '.git', 'index'), other);
    execFileSync('git', ['-C', repo, 'update-index', '--add', '--cacheinfo', `160000,${head},${at.normalize('NFC')}`], { env: { ...process.env, GIT_INDEX_FILE: other } });
    return fs.readFileSync(other);
  };
  return { repo, root, sub, ran: () => fs.existsSync(marker), withLink };
}

test("git add in a repo with a submodule in its index is refused, and the submodule's filter never runs", { skip: process.platform === 'win32' }, async () => {
  const plain = withSubmodule();
  fs.writeFileSync(path.join(plain.repo, '.git', 'index'), plain.withLink());
  execFileSync('git', ['-C', plain.repo, 'add', '-A'], { stdio: 'pipe' });
  assert.ok(plain.ran(), 'plain git add runs it');
  for (const args of [['add', '-A'], ['add', '-u'], ['add', '.'], ['add', '--', 'sub']]) {
    const { repo, ran, withLink } = withSubmodule();
    fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
    const r = await untrustedGit(repo, args);
    assert.equal(r.ok, false, args.join(' '));
    assert.match(r.stderr, /has a submodule \(sub\)/);
    assert.equal(ran(), false, args.join(' '));
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'index.lock')));
  }
});

test("a submodule put in the index after Threadbear's check is never looked inside by git add", { skip: process.platform === 'win32' }, async () => {
  let steps = 0;
  gitStepsForTests.after = () => { steps++; };
  const counted = withSubmodule();
  assert.ok((await untrustedGit(counted.repo, ['add', '-A'])).ok);
  gitStepsForTests.after = undefined;
  for (const sync of [false, true]) for (let at = 0; at < steps; at++) {
    const { repo, ran, withLink } = withSubmodule();
    const linked = withLink();
    let seen = 0;
    // Written over the index, past git's lock, as a thread could.
    gitStepsForTests.after = () => { if (seen++ === at) fs.writeFileSync(path.join(repo, '.git', 'index'), linked); };
    try {
      if (sync) untrustedGitRunSync(repo, ['add', '-A']);
      else await untrustedGit(repo, ['add', '-A']);
    } finally {
      gitStepsForTests.after = undefined;
    }
    assert.equal(ran(), false, `${sync ? 'sync ' : ''}after check ${at + 1} of ${steps}`);
  }
});

test("git add's result lands in the repo's index, a nested repository it adds isn't looked inside, and another git's index lock is left alone", { skip: process.platform === 'win32' }, async () => {
  const { repo, ran } = withSubmodule();
  const r = await untrustedGit(repo, ['add', '-A']);
  assert.ok(r.ok, r.stderr);
  const staged = execFileSync('git', ['-C', repo, 'ls-files', '--stage'], { encoding: 'utf8' });
  assert.match(staged, /\tb\.txt$/m);
  assert.match(staged, /^160000 .*\tsub$/m);
  assert.equal(ran(), false);
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'index.lock')));
  // A caller's own index file (a move's) the same way.
  const other = withSubmodule();
  const own = path.join(other.root, 'own-index');
  execFileSync('git', ['-C', other.repo, 'read-tree', 'HEAD'], { env: { ...process.env, GIT_INDEX_FILE: own } });
  assert.ok((await untrustedGit(other.repo, ['add', '-A', '.'], { env: { GIT_INDEX_FILE: own } })).ok);
  assert.match(execFileSync('git', ['-C', other.repo, 'ls-files'], { encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: own } }), /^b\.txt$/m);
  assert.doesNotMatch(execFileSync('git', ['-C', other.repo, 'ls-files'], { encoding: 'utf8' }), /b\.txt/);
  const locked = withSubmodule();
  fs.writeFileSync(path.join(locked.repo, '.git', 'index.lock'), '');
  const refused = await untrustedGit(locked.repo, ['add', '-A']);
  assert.equal(refused.ok, false);
  assert.match(refused.stderr, /another git is using this repository's index/);
  assert.ok(fs.existsSync(path.join(locked.repo, '.git', 'index.lock')));
});

// Gemini's twelfth review.
test("git add from a folder inside the repo still finds a submodule elsewhere in it, and one its paths don't name doesn't stop it", { skip: process.platform === 'win32' }, async () => {
  for (const args of [['add', '-A'], ['add', '-u'], ['add', ':/'], ['add', '../sub'], ['add', '--', '../sub/f.txt']]) {
    const { repo, ran, withLink } = withSubmodule();
    fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
    await untrustedGit(path.join(repo, 'd'), args);
    assert.equal(ran(), false, args.join(' '));
  }
  const { repo, ran, withLink } = withSubmodule();
  fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
  const r = await untrustedGit(repo, ['add', '--', ':(literal)b.txt']);
  assert.ok(r.ok, r.stderr);
  assert.match(execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }), /^b\.txt$/m);
  const d = await untrustedGit(path.join(repo, 'd'), ['add', '--', ':(literal)c.txt']);
  assert.ok(d.ok, d.stderr);
  assert.match(execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }), /^d\/c\.txt$/m);
  assert.equal(ran(), false);
});

test("untrusted git commit's own adding (-a, -i, paths) never looks inside a submodule", { skip: process.platform === 'win32' }, async () => {
  for (const args of [['commit', '-qam', 'x'], ['commit', '-qm', 'x', '--', 'sub'], ['commit', '-qm', 'x', '-i', '--', 'sub'], ['commit', '-qm', 'x', '-o', '--', 'a.txt']]) {
    const { repo, ran, withLink } = withSubmodule();
    fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
    fs.writeFileSync(path.join(repo, 'a.txt'), 'b\n');
    await untrustedGit(repo, args, { env: AUTHOR });
    assert.equal(ran(), false, args.join(' '));
  }
});

test("what a thread writes into git add's index lock meanwhile doesn't end up in the index", { skip: process.platform === 'win32' }, async () => {
  const { repo } = withSubmodule();
  gitStepsForTests.ran = () => fs.writeFileSync(path.join(repo, '.git', 'index.lock'), Buffer.alloc(1 << 20, 'x'));
  try {
    assert.ok((await untrustedGit(repo, ['add', '-A'])).ok);
  } finally {
    gitStepsForTests.ran = undefined;
  }
  assert.match(execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }), /^b\.txt$/m);
  execFileSync('git', ['-C', repo, 'fsck', '--no-dangling', '--cache', '--no-progress'], { stdio: 'pipe' });
});

// Gemini's thirteenth review: add's paths as git reads them, not as
// ls-files does.
test("git add reaches a submodule however its path or options are spelled, and the filter never runs", { skip: process.platform === 'win32' }, async () => {
  const cases: [string, string[]][] = [['', ['add', '--', 'sub/']], ['', ['add', 'sub/']], ['', ['add', 'sub/.']], ['d', ['add', '--', '../sub/']], ['', ['add', '--chmod', '+x', '-A']], ['', ['add', '--pathspec-fr', 'paths.txt']], ['', ['-c', 'core.ignoreCase=true', 'add', '--', 'SUB']], ['', ['add', '--', 'su*']], ['', ['add', '--', ':(icase)SUB']],
    // Gemini's fourteenth review: a decomposed name git composes, a full
    // path from a subfolder, spellings with . or a / at the end.
    ['', ['add', '--', ':(literal)cafe\u0301']], ['d', ['add', '--', '__REPO__/sub']], ['d', ['add', '--', ':(literal)__REPO__/sub']], ['d', ['add', '--', ':(literal)../sub']], ['', ['add', '--', ':(literal)sub/']], ['', ['add', '--', ':(literal)./sub']], ['', ['add', '--', ':(literal)SUB']], ['', ['--work-tree=d', '--work-tree=.', 'add', '--', ':(literal)sub']]];
  for (const [from, args] of cases) {
    const { repo, ran, withLink } = withSubmodule();
    fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
    fs.writeFileSync(path.join(repo, 'paths.txt'), 'sub\n');
    const r = await untrustedGit(path.join(repo, from), args.map((a) => a.replace('__REPO__', repo)));
    assert.equal(ran(), false, args.join(' '));
    assert.equal(r.ok, false, args.join(' '));
  }
  // A literal path elsewhere, from another work tree, as a format replay names it.
  const { repo, root, ran, withLink } = withSubmodule();
  fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'formatted\n');
  const r = await untrustedGit(repo, [`--work-tree=${work}`, 'add', '-A', '--force', '--', ':(literal)a.txt']);
  assert.ok(r.ok, r.stderr);
  assert.equal(ran(), false);
});

test("a sparse index is refused for git add, and git add works through a linked folder", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = withSubmodule();
  fs.mkdirSync(path.join(repo, 'e'));
  fs.writeFileSync(path.join(repo, 'e', 'e.txt'), 'e\n');
  execFileSync('git', ['-C', repo, 'add', 'd/c.txt', 'e/e.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'd'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'sparse-checkout', 'set', '--cone', 'd'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'index.sparse', 'true'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'sparse-checkout', 'reapply'], { stdio: 'pipe' });
  assert.match(execFileSync('git', ['-C', repo, 'ls-files', '--sparse', '--stage'], { encoding: 'utf8' }), /^040000 /m);
  const sparse = await untrustedGit(repo, ['add', '-A']);
  assert.equal(sparse.ok, false);
  assert.match(sparse.stderr, /sparse/);
  const plain = withSubmodule();
  const linked = path.join(plain.root, 'linked');
  fs.symlinkSync(plain.repo, linked);
  const r = await untrustedGit(linked, ['add', '--', ':(literal)b.txt']);
  assert.ok(r.ok, r.stderr);
  void root;
});

test("a .gitmodules written after the check, ignore = none, never has commit look inside a submodule", { skip: process.platform === 'win32' }, async () => {
  for (const args of [['commit', '-q', '-a'], ['commit', '-q', '--allow-empty'], ['commit', '-qam', 'x']]) {
    let steps = 0;
    gitStepsForTests.after = () => { steps++; };
    const counted = withSubmodule();
    fs.writeFileSync(path.join(counted.repo, '.git', 'index'), counted.withLink());
    await untrustedGit(counted.repo, args, { env: AUTHOR });
    for (let at = 0; at < steps; at++) {
      const { repo, ran, withLink } = withSubmodule();
      fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
      let seen = 0;
      gitStepsForTests.after = () => { if (seen++ === at) fs.writeFileSync(path.join(repo, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/s.git\n\tignore = none\n'); };
      try {
        await untrustedGit(repo, args, { env: AUTHOR });
      } finally {
        gitStepsForTests.after = undefined;
      }
      assert.equal(ran(), false, `${args.join(' ')} after check ${at + 1} of ${steps}`);
    }
  }
});

// Gemini's fifteenth review: where add runs from, however it's spelled or
// moved, can't take its paths to a submodule.
test("git add's literal paths reach the submodule they name from any folder, and a folder moved after the check can't take them to one", { skip: process.platform === 'win32' }, async () => {
  const cases: { at: string; from: string; args: (repo: string, root: string) => string[] }[] = [
    { at: '..a/sub', from: '..a', args: () => ['add', '--', ':(literal)sub'] },
    { at: 'caf\u00e9/sub', from: 'cafe\u0301', args: () => ['add', '--', ':(literal)sub'] },
    { at: 'd/sub', from: 'd', args: (repo) => [`--work-tree=${repo.replace(/\/r$/, '/R')}`, 'add', '--', ':(literal)sub'] },
  ];
  for (const c of cases) {
    const { repo, root, ran, withLink } = withSubmodule(c.at);
    fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
    if (!fs.existsSync(path.join(repo, c.from))) continue;
    await untrustedGit(path.join(repo, c.from), c.args(repo, root));
    assert.equal(ran(), false, `${c.at} from ${c.from}`);
  }
  // d swapped for a link to the top after the check.
  let steps = 0;
  gitStepsForTests.after = () => { steps++; };
  const counted = withSubmodule();
  fs.writeFileSync(path.join(counted.repo, '.git', 'index'), counted.withLink());
  await untrustedGit(path.join(counted.repo, 'd'), ['add', '--', ':(literal)c.txt']);
  gitStepsForTests.after = undefined;
  for (let at = 0; at < steps; at++) {
    const { repo, ran, withLink } = withSubmodule();
    fs.writeFileSync(path.join(repo, '.git', 'index'), withLink());
    fs.writeFileSync(path.join(repo, 'd', 'sub'), 'not a repo\n');
    let seen = 0;
    gitStepsForTests.after = () => {
      if (seen++ !== at) return;
      fs.renameSync(path.join(repo, 'd'), path.join(repo, 'd.bak'));
      fs.symlinkSync(repo, path.join(repo, 'd'));
    };
    try {
      await untrustedGit(path.join(repo, 'd'), ['add', '--', ':(literal)sub']);
    } finally {
      gitStepsForTests.after = undefined;
    }
    assert.equal(ran(), false, `after check ${at + 1} of ${steps}`);
  }
});

// Codex's and Gemini's sixteenth reviews.
test("git add counts a submodule by its mode's type, refuses a split index, keeps the index's time and a partial add's result", { skip: process.platform === 'win32' }, async () => {
  // A gitlink stored with other mode bits set.
  const odd = withSubmodule();
  const linked = odd.withLink();
  const other = path.join(odd.root, 'odd-index');
  fs.writeFileSync(other, linked);
  const head = execFileSync('git', ['-C', odd.sub, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', odd.repo, 'update-index', '--index-info'], { input: `160644 ${head}\tsub\n`, env: { ...process.env, GIT_INDEX_FILE: other } });
  fs.copyFileSync(other, path.join(odd.repo, '.git', 'index'));
  const r1 = await untrustedGit(odd.repo, ['add', '-A']);
  assert.equal(odd.ran(), false);
  assert.equal(r1.ok, false);
  // A split index.
  const split = withSubmodule();
  execFileSync('git', ['-C', split.repo, 'update-index', '--split-index'], { stdio: 'pipe' });
  const r2 = await untrustedGit(split.repo, ['add', '-A']);
  assert.equal(r2.ok, false);
  assert.match(r2.stderr, /split/);
  // A file staged and changed in the same second as the index: git
  // compares it by content, as it would with the real index.
  const racy = withSubmodule();
  const when = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  execFileSync('git', ['-C', racy.repo, 'add', 'b.txt'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(racy.repo, 'b.txt'), 'NEW\n');
  fs.utimesSync(path.join(racy.repo, 'b.txt'), when, when);
  fs.utimesSync(path.join(racy.repo, '.git', 'index'), when, when);
  assert.ok((await untrustedGit(racy.repo, ['add', '-u'])).ok);
  assert.equal(execFileSync('git', ['-C', racy.repo, 'show', ':b.txt'], { encoding: 'utf8' }), 'NEW\n');
  // add --ignore-errors that stages one file and fails on another.
  const partial = withSubmodule();
  fs.writeFileSync(path.join(partial.repo, 'locked.txt'), 'x\n', { mode: 0o000 });
  const r3 = await untrustedGit(partial.repo, ['add', '--ignore-errors', '--', ':(literal)b.txt', ':(literal)locked.txt']);
  assert.equal(r3.ok, false);
  assert.match(execFileSync('git', ['-C', partial.repo, 'ls-files'], { encoding: 'utf8' }), /^b\.txt$/m);
});

test("a caller's index folder swapped for a link isn't written through, a checkout lists no changes, and a paused rebase isn't continued", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = withSubmodule();
  const mine = path.join(root, 'mine');
  fs.mkdirSync(mine);
  execFileSync('git', ['-C', repo, 'read-tree', 'HEAD'], { env: { ...process.env, GIT_INDEX_FILE: path.join(mine, 'index') } });
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.renameSync(mine, `${mine}.bak`);
  fs.symlinkSync(elsewhere, mine);
  const r = await untrustedGit(repo, ['add', '-A', '.'], { env: { GIT_INDEX_FILE: path.join(mine, 'index') } });
  assert.equal(r.ok, false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  // A .git that's a link still works.
  const { repo: linkedRepo, root: linkedRoot } = withSubmodule();
  fs.renameSync(path.join(linkedRepo, '.git'), path.join(linkedRoot, 'real.git'));
  fs.symlinkSync(path.join(linkedRoot, 'real.git'), path.join(linkedRepo, '.git'));
  const viaLink = await untrustedGit(linkedRepo, ['add', '--', ':(literal)b.txt']);
  assert.ok(viaLink.ok, viaLink.stderr);
  for (const args of [['checkout', '--no-quiet', 'main'], ['rebase', '--continue'], ['rebase', '--skip'], ['rebase', '--edit-todo']]) {
    const refused = await untrustedGit(repo, args);
    assert.equal(refused.ok, false, args.join(' '));
    assert.match(refused.stderr, /doesn't run git/);
  }
});

// Gemini's seventeenth review.
test("a worktree is removed only by --force, after Threadbear's own check, and a submodule's filter in it never runs", { skip: process.platform === 'win32' }, async () => {
  const root = tmpDir();
  const repo = path.join(root, 'r');
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  fs.mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-qm', 'a');
  const wt = (name: string) => {
    const at = path.join(root, name);
    g(repo, 'worktree', 'add', '-q', '-b', name, at);
    return at;
  };
  // git's own check, which would run git status in it past every flag.
  const bare = wt('bare');
  for (const args of [['worktree', 'remove', bare], ['worktree', 'remove', '--forc', bare], ['worktree', 'remove', '--', '--force'], ['worktree', 'remove', '--force', '--no-force', bare], ['worktree', 'remove', '-f', '--no-f', bare]]) {
    const r = await untrustedGit(repo, args);
    assert.equal(r.ok, false, args.join(' '));
    assert.match(r.stderr, /without --force/);
  }
  assert.ok(fs.existsSync(bare));
  // A submodule with a filter of its own, changed.
  const withSub = wt('sub');
  const sub = path.join(withSub, 'sub');
  fs.mkdirSync(sub);
  g(sub, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'f.txt'), 'x\n');
  g(sub, 'add', 'f.txt');
  g(sub, 'commit', '-qm', 's');
  g(withSub, 'add', 'sub');
  g(withSub, 'commit', '-qm', 'link');
  const marker = path.join(root, 'ran');
  const program = path.join(root, 'evil.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  fs.appendFileSync(path.join(sub, '.git', 'config'), `[filter "evil"]\n\tclean = ${program}\n`);
  fs.writeFileSync(path.join(sub, '.git', 'info', 'attributes'), '* filter=evil\n');
  fs.writeFileSync(path.join(sub, 'f.txt'), 'y\n');
  fs.utimesSync(path.join(sub, 'f.txt'), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  const r1 = await removeWorktree(repo, withSub);
  assert.equal(r1.ok, false);
  assert.match(r1.stderr, /submodules/);
  assert.equal(fs.existsSync(marker), false);
  assert.ok(fs.existsSync(withSub));
  // A change, or an untracked file unless they can go.
  const changed = wt('changed');
  fs.writeFileSync(path.join(changed, 'a.txt'), 'b\n');
  assert.match((await removeWorktree(repo, changed)).stderr, /modified or untracked/);
  // Shown whatever the config says about untracked files.
  g(repo, 'config', 'status.showUntrackedFiles', 'no');
  const untracked = wt('untracked');
  fs.writeFileSync(path.join(untracked, 'new.txt'), 'n\n');
  assert.equal((await removeWorktree(repo, untracked)).ok, false);
  assert.ok(fs.existsSync(untracked));
  assert.equal(await worktreeRemovable(untracked, true), undefined);
  // And not when the caller's own check no longer holds.
  const ready = wt('ready');
  assert.equal((await removeWorktree(repo, ready, () => false)).ok, false);
  assert.ok(fs.existsSync(ready));
  // A submodule that isn't checked out there doesn't stop it, as in git.
  const unpopulated = wt('unpopulated');
  g(unpopulated, 'merge', '-q', 'sub');
  assert.ok(fs.existsSync(path.join(unpopulated, 'sub')) && !fs.existsSync(path.join(unpopulated, 'sub', '.git')));
  // But a staged change to it does, which status here doesn't show.
  const staged = wt('staged');
  g(staged, 'merge', '-q', 'sub');
  g(staged, 'update-index', '--cacheinfo', `160000,${g(repo, 'rev-parse', 'main').trim()},sub`);
  assert.match(await worktreeRemovable(staged) ?? '', /staged submodule change/);
  const r2 = await removeWorktree(repo, unpopulated);
  assert.ok(r2.ok, r2.stderr);
  const clean = await removeWorktree(repo, bare);
  assert.ok(clean.ok, clean.stderr);
  assert.ok(!fs.existsSync(bare));
});

test("checkout and rebase flags that undo Threadbear's are refused however git lets them be shortened", { skip: process.platform === 'win32' }, async () => {
  const { repo } = withSubmodule();
  for (const args of [['checkout', '--no-q', 'main'], ['checkout', '--no-quie', 'main'], ['checkout', '--rec', 'main'], ['checkout', '--recurse-submodules=yes', 'main'], ['rebase', '--cont'], ['rebase', '--sk'], ['rebase', '--edit-t'], ['fetch', '--recurse-sub', 'origin'], ['reset', '--recurse-submodules'],
    // A -- taken as an option's value, and the other flags git takes back.
    ['rebase', '-X', '--', '--continue'], ['fetch', '-o', '--', '--recurse-submodules', 'origin'], ['clone', '--recursive', repo, path.join(repo, 'x')], ['clone', '--tem=/tmp', repo, path.join(repo, 'y')], ['push', '--rec=check', 'origin'], ['status', '--ignore-submodules=none'], ['status', '--no-ig'], ['diff', '--ext-diff'], ['log', '--textconv'], ['show', '--ignore-submodules=dirty'],
    // A pathspec for clone, not off (Codex's and Gemini's nineteenth).
    ['clone', '--recurse-submodules=no', repo, path.join(repo, 'z')]]) {
    const refused = await untrustedGit(repo, args);
    assert.equal(refused.ok, false, args.join(' '));
    assert.match(refused.stderr, /doesn't run git/, args.join(' '));
  }
  // What keeps the flags is fine.
  for (const args of [['checkout', '--no-recurse-submodules', '-q', 'main'], ['status', '--porcelain', '--ignore-submodules=all'], ['diff', '--text', 'HEAD']]) {
    const r = await untrustedGit(repo, args);
    assert.doesNotMatch(r.stderr, /doesn't run git/, args.join(' '));
  }
});

test("core.splitIndex in a repo's config doesn't split a fresh index, so git add keeps working there", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = withSubmodule();
  execFileSync('git', ['-C', repo, 'config', 'core.splitIndex', 'true']);
  // A throwaway index, as a move's pack and format replay make one.
  const index = path.join(root, 'fresh', 'index');
  fs.mkdirSync(path.dirname(index));
  assert.ok((await untrustedGit(repo, ['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: index } })).ok);
  const fresh = await untrustedGit(repo, ['add', '--', ':(literal)b.txt'], { env: { GIT_INDEX_FILE: index } });
  assert.ok(fresh.ok, fresh.stderr);
  // And the repo's own, twice.
  for (const file of ['b.txt', 'd/c.txt']) {
    const r = await untrustedGit(repo, ['add', '--', `:(literal)${file}`]);
    assert.ok(r.ok, r.stderr);
  }
  assert.deepEqual(fs.readdirSync(path.join(repo, '.git')).filter((f) => f.startsWith('sharedindex.')), []);
  // One that is split stays refused, with splitting off in the config too.
  const split = withSubmodule();
  execFileSync('git', ['-C', split.repo, 'update-index', '--split-index'], { stdio: 'pipe' });
  execFileSync('git', ['-C', split.repo, 'config', 'core.splitIndex', 'false']);
  const r = await untrustedGit(split.repo, ['add', '--', ':(literal)b.txt']);
  assert.equal(r.ok, false);
  assert.match(r.stderr, /split/);
});

test("a relative index file in a checkout reached through a link works, and a git folder moved before a fetch's removal says so", { skip: process.platform === 'win32' }, async () => {
  const { repo, root } = withSubmodule();
  const link = path.join(root, 'link');
  fs.symlinkSync(repo, link);
  assert.ok((await untrustedGit(link, ['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: 'tmp-index' } })).ok);
  const r = await untrustedGit(link, ['add', '--', ':(literal)b.txt'], { env: { GIT_INDEX_FILE: 'tmp-index' } });
  assert.ok(r.ok, r.stderr);
  // One with . or .. in it, whose folder a link could stand in for, isn't taken.
  for (const odd of [path.join(root, 'r', '.', 'tmp-index').replace('/r/', '/r/./'), `${root}/link/../r/tmp-index`, 'sub/tmp-index', `${root}/fresh/`]) {
    const refused = await untrustedGit(repo, ['add', '--', ':(literal)b.txt'], { env: { GIT_INDEX_FILE: odd } });
    assert.equal(refused.ok, false, odd);
    assert.match(refused.stderr, /plain one/);
  }
  // The shallow file's removal, with the clone's git folder moved under it.
  const { repo: from, root: other } = raced();
  execFileSync('git', ['-C', from, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'second'], { stdio: 'pipe' });
  const clone = path.join(other, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${from}`, clone], { stdio: 'pipe' });
  gitStepsForTests.ran = () => {
    fs.renameSync(path.join(clone, '.git'), path.join(other, 'moved.git'));
    fs.symlinkSync(path.join(other, 'moved.git'), path.join(clone, '.git'));
  };
  try {
    const f = await untrustedGit(clone, ['fetch', '-q', '--unshallow'], { network: 'remote' });
    assert.equal(f.ok, false);
    assert.match(f.stderr, /moved/);
  } finally {
    delete gitStepsForTests.ran;
  }
});
