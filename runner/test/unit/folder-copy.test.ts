// A throwaway copy of a folder as it stands (src/folder-copy.ts), with real
// repos in temp folders: the uncommitted and untracked work comes across,
// ignored files don't, and the folder it was made from is left exactly as
// it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createFolderCopy, deleteFolderCopy, deleteUnwantedFolderCopies, folderCopiesRoot, listFolderCopies, type FolderCopy } from '../../src/folder-copy.ts';
import { tmpDir } from '../helpers/tmp.ts';

const tmp = () => fs.realpathSync(tmpDir('tb-folder-copy-'));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-c', 'advice.detachedHead=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
// git in a copy as its owner would run it: with the machine's own config,
// as the copy was checked out (git for Windows' says core.autocrlf=true,
// so the copy has CRLF and the pinned config above sees every file changed).
const copyGit = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
// Line endings aside: git on Windows checks the copy out with CRLF, as
// core.autocrlf in its system config says.
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');

// A repo with one commit, and a root for its copies beside it.
function repo() {
  const base = tmp();
  const src = path.join(base, 'proj');
  fs.mkdirSync(src);
  git(src, 'init', '-q');
  write(src, '.gitignore', 'node_modules/\n.env\n');
  write(src, 'a.txt', 'a\n');
  write(src, 'gone.txt', 'old\n');
  write(src, 'app/readme.md', 'app\n');
  git(src, 'add', '-A');
  git(src, 'commit', '-qm', 'A');
  return { base, src, root: folderCopiesRoot(path.join(base, 'home')) };
}

// Every file under `dir`, its git folder too, by name, mode and contents.
function fingerprint(dir: string): string {
  const lines: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        lines.push(`${p}/`);
        walk(p);
      } else if (e.isSymbolicLink()) lines.push(`${p} -> ${fs.readlinkSync(p)}`);
      else lines.push(`${p} ${fs.statSync(p).mode.toString(8)} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`);
    }
  };
  walk(dir);
  return lines.join('\n');
}

async function copyOf(root: string, source: string, owner = 'thread-1'): Promise<FolderCopy> {
  const r = await createFolderCopy({ root, source, owner });
  assert.equal(r.kind, 'copy', JSON.stringify(r));
  return (r as { copy: FolderCopy }).copy;
}

test('a copy has the uncommitted and untracked work, not the ignored files, and the folder is untouched', async () => {
  const { src, root } = repo();
  write(src, 'a.txt', 'a changed\n'); // unstaged
  write(src, 'staged.txt', 'staged\n');
  git(src, 'add', 'staged.txt');
  fs.rmSync(path.join(src, 'gone.txt')); // deleted, unstaged
  write(src, 'app/new.md', 'untracked\n');
  fs.symlinkSync('readme.md', path.join(src, 'app/link'));
  write(src, 'node_modules/pkg/index.js', 'ignored\n');
  write(src, '.env', 'SECRET=1\n');
  const head = git(src, 'rev-parse', 'HEAD');
  const before = fingerprint(src);
  const status = git(src, 'status', '--porcelain');

  const copy = await copyOf(root, src);

  assert.equal(fingerprint(src), before, 'not a byte of the folder or its git folder changed');
  assert.equal(git(src, 'status', '--porcelain'), status);
  assert.equal(git(src, 'stash', 'list'), '');
  assert.equal(git(src, 'worktree', 'list').split('\n').length, 1, 'the copy is no worktree of the folder');

  assert.equal(copy.dir, path.join(root, copy.id));
  assert.equal(copy.folder, copy.dir);
  assert.equal(copy.head, head);
  assert.notEqual(copy.base, head);
  assert.equal(read(copy.dir, 'a.txt'), 'a changed\n');
  assert.equal(read(copy.dir, 'staged.txt'), 'staged\n');
  assert.equal(read(copy.dir, 'app/new.md'), 'untracked\n');
  assert.equal(fs.readlinkSync(path.join(copy.dir, 'app/link')), 'readme.md');
  assert.ok(!fs.existsSync(path.join(copy.dir, 'gone.txt')));
  assert.ok(!fs.existsSync(path.join(copy.dir, 'node_modules')));
  assert.ok(!fs.existsSync(path.join(copy.dir, '.env')));

  // A repo of its own: no remote, on the commit that holds the work, clean.
  assert.equal(copyGit(copy.dir, 'remote'), '');
  assert.equal(copyGit(copy.dir, 'rev-parse', 'HEAD'), copy.base);
  assert.equal(copyGit(copy.dir, 'rev-parse', 'HEAD^'), head);
  assert.equal(copyGit(copy.dir, 'status', '--porcelain'), '');
  assert.deepEqual(copyGit(copy.dir, 'diff', '--name-only', head, copy.base).split('\n').sort(), ['a.txt', 'app/link', 'app/new.md', 'gone.txt', 'staged.txt']);

  // What's done in the copy stays in the copy.
  write(copy.dir, 'a.txt', 'the seat was here\n');
  copyGit(copy.dir, 'commit', '-qam', 'in the copy');
  assert.equal(fingerprint(src), before);
  assert.equal(copyGit(copy.dir, 'diff', '--name-only', copy.base), 'a.txt');
});

test('a clean folder is copied at its HEAD, with no commit added', async () => {
  const { src, root } = repo();
  const head = git(src, 'rev-parse', 'HEAD');
  const copy = await copyOf(root, src);
  assert.equal(copy.base, head);
  assert.equal(copyGit(copy.dir, 'rev-parse', 'HEAD'), head);
  assert.equal(read(copy.dir, 'app/readme.md'), 'app\n');
});

test("a folder inside a worktree: the whole repo is copied, and `folder` is that folder's place in it", async () => {
  const { base, src, root } = repo();
  const wt = path.join(base, 'wt');
  git(src, 'worktree', 'add', '-q', '-b', 'thread/abcd1234', wt);
  write(wt, 'app/readme.md', 'app, edited in the worktree\n');
  const before = fingerprint(src);

  const copy = await copyOf(root, path.join(wt, 'app'));

  assert.equal(copy.folder, path.join(copy.dir, 'app'));
  assert.equal(read(copy.folder, 'readme.md'), 'app, edited in the worktree\n');
  assert.equal(read(copy.dir, 'a.txt'), 'a\n');
  assert.equal(fingerprint(src), before);
  assert.equal(git(wt, 'status', '--porcelain'), 'M app/readme.md');
});

test('no copy for a folder that is no repo, has no commits, or has too much untracked', async () => {
  const { base, src, root } = repo();
  const plain = path.join(base, 'plain');
  fs.mkdirSync(plain);
  const none = await createFolderCopy({ root, source: plain, owner: 't' });
  assert.deepEqual([none.kind, none.kind === 'none' && none.reason], ['none', 'not-a-repo']);

  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q');
  const unborn = await createFolderCopy({ root, source: empty, owner: 't' });
  assert.deepEqual([unborn.kind, unborn.kind === 'none' && unborn.reason], ['none', 'no-commits']);

  write(src, 'big.bin', 'x'.repeat(4096));
  write(src, 'node_modules/huge.bin', 'x'.repeat(8192)); // ignored: doesn't count
  const big = await createFolderCopy({ root, source: src, owner: 't', maxUntrackedBytes: 4095 });
  assert.deepEqual([big.kind, big.kind === 'none' && big.reason], ['none', 'too-big']);
  assert.equal((await createFolderCopy({ root, source: src, owner: 't', maxUntrackedBytes: 4096 })).kind, 'copy');
  assert.equal(listFolderCopies(root).length, 1, 'a refusal leaves nothing behind');
});

// A #!/bin/sh filter doesn't run under git for Windows, so there's no plant to test.
test("the folder's own git config runs nothing while it's copied", { skip: process.platform === 'win32' }, async () => {
  const { base, src, root } = repo();
  const marker = path.join(base, 'ran.log');
  const prog = path.join(base, 'prog.sh');
  fs.writeFileSync(prog, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  git(src, 'config', 'filter.planted.clean', prog);
  git(src, 'config', 'filter.planted.smudge', prog);
  git(src, 'config', 'core.fsmonitor', prog);
  write(src, '.gitattributes', '* filter=planted\n');
  write(src, 'a.txt', 'a changed\n');
  // The plant is live: plain git in the folder runs it.
  git(src, 'status', '--porcelain');
  assert.ok(fs.existsSync(marker));
  fs.rmSync(marker);
  const before = fingerprint(src);

  const copy = await copyOf(root, src);

  assert.ok(!fs.existsSync(marker), 'no filter or fsmonitor of the folder ran');
  assert.equal(read(copy.dir, 'a.txt'), 'a changed\n');
  assert.equal(fingerprint(src), before);
  assert.doesNotMatch(read(copy.dir, '.git/config'), /filter|fsmonitor/, "the copy's own config has none of it");
});

test('copies are listed, deleted, and swept up after a crash', async () => {
  const { src, root } = repo();
  const mine = await copyOf(root, src, 'thread-1');
  const theirs = await copyOf(root, src, 'thread-2');
  assert.deepEqual(listFolderCopies(root).map((c) => [c.id, c.owner, c.dir]).sort(), [[mine.id, 'thread-1', mine.dir], [theirs.id, 'thread-2', theirs.dir]].sort());
  assert.deepEqual(listFolderCopies(path.join(root, 'nowhere')), []);

  // Edits don't stop a delete: it's a throwaway.
  write(mine.dir, 'a.txt', 'edited\n');
  await deleteFolderCopy(root, mine.id);
  assert.ok(!fs.existsSync(mine.dir));
  assert.deepEqual(listFolderCopies(root).map((c) => c.id), [theirs.id]);
  await assert.rejects(deleteFolderCopy(root, '../proj'), /isn't a folder copy's id/);
  assert.ok(fs.existsSync(src));

  // A crash's leavings: a folder that never got its record (old, and one
  // being made right now), and a record whose folder is gone.
  const old = path.join(root, 'aaaaaaaaaaaa');
  const fresh = path.join(root, 'bbbbbbbbbbbb');
  fs.mkdirSync(old);
  fs.mkdirSync(fresh);
  fs.utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  fs.writeFileSync(path.join(root, 'cccccccccccc.json'), JSON.stringify({ ...theirs, id: 'cccccccccccc' }));
  write(root, 'notes.txt', 'not a copy\n');
  const kept = await copyOf(root, src, 'thread-3');

  const swept = await deleteUnwantedFolderCopies(root, (c) => c.owner === 'thread-3');
  assert.deepEqual(swept.failed, []);
  assert.deepEqual(swept.deleted.sort(), ['aaaaaaaaaaaa', 'cccccccccccc', theirs.id].sort());
  assert.deepEqual(fs.readdirSync(root).sort(), ['bbbbbbbbbbbb', kept.id, `${kept.id}.json`, 'notes.txt'].sort());
  assert.ok(fs.existsSync(src));
});

test("a record can't send a delete or a listing anywhere but its own folder", async () => {
  const { src, root } = repo();
  const copy = await copyOf(root, path.join(src, 'app'));
  // An agent with Full access rewrites the record beside its copy.
  fs.writeFileSync(path.join(root, `${copy.id}.json`), JSON.stringify({ ...copy, id: 'zzzz', dir: src, folder: path.join(src, '..', '..') }));
  const [listed] = listFolderCopies(root);
  assert.equal(listed?.id, copy.id);
  assert.equal(listed?.dir, copy.dir);
  assert.equal(listed?.folder, copy.dir);
  await deleteUnwantedFolderCopies(root, () => false);
  assert.ok(fs.existsSync(path.join(src, 'a.txt')));
  assert.deepEqual(fs.readdirSync(root), []);
});
