import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { claudeCommands } from '../../src/claude-trust.ts';
import { trackedNodeModules } from '../../src/tracked-packages.ts';
import { git as worktreeGit } from '../../src/worktrees.ts';
import { changedFiles } from '../../src/move-git.ts';
import { untrustedGit, untrustedGitSync, untrustedGitEnv, parseConfigListBytes, repoProofConfig, LISTING_GIT_CONFIG, LISTING_GIT_ENV } from '../../src/safe-git.ts';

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
