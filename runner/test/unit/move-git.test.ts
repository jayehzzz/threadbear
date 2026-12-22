// A moving thread's git work (src/move-git.ts), with real repos in temp
// folders: the branch, commits only the old machine's main has, and every
// uncommitted change come across; ignored files don't.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedFiles, cloneRepo, packGit, repoKey, unpackGit } from '../../src/move-git.ts';
import { aliasedDir, IS_WINDOWS, NO_SHORT_NAMES } from '../helpers/short-names.ts';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-move-git-')));
// core.autocrlf off: a Windows machine often has it on, and then a checkout reads back with CRLF endings
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-c', 'advice.detachedHead=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

// origin with one commit, cloned as S's main checkout and as T's.
function repos() {
  const root = tmp();
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q');
  write(seed, 'a.txt', 'a\n');
  write(seed, 'gone.txt', 'old\n');
  write(seed, '.gitignore', 'node_modules/\n');
  write(seed, 'app/readme.md', 'app\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'A');
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, origin]);
  const s = path.join(root, 's');
  const t = path.join(root, 't');
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, s]);
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, t]);
  return { root, origin, s, t };
}

test("a worktree's commits, S's unpushed main and every uncommitted change come across", async () => {
  const { root, s, t } = repos();
  // S's main has a commit origin doesn't (tb land never pushes).
  write(s, 'landed.txt', 'only on S\n');
  git(s, 'add', '-A');
  git(s, 'commit', '-qm', 'M');
  const sw = path.join(root, 's-threads/slot-1');
  git(s, 'worktree', 'add', '-q', '-b', 'thread/abcd1234', sw, 'main');
  write(sw, 'b.txt', 'b\n');
  git(sw, 'add', '-A');
  git(sw, 'commit', '-qm', 'B');
  // Uncommitted: a change, a staged change, a deletion, a new file, and an ignored one.
  write(sw, 'a.txt', 'a changed\n');
  write(sw, 'app/readme.md', 'staged\n');
  git(sw, 'add', 'app/readme.md');
  fs.rmSync(path.join(sw, 'gone.txt'));
  write(sw, 'new/file.txt', 'untracked\n');
  write(sw, 'node_modules/x.js', 'ignored\n');
  const before = git(sw, 'rev-parse', 'HEAD');
  const stagedBefore = git(sw, 'diff', '--cached', '--name-only');

  const bundle = path.join(root, 'move.bundle');
  const packed = await packGit(sw, path.join(sw, 'app'), bundle);
  assert.ok(packed.ok, !packed.ok ? packed.reason : '');
  if (!packed.ok) return;
  assert.equal(packed.meta.branch, 'thread/abcd1234');
  assert.equal(packed.meta.head, before);
  assert.equal(packed.meta.subdir, 'app');
  assert.ok(packed.meta.wip && packed.meta.base);
  assert.equal(packed.bundle, bundle);
  // S's checkout is just as it was: same HEAD, same staging, no move refs.
  assert.equal(git(sw, 'rev-parse', 'HEAD'), before);
  assert.equal(git(sw, 'diff', '--cached', '--name-only'), stagedBefore);
  assert.equal(git(s, 'for-each-ref', 'refs/threadbear'), '');

  // T makes the thread's worktree from its own main, as for a new thread.
  const tw = path.join(root, 't-threads/slot-3');
  git(t, 'worktree', 'add', '-q', '-b', 'thread/abcd1234', tw, 'main');
  const r = await unpackGit(tw, packed.meta, bundle);
  assert.ok(r.ok, !r.ok ? r.reason : '');
  assert.equal(git(tw, 'rev-parse', 'HEAD'), before);
  assert.equal(git(tw, 'rev-parse', '--abbrev-ref', 'HEAD'), 'thread/abcd1234');
  assert.equal(fs.readFileSync(path.join(tw, 'landed.txt'), 'utf8'), 'only on S\n');
  assert.equal(fs.readFileSync(path.join(tw, 'a.txt'), 'utf8'), 'a changed\n');
  assert.equal(fs.readFileSync(path.join(tw, 'app/readme.md'), 'utf8'), 'staged\n');
  assert.equal(fs.existsSync(path.join(tw, 'gone.txt')), false);
  assert.equal(fs.readFileSync(path.join(tw, 'new/file.txt'), 'utf8'), 'untracked\n');
  assert.equal(fs.existsSync(path.join(tw, 'node_modules/x.js')), false, 'ignored files stay behind');
  // Uncommitted again (the staging itself isn't kept), new files untracked again.
  const status = ' ' + git(tw, 'status', '--porcelain'); // the helper trims the first line's leading space
  assert.match(status, /^ M a\.txt$/m);
  assert.match(status, /^ M app\/readme\.md$/m);
  assert.match(status, /^ D gone\.txt$/m);
  assert.match(status, /^\?\? new\/$/m);
  assert.equal(git(t, 'for-each-ref', 'refs/threadbear'), '');
});

test('nothing to carry makes no bundle, and T is left at the same commit', async () => {
  const { root, s, t } = repos();
  const sw = path.join(root, 'sw');
  git(s, 'worktree', 'add', '-q', '-b', 'thread/x', sw, 'origin/main');
  const packed = await packGit(sw, sw, path.join(root, 'b.bundle'));
  assert.ok(packed.ok);
  if (!packed.ok) return;
  assert.equal(packed.bundle, undefined);
  assert.equal(fs.existsSync(path.join(root, 'b.bundle')), false);
  const tw = path.join(root, 'tw');
  git(t, 'worktree', 'add', '-q', '-b', 'thread/x', tw, 'main');
  assert.deepEqual(await unpackGit(tw, packed.meta), { ok: true });
  assert.equal(git(tw, 'rev-parse', 'HEAD'), packed.meta.head);
});

test('only uncommitted changes, on a branch origin already has', async () => {
  const { root, s, t } = repos();
  const sw = path.join(root, 'sw');
  git(s, 'worktree', 'add', '-q', '-b', 'thread/y', sw, 'origin/main');
  write(sw, 'a.txt', 'edited\n');
  const packed = await packGit(sw, sw, path.join(root, 'y.bundle'));
  assert.ok(packed.ok && packed.bundle && packed.meta.wip);
  if (!packed.ok) return;
  const tw = path.join(root, 'tw');
  git(t, 'worktree', 'add', '-q', '-b', 'thread/y', tw, 'main');
  assert.deepEqual(await unpackGit(tw, packed.meta, packed.bundle), { ok: true });
  assert.equal(fs.readFileSync(path.join(tw, 'a.txt'), 'utf8'), 'edited\n');
  assert.equal(git(tw, 'status', '--porcelain'), 'M a.txt'); // ' M', trimmed
});

test('a repo with no origin sends its whole history', async () => {
  const root = tmp();
  const s = path.join(root, 's');
  fs.mkdirSync(s);
  git(s, 'init', '-q');
  write(s, 'x.txt', '1\n');
  git(s, 'add', '-A');
  git(s, 'commit', '-qm', 'one');
  const packed = await packGit(s, s, path.join(root, 'all.bundle'));
  assert.ok(packed.ok && packed.bundle);
  if (!packed.ok) return;
  assert.equal(packed.meta.base, undefined);
  assert.equal(packed.meta.origin, undefined);
  const t = path.join(root, 't');
  fs.mkdirSync(t);
  git(t, 'init', '-q');
  git(t, 'config', 'core.autocrlf', 'false');
  assert.deepEqual(await unpackGit(t, packed.meta, packed.bundle), { ok: true });
  assert.equal(fs.readFileSync(path.join(t, 'x.txt'), 'utf8'), '1\n');
});

test("a bundle whose base the new machine can't get says so", async () => {
  const { root, s } = repos();
  write(s, 'z.txt', 'z\n');
  git(s, 'add', '-A');
  git(s, 'commit', '-qm', 'Z');
  const packed = await packGit(s, s, path.join(root, 'z.bundle'));
  assert.ok(packed.ok && packed.bundle);
  if (!packed.ok) return;
  // A different repo altogether.
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q');
  write(other, 'q', 'q');
  git(other, 'add', '-A');
  git(other, 'commit', '-qm', 'q');
  const r = await unpackGit(other, packed.meta, packed.bundle);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : '', /Couldn't bring the git work in/);
});

test('one repo under its several origin URLs', () => {
  const k = repoKey('https://github.com/mikecann/threadbear');
  for (const u of ['git@github.com:mikecann/threadbear.git', 'https://github.com/mikecann/threadbear.git', 'ssh://git@github.com/mikecann/threadbear.git', 'https://x-access-token@github.com/MikeCann/threadbear/']) assert.equal(repoKey(u), k, u);
  assert.notEqual(repoKey('git@github.com:alex-example/other.git'), k);
});

test('what changed in a shared checkout, for what stays behind', async () => {
  const { s } = repos();
  write(s, 'a.txt', 'x\n');
  write(s, 'n.txt', 'n\n');
  assert.deepEqual((await changedFiles(s)).sort(), ['a.txt', 'n.txt']);
});

// GitHub's Windows runners spell TEMP with 8.3 short names (C:\Users\RUNNER~1), which
// git does not: the repo's top came out in one spelling and the thread's folder in the
// other, so its place in the repo read as nowhere ('' instead of 'app').
test("the thread's folder is found inside the repo when one of the paths is spelled with 8.3 short names", { skip: IS_WINDOWS ? false : 'Windows only' }, async (t) => {
  const a = aliasedDir(tmp());
  if (!a) return t.skip(NO_SHORT_NAMES);
  const repo = path.join(a.long, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  write(repo, 'app/readme.md', 'app\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'A');
  const shortRepo = path.join(a.short, 'repo');
  const packed = await packGit(repo, path.join(shortRepo, 'app'), path.join(a.long, 'x.bundle'));
  assert.ok(packed.ok, !packed.ok ? packed.reason : '');
  if (packed.ok) assert.equal(packed.meta.subdir, 'app');
  // And the other way round: the repo given short, the folder long
  const again = await packGit(shortRepo, path.join(repo, 'app'), path.join(a.long, 'y.bundle'));
  assert.ok(again.ok, !again.ok ? again.reason : '');
  if (again.ok) assert.equal(again.meta.subdir, 'app');
});

test('empty-tree DAG fanout is bounded before checkout even when it emits no files', async () => {
  const { root, s, t } = repos();
  const inputGit = (input: string, ...args: string[]) => execFileSync('git', ['-C', s, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { input, encoding: 'utf8' }).trim();
  let tree = inputGit('', 'mktree');
  for (let depth = 0; depth < 5; depth++) {
    tree = inputGit(Array.from({ length: 100 }, (_, i) => `040000 tree ${tree}\td${i}\n`).join(''), 'mktree');
  }
  const head = inputGit('bounded move\n', 'commit-tree', tree);
  git(s, 'update-ref', 'refs/threadbear/move/head', head);
  const bundle = path.join(root, 'dag.bundle');
  git(s, 'bundle', 'create', bundle, 'refs/threadbear/move/head');
  const before = git(t, 'rev-parse', 'HEAD');
  const result = await unpackGit(t, { branch: 'main', head, subdir: '' }, bundle);
  assert.equal(result.ok, false);
  assert.equal(git(t, 'rev-parse', 'HEAD'), before);
  assert.equal(fs.existsSync(path.join(t, 'd0')), false);
});

test('raw Git byte names are refused before they can borrow a decoded baseline path', async () => {
  const { root, s, t } = repos();
  try {
    write(s, '\uFFFD\uFFFD\uFFFD.bin', 'existing content\n');
    git(s, 'add', '-A');
    git(s, 'commit', '-qm', 'trusted baseline');
    git(s, 'push', '-q', 'origin', 'main');
    git(t, 'fetch', '-q', 'origin');
    git(t, 'reset', '-q', '--hard', 'origin/main');
    const before = git(t, 'rev-parse', 'HEAD');
    const blob = git(s, 'rev-parse', 'HEAD:\uFFFD\uFFFD\uFFFD.bin');
    const rawTree = Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), Buffer.from([0x80, 0x81, 0x82]), Buffer.from('.bin\0')]);
    const tree = execFileSync('git', ['-C', s, 'mktree', '-z'], { input: rawTree, encoding: 'utf8' }).trim();
    const tip = git(s, 'commit-tree', tree, '-p', before, '-m', 'raw names');
    git(s, 'update-ref', 'refs/threadbear/move/head', tip);
    const bundle = path.join(root, 'raw.bundle');
    git(s, 'bundle', 'create', bundle, 'refs/threadbear/move/head', `^${before}`);
    const result = await unpackGit(t, { head: tip, branch: 'main', subdir: '', base: tip }, bundle);
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.reason : '', /budget.*encoded data|budget.*encoding|budget.*UTF-8/i);
    assert.equal(git(t, 'rev-parse', 'HEAD'), before);
    assert.equal(fs.readFileSync(path.join(t, '\uFFFD\uFFFD\uFFFD.bin'), 'utf8'), 'existing content\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('Git object format mismatches are refused before importing bundle objects', async () => {
  const { root, s, t } = repos();
  try {
    write(s, 'incoming.txt', 'new content\n'); git(s, 'add', '-A'); git(s, 'commit', '-qm', 'incoming');
    const tip = git(s, 'rev-parse', 'HEAD');
    git(s, 'update-ref', 'refs/threadbear/move/head', tip);
    const bundle = path.join(root, 'format.bundle');
    git(s, 'bundle', 'create', bundle, 'refs/threadbear/move/head');
    const before = git(t, 'rev-parse', 'HEAD');
    for (const ids of [{ head: 'a'.repeat(64) }, { head: tip, wip: 'b'.repeat(64) }]) {
      const result = await unpackGit(t, { branch: 'main', subdir: '', ...ids }, bundle);
      assert.equal(result.ok, false);
      assert.match(!result.ok ? result.reason : '', /destination object format/);
      assert.equal(git(t, 'rev-parse', 'HEAD'), before);
      assert.throws(() => git(t, 'cat-file', '-e', tip), 'incoming commit was not imported');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('SHA256 destinations accept matching version3 Git bundles', async () => {
  const root = tmp(); const source = path.join(root, 'source'); const destination = path.join(root, 'destination');
  try {
    for (const dir of [source, destination]) { fs.mkdirSync(dir); git(dir, 'init', '-q', '--object-format=sha256'); }
    write(source, 'content.txt', 'matching format\n'); git(source, 'add', '-A'); git(source, 'commit', '-qm', 'content');
    const bundle = path.join(root, 'sha256.bundle');
    const packed = await packGit(source, source, bundle);
    assert.ok(packed.ok, !packed.ok ? packed.reason : '');
    if (!packed.ok) return;
    assert.equal(packed.meta.head.length, 64);
    assert.deepEqual(await unpackGit(destination, packed.meta, packed.bundle), { ok: true });
    assert.equal(fs.readFileSync(path.join(destination, 'content.txt'), 'utf8'), 'matching format\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a fresh cloud checkout reaches git with the clone options the runner supplies', async () => {
  const { gitStepsForTests } = await import('../../src/safe-git.ts');
  const dir = tmp();
  let args: readonly string[] = [];
  gitStepsForTests.ran = (command) => { args = command; };
  try {
    // A closed local endpoint makes the clone fail immediately, after argument validation.
    const to = path.join(dir, 'repo');
    assert.equal((await cloneRepo('git@example.org:a/b.git', to, 'box')).ok, false);
    assert.equal(args.length, 0);
    const result = await cloneRepo('https://127.0.0.1:1/example.git', to, 'box');
    const at = args.indexOf('http.followRedirects=false');
    assert.ok(at > 0 && args[at - 1] === '-c' && at < args.indexOf('clone'), JSON.stringify(result));
  } finally {
    delete gitStepsForTests.ran;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
