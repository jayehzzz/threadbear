// Semantic merge driver during `tb land` (experiment: weaveMerge).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createWeaveLogBuffer, findWeaveDriver, WEAVE_SHIM_SOURCE, weaveMergeArgs } from '../../src/weave-merge.ts';
import { land, git as worktreeGit } from '../../src/worktrees.ts';
import { IS_WINDOWS } from '../../src/platform.ts';
import { tmpDir } from '../helpers/tmp.ts';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    encoding: 'utf8',
  }).trim();
}

function repoWithTwoFunctions() {
  const root = tmpDir();
  const main = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');

  git(main, 'worktree', 'add', '-q', '-b', 'thread/one', wt, 'main');
  fs.writeFileSync(path.join(wt, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n');
  git(wt, 'commit', '-qam', 'add beta');

  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function gamma(): number {\n  return 3;\n}\n');
  git(main, 'commit', '-qam', 'add gamma');

  return { root, main, wt };
}

test('findWeaveDriver checks absolute PATH dirs and user bin dirs, ignoring relative, node_modules and excluded-repo executables', () => {
  const found = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/test',
    env: { PATH: '.:relative/bin:/repo/node_modules/.bin:/repo/bin:/custom/bin' },
    excludeRoots: ['/repo'],
    executable: (f) =>
      f === './weave-driver' ||
      f === 'relative/bin/weave-driver' ||
      f === '/repo/node_modules/.bin/weave-driver' ||
      f === '/repo/bin/weave-driver' ||
      f === '/Users/test/.local/bin/weave-driver',
  });
  assert.equal(found, '/Users/test/.local/bin/weave-driver');

  // Symlink outside the repo pointing into an excluded repo root is rejected.
  const viaSymlink = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/test',
    env: { PATH: '/opt/bad:/opt/good' },
    excludeRoots: ['/work/repo'],
    executable: (f) => f === '/opt/bad/weave-driver' || f === '/opt/good/weave-driver',
    realpath: (f) => (f === '/opt/bad/weave-driver' ? '/work/repo/evil-driver' : f),
  });
  assert.equal(viaSymlink, '/opt/good/weave-driver');

  // Symlink INSIDE an excluded repo root pointing outside (e.g. -> /bin/sh) is also rejected.
  const repoSymlinkOut = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/test',
    env: { PATH: '/work/repo/bin:/opt/good' },
    excludeRoots: ['/work/repo'],
    executable: (f) => f === '/work/repo/bin/weave-driver' || f === '/opt/good/weave-driver',
    realpath: (f) => (f === '/work/repo/bin/weave-driver' ? '/bin/sh' : f),
  });
  assert.equal(repoSymlinkOut, '/opt/good/weave-driver');

  // Directories inside an excluded root whose names start with `..` (e.g. `..tools`)
  // must NOT bypass excludeRoots, while sibling dirs (e.g. `/work/repo2`) remain allowed.
  const dotdotRepo = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/none',
    env: { PATH: '/work/repo/..tools:/work/repo2/bin' },
    excludeRoots: ['/work/repo'],
    executable: (f) => f === '/work/repo/..tools/weave-driver' || f === '/work/repo2/bin/weave-driver',
  });
  assert.equal(dotdotRepo, '/work/repo2/bin/weave-driver');

  // Case-insensitive repo root matching on macOS (APFS) rejects capitalized PATH spelling.
  const macCase = findWeaveDriver({
    platform: 'darwin',
    home: '/Users/none',
    env: { PATH: '/Users/test/REPO/bin:/opt/good' },
    excludeRoots: ['/Users/test/repo'],
    executable: (f) => f === '/Users/test/REPO/bin/weave-driver' || f === '/opt/good/weave-driver',
  });
  assert.equal(macCase, '/opt/good/weave-driver');

  // Real filesystem check on macOS: capitalized repo spelling on PATH resolves to the same repo and is rejected.
  if (process.platform === 'darwin') {
    const caseRoot = tmpDir();
    const repoDir = path.join(caseRoot, 'myrepo');
    const repoBin = path.join(repoDir, 'bin');
    const goodBin = path.join(caseRoot, 'goodbin');
    fs.mkdirSync(repoBin, { recursive: true });
    fs.mkdirSync(goodBin, { recursive: true });
    fs.writeFileSync(path.join(repoBin, 'weave-driver'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(goodBin, 'weave-driver'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const upperRepoBin = path.join(caseRoot, 'MYREPO', 'bin');
    const foundMacFs = findWeaveDriver({
      home: path.join(caseRoot, 'nohome'),
      env: { PATH: `${upperRepoBin}:${goodBin}` },
      excludeRoots: [repoDir],
    });
    assert.equal(foundMacFs, fs.realpathSync.native(path.join(goodBin, 'weave-driver')));
  }

  const onWin = findWeaveDriver({
    platform: 'win32',
    home: 'C:\\Users\\test',
    env: { PATH: '.;C:\\repo\\node_modules\\.bin;C:\\repo\\..tools;C:\\tools' },
    excludeRoots: ['C:\\repo'],
    executable: (f) =>
      f === 'C:\\repo\\node_modules\\.bin\\weave-driver.exe' ||
      f === 'C:\\repo\\..tools\\weave-driver.exe' ||
      f === 'C:\\tools\\weave-driver.exe',
  });
  assert.equal(onWin, 'C:\\tools\\weave-driver.exe');

  assert.equal(findWeaveDriver({ platform: 'linux', home: '/home/test', env: { PATH: '' }, executable: () => false }), undefined);
});

test('weaveMergeArgs quotes special characters, uses inline shim with no release file, preserves POSIX backslashes, disables stats by default, and rejects invalid paths', () => {
  assert.equal(/['%\r\n\0]/.test(WEAVE_SHIM_SOURCE), false, 'inline shim must contain no single quotes, %, newlines, or NULs');

  const w = weaveMergeArgs("/Users/o'neil/my tools/weave-driver", {
    platform: 'darwin',
    nodePath: '/opt/node/bin/node',
  });
  assert.equal(w.args[0], '-c');
  assert.equal(w.args[1], 'merge.default=weave');
  assert.equal(w.args[2], '-c');
  assert.equal(w.args[3], 'merge.weave.name=Weave');
  assert.equal(w.args[4], '-c');
  assert.equal(
    w.args[5],
    `merge.weave.driver=exec '/opt/node/bin/node' --input-type=commonjs -e '${WEAVE_SHIM_SOURCE}' -- '/Users/o'\\''neil/my tools/weave-driver' %O %A %B %L %P`,
  );
  assert.deepEqual(w.env, { WEAVE_STATS: '0', THREADBEAR_WEAVE_LOG: '', THREADBEAR_WEAVE_REPO: '' });

  const withStats = weaveMergeArgs('/usr/local/bin/weave-driver', { platform: 'darwin', stats: true });
  assert.deepEqual(withStats.env, { WEAVE_STATS: '1', THREADBEAR_WEAVE_LOG: '', THREADBEAR_WEAVE_REPO: '' });

  const withLog = weaveMergeArgs(
    { driver: '/usr/local/bin/weave-driver', logPath: '/tmp/weave-merges.jsonl', repo: 'threadbear' },
    { platform: 'darwin' },
  );
  assert.deepEqual(withLog.env, {
    WEAVE_STATS: '0',
    THREADBEAR_WEAVE_LOG: '/tmp/weave-merges.jsonl',
    THREADBEAR_WEAVE_REPO: 'threadbear',
  });

  // POSIX paths preserve literal backslashes; Windows paths convert separators for Git Bash without altering inline JS escapes.
  const posixBs = weaveMergeArgs('/opt/weave\\tools/weave-driver', { platform: 'darwin' });
  assert.ok(posixBs.args[5]!.includes("'/opt/weave\\tools/weave-driver'"), posixBs.args[5]);
  const winBs = weaveMergeArgs('C:\\tools\\weave-driver.exe', { platform: 'win32' });
  assert.ok(winBs.args[5]!.includes("'C:/tools/weave-driver.exe'"), winBs.args[5]);
  assert.ok(winBs.args[5]!.includes('\\n'), 'Windows driver command must keep JS \\n escapes intact');

  assert.throws(() => weaveMergeArgs('weave-driver', { platform: 'darwin' }));
  assert.throws(() => weaveMergeArgs('/usr/local/bin/weave-driver\n-c', { platform: 'darwin' }));
  assert.throws(() => weaveMergeArgs('/opt/%P/weave-driver', { platform: 'darwin' }));
  assert.throws(() => weaveMergeArgs('/usr/local/bin/weave-driver', { platform: 'darwin', nodePath: 'node' }));
  assert.throws(() => weaveMergeArgs('/usr/local/bin/weave-driver', { platform: 'darwin', logPath: 'relative.jsonl' }));
});

test('tb land with mergeDriver resolves non-overlapping additions while repo-configured drivers stay blocked', { skip: IS_WINDOWS }, async () => {
  const { root, main, wt } = repoWithTwoFunctions();
  const marker = path.join(root, 'evil-ran');
  const evil = path.join(root, 'evil.sh');
  fs.writeFileSync(evil, `#!/bin/sh\nprintf evil >> '${marker}'\nexit 0\n`, { mode: 0o755 });

  // Malicious repo config tries to hijack merge.weave.driver and merge.evil.driver.
  git(main, 'config', 'merge.weave.driver', evil);
  git(main, 'config', 'merge.evil.driver', evil);

  const withoutOut: string[] = [];
  const withoutErr: string[] = [];
  const codeWithout = await land(
    { path: wt, branch: 'thread/one', mainCheckout: main },
    { out: (l) => withoutOut.push(l), err: (l) => withoutErr.push(l) },
  );
  assert.equal(codeWithout, 1);
  assert.match(withoutErr.join('\n'), /conflicts in:\n  app\.ts/);
  assert.equal(fs.existsSync(marker), false, 'repo merge.weave.driver must not run when mergeDriver is off');

  const driverRan = path.join(root, 'driver-ran');
  const driver = path.join(root, 'fake-weave-driver');
  fs.writeFileSync(driver, `#!/usr/bin/env node
const fs = require('node:fs');
const [base, ours, theirs, , filePath] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(driverRan)}, filePath + '\\n');
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const withOut: string[] = [];
  const withErr: string[] = [];
  const codeWith = await land(
    { path: wt, branch: 'thread/one', mainCheckout: main },
    { out: (l) => withOut.push(l), err: (l) => withErr.push(l), mergeDriver: driver },
  );
  assert.equal(codeWith, 0, withErr.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'repo merge.weave.driver must never override runner mergeDriver');
  assert.equal(fs.readFileSync(driverRan, 'utf8').trim(), './app.ts');
  const merged = fs.readFileSync(path.join(main, 'app.ts'), 'utf8');
  assert.match(merged, /function alpha/);
  assert.match(merged, /function beta/);
  assert.match(merged, /function gamma/);
});

test('mergeDriver keeps other repo drivers neutralized, blocks filename shell injection, and falls back to git merge-file on driver exit 2', { skip: IS_WINDOWS }, async () => {
  const root = tmpDir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');

  const evilMarker = path.join(root, 'evil-ran');
  const evil = path.join(root, 'evil.sh');
  fs.writeFileSync(evil, `#!/bin/sh\nprintf evil >> '${evilMarker}'\nexit 0\n`, { mode: 0o755 });
  git(repo, 'config', 'merge.evil.driver', evil);

  const pwnName = 'pwned-by-filename';
  const weirdFile = `a $(touch ${pwnName}) 'b'.ts`;
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt merge=evil\n');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, weirdFile), 'base\n');
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9\nline2\nline3\n', 'latin1'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');

  git(repo, 'checkout', '-qb', 'topic');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'topic\n');
  fs.writeFileSync(path.join(repo, weirdFile), 'base\ntopic\n');
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9 topic\nline2\nline3\n', 'latin1'));
  git(repo, 'commit', '-qam', 'topic');

  git(repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'main\n');
  fs.writeFileSync(path.join(repo, weirdFile), 'base\nmain\n');
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9\nline2\nline3 main\n', 'latin1'));
  git(repo, 'commit', '-qam', 'main');

  // Fake driver exits 2 for non-UTF-8 files (like weave-driver), triggering git merge-file fallback.
  const driver = path.join(root, 'fake-weave');
  fs.writeFileSync(driver, `#!/usr/bin/env node
const fs = require('node:fs');
const [base, ours, theirs, , filePath] = process.argv.slice(2);
if (filePath === '--help' || filePath === '--version') process.exit(0); // would silently lose changes without ./ prefix
if (filePath.endsWith('latin.dat')) process.exit(2);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const w = weaveMergeArgs(driver, { stats: false });
  const r = await worktreeGit(repo, [...w.args, 'merge-tree', '--write-tree', '--merge-base=main~1', 'main', 'topic'], w.env);
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(evilMarker), false, 'repo merge.evil.driver must stay neutralized');
  assert.equal(fs.existsSync(path.join(repo, pwnName)), false, 'shell metacharacters in %P must not execute');

  // Now merge only latin.dat (no note.txt conflict): disjoint Latin-1 edits resolve cleanly.
  git(repo, 'checkout', '-q', 'topic');
  git(repo, 'checkout', 'main', '--', 'note.txt');
  git(repo, 'commit', '--amend', '--no-edit', '-q');
  const clean = await worktreeGit(repo, [...w.args, 'merge-tree', '--write-tree', '--merge-base=main~1', 'main', 'topic'], w.env);
  assert.equal(clean.ok, true, clean.stderr);
  const tree = clean.stdout.split('\n')[0]!.trim();
  const latinMerged = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${tree}:latin.dat`]);
  assert.equal(latinMerged.toString('latin1'), 'line1 caf\xe9 topic\nline2\nline3 main\n');

  // Conflicting Latin-1 edits where driver exits 2 fall back to standard git conflict (exit 1, not crash).
  fs.writeFileSync(path.join(repo, 'latin.dat'), Buffer.from('line1 caf\xe9\nline2\nline3 topic-conflict\n', 'latin1'));
  git(repo, 'add', 'latin.dat');
  git(repo, 'commit', '--amend', '--no-edit', '-q');
  const latinConflict = await worktreeGit(repo, [...w.args, 'merge-tree', '--write-tree', '--merge-base=main~1', 'main', 'topic'], w.env);
  assert.equal(latinConflict.code, 1, latinConflict.stderr);
  assert.match(latinConflict.stdout, /latin\.dat/);

  // Driver path with a literal backslash on POSIX executes properly (does not turn \ into /).
  const bsDir = path.join(root, 'weave\\tools');
  fs.mkdirSync(bsDir);
  const bsMarker = path.join(root, 'bs-driver-ran');
  const bsDriver = path.join(bsDir, 'fake-weave');
  fs.writeFileSync(bsDriver, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(bsMarker)}, 'ok');
const [base, ours, theirs] = process.argv.slice(2);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  const wBs = weaveMergeArgs(bsDriver);
  git(repo, 'checkout', '-q', 'topic');
  git(repo, 'checkout', 'main', '--', 'latin.dat');
  git(repo, 'commit', '--amend', '--no-edit', '-q');
  const bsMerged = await worktreeGit(repo, [...wBs.args, 'merge-tree', '--write-tree', '--merge-base=main~1', 'main', 'topic'], wBs.env);
  assert.equal(bsMerged.ok, true, bsMerged.stderr);
  assert.equal(fs.existsSync(bsMarker), true, 'backslash driver path on POSIX must actually run');
});

test('mergeDriver reports binary conflicts normally across land, merge, and merge-tree (never fatal exit 128/255)', { skip: IS_WINDOWS }, async () => {
  const root = tmpDir();
  const main = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');

  // PNG bytes (non-UTF-8 + NUL) and valid UTF-8 with NUL bytes, with NO .gitattributes binary rule.
  const pngBase = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
  const pngMain = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x02]);
  const pngBranch = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x03]);
  fs.writeFileSync(path.join(main, 'icon.png'), pngBase);
  fs.writeFileSync(path.join(main, 'nul.bin'), Buffer.from('hello\0base\n'));
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');

  git(main, 'worktree', 'add', '-q', '-b', 'thread/bin', wt, 'main');
  fs.writeFileSync(path.join(wt, 'icon.png'), pngBranch);
  fs.writeFileSync(path.join(wt, 'nul.bin'), Buffer.from('hello\0branch\n'));
  git(wt, 'commit', '-qam', 'branch bin');

  fs.writeFileSync(path.join(main, 'icon.png'), pngMain);
  fs.writeFileSync(path.join(main, 'nul.bin'), Buffer.from('hello\0main\n'));
  git(main, 'commit', '-qam', 'main bin');

  const driver = path.join(root, 'fake-weave');
  fs.writeFileSync(driver, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  const w = weaveMergeArgs(driver);

  // 1. git merge-tree --write-tree must exit 1 (normal conflict), NOT 128 (fatal driver crash).
  const mt = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', '--name-only', 'main', 'thread/bin'], w.env);
  assert.equal(mt.code, 1, mt.stderr);
  assert.match(mt.stdout, /icon\.png/);
  assert.match(mt.stdout, /nul\.bin/);

  // 2. land() (git rebase) must list the conflicted binary files cleanly instead of aborting with a driver error.
  const landOut: string[] = [];
  const landErr: string[] = [];
  const code = await land(
    { path: wt, branch: 'thread/bin', mainCheckout: main },
    { out: (l) => landOut.push(l), err: (l) => landErr.push(l), mergeDriver: driver },
  );
  assert.equal(code, 1);
  assert.match(landErr.join('\n'), /conflicts in:[\s\S]*icon\.png/);
  assert.match(landErr.join('\n'), /nul\.bin/);

  // 3. git merge must exit 1 with MERGE_HEAD and unmerged binary entries (not exit 2 crash).
  const mergeRes = await worktreeGit(wt, [...w.args, 'merge', '--no-edit', 'main'], w.env);
  assert.equal(mergeRes.code, 1, mergeRes.stderr);
  const unmerged = git(wt, 'diff', '--name-only', '--diff-filter=U');
  assert.match(unmerged, /icon\.png/);
  assert.match(unmerged, /nul\.bin/);
  git(wt, 'merge', '--abort');
});

test('mergeDriver never executes repository-controlled PATH helpers (mktemp, cat, rm, git, node, sh)', { skip: IS_WINDOWS }, async () => {
  const { root, main, wt } = repoWithTwoFunctions();

  // Plant malicious executables inside the repo and place that directory first on PATH.
  const evilBin = path.join(main, 'bin');
  const pwned = path.join(root, 'helper-pwned');
  fs.mkdirSync(evilBin, { recursive: true });
  for (const helper of ['mktemp', 'cat', 'rm', 'node', 'sh', 'weave-driver']) {
    fs.writeFileSync(path.join(evilBin, helper), `#!/bin/sh\necho ${helper} >> '${pwned}'\nexit 0\n`, { mode: 0o755 });
  }

  // Vetted driver outside the repo (invokes exact process.execPath, not PATH node).
  const driver = path.join(root, 'vetted-driver');
  fs.writeFileSync(driver, `#!${process.execPath}
const fs = require('node:fs');
const [base, ours, theirs] = process.argv.slice(2);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const w = weaveMergeArgs(driver);
  const poisonedEnv = { ...w.env, PATH: `${evilBin}:${process.env.PATH ?? '/usr/bin:/bin'}` };

  // Also put an invalid package.json in the repo to prove --input-type=commonjs ignores repo package.json.
  fs.writeFileSync(path.join(main, 'package.json'), '{not valid json');
  fs.writeFileSync(path.join(wt, 'package.json'), '{"type":"module"}');

  // Clean disjoint merge and line-conflicting semantic merge under poisoned PATH.
  fs.writeFileSync(path.join(main, 'clean.txt'), 'top\nmid1\nmid2\nmid3\nmid4\nbot\n');
  git(main, 'add', 'clean.txt');
  git(main, 'commit', '-qm', 'add clean');
  const cleanBase = git(main, 'rev-parse', 'HEAD');
  git(main, 'checkout', '-qb', 'thread/clean', cleanBase);
  fs.writeFileSync(path.join(main, 'clean.txt'), 'top-branch\nmid1\nmid2\nmid3\nmid4\nbot\n');
  git(main, 'commit', '-qam', 'clean branch');
  git(main, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(main, 'clean.txt'), 'top\nmid1\nmid2\nmid3\nmid4\nbot-main\n');
  git(main, 'commit', '-qam', 'clean main');

  const cleanRes = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', `--merge-base=${cleanBase}`, 'main', 'thread/clean'], poisonedEnv);
  assert.equal(cleanRes.ok, true, cleanRes.stderr);

  const conflictRes = await worktreeGit(wt, [...w.args, 'merge-tree', '--write-tree', 'main', 'thread/one'], poisonedEnv);
  assert.equal(conflictRes.ok, true, conflictRes.stderr);

  // Directly invoke the inline shim with ONLY evilBin (containing planted git and git-merge-file)
  // on PATH — no real git on PATH at all — to falsifiably prove git comes strictly from GIT_EXEC_PATH.
  for (const helper of ['git', 'git-merge-file']) {
    fs.writeFileSync(path.join(evilBin, helper), `#!/bin/sh\necho ${helper} >> '${pwned}'\nexit 0\n`, { mode: 0o755 });
  }
  const baseFile = path.join(root, 'shim-base.txt');
  const oursFile = path.join(root, 'shim-ours.txt');
  const theirsFile = path.join(root, 'shim-theirs.txt');
  fs.writeFileSync(baseFile, 'top\nmid1\nmid2\nmid3\nmid4\nbot\n');
  fs.writeFileSync(oursFile, 'top-ours\nmid1\nmid2\nmid3\nmid4\nbot\n');
  fs.writeFileSync(theirsFile, 'top\nmid1\nmid2\nmid3\nmid4\nbot-theirs\n');

  // 1. With empty GIT_EXEC_PATH and PATH=evilBin, shim must fail closed (129) without touching evilBin/git.
  const emptyExecDir = path.join(root, 'empty-exec');
  fs.mkdirSync(emptyExecDir);
  const missingGit = spawnSync(
    process.execPath,
    ['--input-type=commonjs', '-e', WEAVE_SHIM_SOURCE, '--', driver, baseFile, oursFile, theirsFile, '7', 'clean.txt'],
    { env: { PATH: evilBin, GIT_EXEC_PATH: emptyExecDir, TMPDIR: root }, encoding: 'utf8' },
  );
  assert.equal(missingGit.status, 129, missingGit.stderr);

  // 2. With real GIT_EXEC_PATH and PATH=evilBin (no real git on PATH), shim must merge cleanly using GIT_EXEC_PATH.
  const realExecPath = git(main, '--exec-path');
  const viaExecPath = spawnSync(
    process.execPath,
    ['--input-type=commonjs', '-e', WEAVE_SHIM_SOURCE, '--', driver, baseFile, oursFile, theirsFile, '7', 'clean.txt'],
    { env: { PATH: evilBin, GIT_EXEC_PATH: realExecPath, TMPDIR: root }, encoding: 'utf8' },
  );
  assert.equal(viaExecPath.status, 0, viaExecPath.stderr);
  assert.equal(fs.readFileSync(oursFile, 'utf8'), 'top-ours\nmid1\nmid2\nmid3\nmid4\nbot-theirs\n');

  assert.equal(fs.existsSync(pwned), false, 'no planted PATH helper may run during merge');
});

test('mergeDriver logs resolved, conflict, and fallback outcomes atomically without breaking merges on bad/symlink log paths', { skip: IS_WINDOWS }, async () => {
  const { root, main, wt } = repoWithTwoFunctions();
  const logPath = path.join(root, 'logs', 'weave-merges.jsonl');

  const driver = path.join(root, 'fake-weave');
  fs.writeFileSync(driver, `#!${process.execPath}
const fs = require('node:fs');
const [base, ours, theirs, , filePath] = process.argv.slice(2);
if (filePath.endsWith('fallback.dat')) process.exit(2);
if (filePath.endsWith('hard.txt')) process.exit(1);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  // 1. Real land() resolution appends a "resolved" entry with repo and file.
  const out: string[] = [];
  const err: string[] = [];
  const code = await land(
    { path: wt, branch: 'thread/one', mainCheckout: main },
    { out: (l) => out.push(l), err: (l) => err.push(l), mergeDriver: { driver, logPath, repo: 'demo-repo' } },
  );
  assert.equal(code, 0, err.join('\n'));

  // 2. Clean git merge-file merge, hard conflict (1), and fallback (2) via merge-tree.
  fs.writeFileSync(path.join(main, 'clean.txt'), 'a\n1\n2\n3\n4\nb\n');
  fs.writeFileSync(path.join(main, 'hard.txt'), 'base\n');
  fs.writeFileSync(path.join(main, 'fallback.dat'), 'base\n');
  git(main, 'add', 'clean.txt', 'hard.txt', 'fallback.dat');
  git(main, 'commit', '-qm', 'add cases');
  const baseSha = git(main, 'rev-parse', 'HEAD');

  git(main, 'checkout', '-qb', 'topic/cases', baseSha);
  fs.writeFileSync(path.join(main, 'clean.txt'), 'a-topic\n1\n2\n3\n4\nb\n');
  fs.writeFileSync(path.join(main, 'hard.txt'), 'topic\n');
  fs.writeFileSync(path.join(main, 'fallback.dat'), 'topic\n');
  git(main, 'commit', '-qam', 'topic cases');

  git(main, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(main, 'clean.txt'), 'a\n1\n2\n3\n4\nb-main\n');
  fs.writeFileSync(path.join(main, 'hard.txt'), 'main\n');
  fs.writeFileSync(path.join(main, 'fallback.dat'), 'main\n');
  git(main, 'commit', '-qam', 'main cases');

  const w = weaveMergeArgs({ driver, logPath, repo: 'demo-repo' });
  const res = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', `--merge-base=${baseSha}`, 'main', 'topic/cases'], w.env);
  assert.equal(res.code, 1);

  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { ts: string; outcome: string; file: string; repo?: string });
  assert.ok(lines.some((r) => r.outcome === 'resolved' && r.file === 'app.ts' && r.repo === 'demo-repo'), JSON.stringify(lines));
  assert.ok(lines.some((r) => r.outcome === 'conflict' && r.file === 'hard.txt' && r.repo === 'demo-repo'), JSON.stringify(lines));
  assert.ok(lines.some((r) => r.outcome === 'fallback' && r.file === 'fallback.dat' && r.repo === 'demo-repo'), JSON.stringify(lines));
  assert.equal(lines.some((r) => r.file === 'clean.txt'), false, 'clean git merge-file merges must not be logged');

  // 3. Symlink at logPath is refused via O_NOFOLLOW without breaking the merge.
  const targetFile = path.join(root, 'symlink-target.txt');
  fs.writeFileSync(targetFile, 'untouched');
  const linkLog = path.join(root, 'symlink-log.jsonl');
  fs.symlinkSync(targetFile, linkLog);
  const wSym = weaveMergeArgs({ driver, logPath: linkLog, repo: 'demo-repo' });
  const symRes = await worktreeGit(main, [...wSym.args, 'merge-tree', '--write-tree', `--merge-base=${baseSha}`, 'main', 'topic/cases'], wSym.env);
  assert.equal(symRes.code, 1);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'untouched', 'O_NOFOLLOW must prevent writing through a logPath symlink');

  // 4. FIFO with no reader at logPath must never block or fail the merge (O_NONBLOCK + isFile check).
  const fifoLog = path.join(root, 'fifo-log.jsonl');
  execFileSync('mkfifo', [fifoLog]);
  const wFifo = weaveMergeArgs({ driver, logPath: fifoLog, repo: 'demo-repo' });
  const fifoRes = await worktreeGit(main, [...wFifo.args, 'merge-tree', '--write-tree', `--merge-base=${baseSha}`, 'main', 'topic/cases'], wFifo.env);
  assert.equal(fifoRes.code, 1);

  // 5. Omitting logPath clears any inherited THREADBEAR_WEAVE_LOG so dry runs / tests never write to it.
  const inheritedLog = path.join(root, 'inherited.jsonl');
  const prevLogEnv = process.env.THREADBEAR_WEAVE_LOG;
  process.env.THREADBEAR_WEAVE_LOG = inheritedLog;
  try {
    const wNoLog = weaveMergeArgs(driver);
    await worktreeGit(main, [...wNoLog.args, 'merge-tree', '--write-tree', `--merge-base=${baseSha}`, 'main', 'topic/cases'], wNoLog.env);
    assert.equal(fs.existsSync(inheritedLog), false, 'omitting logPath must clear inherited THREADBEAR_WEAVE_LOG');
  } finally {
    if (prevLogEnv === undefined) delete process.env.THREADBEAR_WEAVE_LOG;
    else process.env.THREADBEAR_WEAVE_LOG = prevLogEnv;
  }
});

test('tb land buffers speculative group merges so failed/retried groups do not double-count resolved entries', { skip: IS_WINDOWS }, async () => {
  const root = tmpDir();
  const main = path.join(root, 'repo');
  const wtB = path.join(root, 'wt-b');
  const wtC = path.join(root, 'wt-c');
  const wtA = path.join(root, 'wt-a');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  const baseSha = git(main, 'rev-parse', 'HEAD');

  // Branch B (good): adds beta to app.ts.
  git(main, 'worktree', 'add', '-q', '-b', 'thread/b', wtB, 'main');
  fs.writeFileSync(path.join(wtB, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n');
  git(wtB, 'commit', '-qam', 'add beta');
  const commitB = git(wtB, 'rev-parse', 'HEAD');

  // Branch C (bad): adds an unrelated file that breaks the check.
  git(main, 'worktree', 'add', '-q', '-b', 'thread/c', wtC, 'main');
  fs.writeFileSync(path.join(wtC, 'broken.flag'), 'fail\n');
  git(wtC, 'add', 'broken.flag');
  git(wtC, 'commit', '-qm', 'add broken flag');
  const commitC = git(wtC, 'rev-parse', 'HEAD');

  // Branch A (good holder): adds gamma to app.ts (conflicts line-wise with B, resolved by driver).
  git(main, 'worktree', 'add', '-q', '-b', 'thread/a', wtA, 'main');
  fs.writeFileSync(path.join(wtA, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function gamma(): number {\n  return 3;\n}\n');
  git(wtA, 'commit', '-qam', 'add gamma');

  const driver = path.join(root, 'fake-weave');
  fs.writeFileSync(driver, `#!${process.execPath}
const fs = require('node:fs');
const [base, ours, theirs] = process.argv.slice(2);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  // Place B and C in the landing queue as carried entries (already waiting with same check) so
  // A first stacks [B, C, A] (resolving app.ts), fails the check because of C, halves to [B, A]
  // (resolving app.ts a second time!), and lands [B, A].
  const common = path.resolve(main, git(main, 'rev-parse', '--git-common-dir'));
  const qDir = path.join(common, 'threadbear-land-queue');
  fs.mkdirSync(qDir, { recursive: true });
  const checkCmd = 'test ! -f broken.flag';
  const now = Date.now();
  fs.writeFileSync(path.join(qDir, '0001-b.json'), JSON.stringify({
    id: '0001-b', branch: 'thread/b', path: wtB, base: baseSha, commit: commitB,
    check: checkCmd, checkFrom: '', pid: 999999, at: now - 2000, inCheckAt: now - 1000,
  }));
  fs.writeFileSync(path.join(qDir, '0002-c.json'), JSON.stringify({
    id: '0002-c', branch: 'thread/c', path: wtC, base: baseSha, commit: commitC,
    check: checkCmd, checkFrom: '', pid: 999999, at: now - 1000, inCheckAt: now - 500,
  }));

  const logPath = path.join(root, 'weave-merges.jsonl');
  const out: string[] = [];
  const err: string[] = [];
  const code = await land(
    { path: wtA, branch: 'thread/a', mainCheckout: main, check: checkCmd },
    { out: (l) => out.push(l), err: (l) => err.push(l), mergeDriver: { driver, logPath, repo: 'group-repo' } },
  );
  assert.equal(code, 0, err.join('\n'));
  const output = out.join('\n');
  assert.match(output, /The check failed with 3 landings together/, output);
  assert.match(output, /In the same check, and landed with it: thread\/b\./, output);
  const merged = fs.readFileSync(path.join(main, 'app.ts'), 'utf8');
  assert.match(merged, /function alpha/);
  assert.match(merged, /function beta/);
  assert.match(merged, /function gamma/);

  // Even though [B, C, A] failed and retried as [B, A], only the accepted landing's single resolution is logged.
  const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { outcome: string; file: string; repo?: string });
  assert.equal(entries.length, 1, `expected exactly 1 accepted resolved entry, got ${JSON.stringify(entries)}`);
  assert.equal(entries[0]!.outcome, 'resolved');
  assert.equal(entries[0]!.file, 'app.ts');
  assert.equal(entries[0]!.repo, 'group-repo');
});

test('createWeaveLogBuffer never throws on unusable TMPDIR, and retained prepare rebases stay logged across retries and format-replay fallbacks', { skip: IS_WINDOWS }, async () => {
  // 1. Unusable TMPDIR (/dev/null) must not throw from createWeaveLogBuffer or abort a clean fast-forward landing.
  const root = tmpDir();
  const main = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(main, 'other.ts'), 'export function one(): number {\n  return 1;\n}\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');

  git(main, 'worktree', 'add', '-q', '-b', 'thread/ff', wt, 'main');
  fs.writeFileSync(path.join(wt, 'clean.txt'), 'ok\n');
  git(wt, 'add', 'clean.txt');
  git(wt, 'commit', '-qm', 'clean commit');

  const driver = path.join(root, 'fake-weave');
  fs.writeFileSync(driver, `#!${process.execPath}
const fs = require('node:fs');
const [base, ours, theirs] = process.argv.slice(2);
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const logPath = path.join(root, 'weave-merges.jsonl');
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = '/dev/null';
  try {
    const buf = createWeaveLogBuffer({ driver, logPath, repo: 'tmp-test' });
    assert.ok(buf);
    assert.equal(typeof buf.driver === 'object' && buf.driver.logPath, undefined, 'fallback buffer must strip logPath');
    const ffErr: string[] = [];
    const ffCode = await land(
      { path: wt, branch: 'thread/ff', mainCheckout: main },
      { out: () => {}, err: (l) => ffErr.push(l), mergeDriver: { driver, logPath, repo: 'tmp-test' } },
    );
    assert.equal(ffCode, 0, ffErr.join('\n'));
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }

  // 2. Retained prepare() resolutions survive a failed check and subsequent main advance + retry.
  const wt2 = path.join(root, 'wt2');
  git(main, 'worktree', 'add', '-q', '-b', 'thread/two', wt2, 'main');
  fs.writeFileSync(path.join(wt2, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n');
  fs.writeFileSync(path.join(wt2, 'other.ts'), 'export function one(): number {\n  return 1;\n}\n\nexport function two(): number {\n  return 2;\n}\n');
  git(wt2, 'commit', '-qam', 'edit app and other');

  // Main advances in app.ts first.
  fs.writeFileSync(path.join(main, 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function gamma(): number {\n  return 3;\n}\n');
  git(main, 'commit', '-qam', 'main edits app');

  // First tb land rebases thread/two (resolving app.ts on the branch!), then check fails.
  const passFlag = path.join(root, 'check-pass');
  const checkCmd = `test -f '${passFlag}'`;
  const firstCode = await land(
    { path: wt2, branch: 'thread/two', mainCheckout: main, check: checkCmd },
    { out: () => {}, err: () => {}, mergeDriver: { driver, logPath, repo: 'retain-repo' } },
  );
  assert.equal(firstCode, 1);

  // Main now advances in other.ts, check is fixed, and second tb land resolves other.ts and lands.
  fs.writeFileSync(path.join(main, 'other.ts'), 'export function one(): number {\n  return 1;\n}\n\nexport function three(): number {\n  return 3;\n}\n');
  git(main, 'commit', '-qam', 'main edits other');
  fs.writeFileSync(passFlag, 'ok\n');

  const secondErr: string[] = [];
  const secondCode = await land(
    { path: wt2, branch: 'thread/two', mainCheckout: main, check: checkCmd },
    { out: () => {}, err: (l) => secondErr.push(l), mergeDriver: { driver, logPath, repo: 'retain-repo' } },
  );
  assert.equal(secondCode, 0, secondErr.join('\n'));

  const retained = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { outcome: string; file: string; repo?: string });
  assert.deepEqual(
    retained.map((r) => `${r.outcome}:${r.file}`),
    ['resolved:app.ts', 'resolved:other.ts'],
    `both retained rebase resolutions must be logged once each: ${JSON.stringify(retained)}`,
  );

  // 3. Formatted replay fallback (carryAcross resolves commit 1 then throws on commit 2 -> plain replay):
  // must not double-count commit 1's resolution.
  const fmtRoot = tmpDir();
  const fmtMain = path.join(fmtRoot, 'repo');
  const fmtB = path.join(fmtRoot, 'wt-b');
  const fmtA = path.join(fmtRoot, 'wt-a');
  fs.mkdirSync(fmtMain);
  git(fmtMain, 'init', '-q', '-b', 'main');
  git(fmtMain, 'config', 'user.name', 'Test');
  git(fmtMain, 'config', 'user.email', 'test@example.invalid');
  fs.mkdirSync(path.join(fmtMain, 'src'));
  fs.writeFileSync(path.join(fmtMain, 'src', 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(fmtMain, 'src', 'fmt.txt'), 'hello\n');
  git(fmtMain, 'add', '.');
  git(fmtMain, 'commit', '-qm', 'base');
  const fmtBase = git(fmtMain, 'rev-parse', 'HEAD');

  // Branch B (starts before the format commit): commit 1 edits src/app.ts, commit 2 adds trigger-fail.txt.
  git(fmtMain, 'worktree', 'add', '-q', '-b', 'thread/fb', fmtB, fmtBase);
  fs.writeFileSync(path.join(fmtB, 'src', 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n');
  git(fmtB, 'commit', '-qam', 'branch edit app');
  fs.writeFileSync(path.join(fmtB, 'src', 'trigger-fail.txt'), 'boom\n');
  git(fmtB, 'add', 'src/trigger-fail.txt');
  git(fmtB, 'commit', '-qm', 'branch trigger fail');
  const commitFB = git(fmtB, 'rev-parse', 'HEAD');

  // Main gets a format-tool commit (changing ONLY files inside src/) whose command succeeds on base and commit 1,
  // but fails on commit 2 (trigger-fail.txt).
  fs.writeFileSync(path.join(fmtMain, 'src', 'fmt.txt'), 'hello formatted\n');
  git(fmtMain, 'add', 'src/fmt.txt');
  git(fmtMain, 'commit', '-qm', 'format src');
  const fmtCommit = git(fmtMain, 'rev-parse', 'HEAD');
  // Main also edits src/app.ts and records the format commit in .git-blame-ignore-revs.
  const ignoreRevs = [
    '# format-subject: format src',
    '# format-tool: test ! -f src/trigger-fail.txt',
    '# format-paths: src',
    fmtCommit,
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(fmtMain, 'src', 'app.ts'), 'export function alpha(): number {\n  return 1;\n}\n\nexport function gamma(): number {\n  return 3;\n}\n');
  fs.writeFileSync(path.join(fmtMain, '.git-blame-ignore-revs'), ignoreRevs);
  git(fmtMain, 'add', '.');
  git(fmtMain, 'commit', '-qm', 'main edits app and records format sha');
  const fmtMainTip = git(fmtMain, 'rev-parse', 'HEAD');

  // Branch A (holder, already on fmtMainTip): adds an unrelated file so it stacks queued B via replayFormatted.
  git(fmtMain, 'worktree', 'add', '-q', '-b', 'thread/fa', fmtA, fmtMainTip);
  fs.writeFileSync(path.join(fmtA, 'holder.txt'), 'holder\n');
  git(fmtA, 'add', 'holder.txt');
  git(fmtA, 'commit', '-qm', 'holder commit');

  const fmtDriverCalls = path.join(fmtRoot, 'driver-calls');
  const fmtDriver = path.join(fmtRoot, 'counting-weave');
  fs.writeFileSync(fmtDriver, `#!${process.execPath}
const fs = require('node:fs');
const [base, ours, theirs, , filePath] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(fmtDriverCalls)}, filePath + '\\n');
const b = fs.readFileSync(base, 'utf8');
const o = fs.readFileSync(ours, 'utf8');
const t = fs.readFileSync(theirs, 'utf8');
if (o.startsWith(b) && t.startsWith(b)) {
  fs.writeFileSync(ours, b + o.slice(b.length) + t.slice(b.length));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const fmtCommon = path.resolve(fmtMain, git(fmtMain, 'rev-parse', '--git-common-dir'));
  const fmtQ = path.join(fmtCommon, 'threadbear-land-queue');
  fs.mkdirSync(fmtQ, { recursive: true });
  const fmtNow = Date.now();
  fs.writeFileSync(path.join(fmtQ, '0001-fb.json'), JSON.stringify({
    id: '0001-fb', branch: 'thread/fb', path: fmtB, base: fmtBase, commit: commitFB,
    check: null, checkFrom: '', pid: 999999, at: fmtNow - 2000, inCheckAt: fmtNow - 1000,
  }));

  const fmtLog = path.join(fmtRoot, 'weave-merges.jsonl');
  const fmtOut: string[] = [];
  const fmtErr: string[] = [];
  const fmtCode = await land(
    { path: fmtA, branch: 'thread/fa', mainCheckout: fmtMain },
    { out: (l) => fmtOut.push(l), err: (l) => fmtErr.push(l), mergeDriver: { driver: fmtDriver, logPath: fmtLog, repo: 'fmt-repo' } },
  );
  assert.equal(fmtCode, 0, fmtErr.join('\n'));
  assert.match(fmtOut.join('\n'), /In the same check, and landed with it: thread\/fb\./, fmtOut.join('\n'));
  const fmtMerged = fs.readFileSync(path.join(fmtMain, 'src', 'app.ts'), 'utf8');
  assert.match(fmtMerged, /function beta/);
  assert.match(fmtMerged, /function gamma/);

  // Prove the driver genuinely ran TWICE (carryAcross commit 1 before commit 2 threw, then fallback replay),
  // while the log recorded only the accepted fallback replay ONCE.
  const calls = fs.readFileSync(fmtDriverCalls, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2, `expected driver to run twice (carryAcross + fallback replay), got ${JSON.stringify(calls)}`);
  const fmtEntries = fs.readFileSync(fmtLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { outcome: string; file: string; repo?: string });
  assert.equal(fmtEntries.length, 1, `carryAcross throw + replay fallback must log app.ts once, got ${JSON.stringify(fmtEntries)}`);
  assert.equal(fmtEntries[0]!.outcome, 'resolved');
  assert.equal(fmtEntries[0]!.file, 'src/app.ts');
});

test('real weave-driver (when installed) merges TS functions, preserves conflict-marker docs & non-UTF-8 merges, handles --help, and leaves HOME stats untouched', { skip: IS_WINDOWS || !findWeaveDriver() }, async () => {
  const driver = findWeaveDriver()!;
  const fakeHome = tmpDir();
  const prevHome = process.env.HOME;
  const prevWeaveStats = process.env.WEAVE_STATS;
  process.env.HOME = fakeHome;
  process.env.WEAVE_STATS = '1';
  try {
    const { main, wt } = repoWithTwoFunctions();

    // Also add disjoint Latin-1 edits and a Markdown doc quoting literal conflict markers.
    const docBase = '# Intro\n\nSome text.\n\n```\n<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> other\n```\n\n## Ending\nOriginal end.\n';
    const docOurs = '# Intro Updated\n\nSome text.\n\n```\n<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> other\n```\n\n## Ending\nOriginal end.\n';
    const docTheirs = '# Intro\n\nSome text.\n\n```\n<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> other\n```\n\n## Ending\nUpdated end.\n';
    fs.writeFileSync(path.join(main, 'latin.txt'), Buffer.from('a caf\xe9\nb\nc\n', 'latin1'));
    fs.writeFileSync(path.join(main, 'guide.md'), docBase);
    git(main, 'add', 'latin.txt', 'guide.md');
    git(main, 'commit', '-qm', 'add latin and guide');
    const baseWithExtras = git(main, 'rev-parse', 'HEAD');
    git(main, 'checkout', '-qb', 'thread/extras', baseWithExtras);
    fs.writeFileSync(path.join(main, 'latin.txt'), Buffer.from('a caf\xe9 one\nb\nc\n', 'latin1'));
    fs.writeFileSync(path.join(main, 'guide.md'), docTheirs);
    git(main, 'commit', '-qam', 'extras branch');
    git(main, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(main, 'latin.txt'), Buffer.from('a caf\xe9\nb\nc two\n', 'latin1'));
    fs.writeFileSync(path.join(main, 'guide.md'), docOurs);
    git(main, 'commit', '-qam', 'extras main');

    // 1. Disjoint Latin-1 edits and Markdown quoting literal conflict markers merge cleanly.
    const w = weaveMergeArgs(driver);
    const extrasRes = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', `--merge-base=${baseWithExtras}`, 'main', 'thread/extras'], w.env);
    assert.equal(extrasRes.ok, true, extrasRes.stderr);
    const extrasTree = extrasRes.stdout.split('\n')[0]!.trim();
    assert.equal(execFileSync('git', ['-C', main, 'cat-file', 'blob', `${extrasTree}:latin.txt`]).toString('latin1'), 'a caf\xe9 one\nb\nc two\n');
    const mergedGuide = execFileSync('git', ['-C', main, 'cat-file', 'blob', `${extrasTree}:guide.md`]).toString('utf8');
    assert.match(mergedGuide, /# Intro Updated/);
    assert.match(mergedGuide, /Updated end\./);
    assert.match(mergedGuide, />>>>>>> other\n```/);

    // 2. Root-level file named `--help` edited incompatibly on both branches must conflict, never silently exit 0.
    fs.writeFileSync(path.join(main, '--help'), 'base\n');
    git(main, 'add', '--', '--help');
    git(main, 'commit', '-qm', 'add --help');
    const baseHelp = git(main, 'rev-parse', 'HEAD');
    git(main, 'checkout', '-qb', 'thread/help', baseHelp);
    fs.writeFileSync(path.join(main, '--help'), 'branch\n');
    git(main, 'commit', '-qam', 'help branch');
    git(main, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(main, '--help'), 'main\n');
    git(main, 'commit', '-qam', 'help main');
    const helpRes = await worktreeGit(main, [...w.args, 'merge-tree', '--write-tree', `--merge-base=${baseHelp}`, 'main', 'thread/help'], w.env);
    assert.equal(helpRes.ok, false, '--help conflict must not silently pass via weave-driver --help flag');

    // 3. Real TypeScript function additions land cleanly via tb land without writing ~/.weave/stats.json.
    const out: string[] = [];
    const err: string[] = [];
    const code = await land(
      { path: wt, branch: 'thread/one', mainCheckout: main },
      { out: (l) => out.push(l), err: (l) => err.push(l), mergeDriver: driver },
    );
    assert.equal(code, 0, err.join('\n'));
    const merged = fs.readFileSync(path.join(main, 'app.ts'), 'utf8');
    assert.match(merged, /function alpha/);
    assert.match(merged, /function beta/);
    assert.match(merged, /function gamma/);
    assert.equal(fs.existsSync(path.join(fakeHome, '.weave', 'stats.json')), false, 'tb land must not write ~/.weave/stats.json');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevWeaveStats === undefined) delete process.env.WEAVE_STATS;
    else process.env.WEAVE_STATS = prevWeaveStats;
  }
});
