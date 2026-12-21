// borrows.ts: the runner taking back worktrees borrowed with
// borrow-worktree.sh and never given back. On 17 Nov 2026 25 such slots
// filled threadbear-threads to borrow-worktree's cap, and sync-main couldn't
// borrow one to check in, so main wasn't pushed.
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BORROW_FILE, readBorrower, sweepBorrows, type SweepOptions } from '../../src/borrows.ts';
import { LANDING_MARKER } from '../../src/slot.ts';
import { addBorrowScript, commit, isLocked, makeRepo, sh, write } from '../helpers/worktrees-git.ts';

const DAY = 24 * 3_600_000;
// borrow-worktree.sh is bash, and on Windows the sweep can't list processes'
// folders, so it takes nothing back there.
const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { skip: process.platform === 'win32' && 'bash scripts; no sweep on Windows' }, fn);

function borrow(main: string, env = ''): string {
  return sh(main, `${env} ./borrow-worktree.sh 2>/dev/null`);
}
const admin = (wt: string) => sh(wt, 'git rev-parse --absolute-git-dir');
const branchOf = (wt: string) => sh(wt, 'git rev-parse --abbrev-ref HEAD');
// Lands what's on the borrow, as tb land would: main fast-forwards to it.
const landIt = (main: string, wt: string) => sh(main, `git merge -q --ff-only $(git -C ${wt} rev-parse HEAD) >/dev/null`);

function opts(o: Partial<SweepOptions> = {}): SweepOptions {
  return { thread: () => 'unknown', held: new Set(), cwds: async () => [], pidAlive: () => false, ...o };
}

test('borrow-worktree.sh records who borrowed, and --give-back clears it', () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-1 THREADBEAR_BORROW_PID=4242 THREADBEAR_BORROW_SCRATCH=1');
  const who = readBorrower(admin(wt))!;
  assert.equal(who.thread, 't-1');
  assert.equal(who.pid, 4242);
  assert.equal(who.scratch, true);
  assert.ok(who.at && Math.abs(who.at - Date.now()) < 60_000);
  const a = admin(wt);
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  assert.ok(!fs.existsSync(path.join(a, BORROW_FILE)));
});

// On 23 Nov `./borrow-worktree.sh --help` borrowed a slot: it read no
// argument but --give-back.
test('borrow-worktree.sh --help prints its usage and borrows nothing; any other argument is refused, borrowing nothing', () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const worktrees = () => sh(main, 'git worktree list --porcelain | grep -c ^worktree');
  const before = worktrees();
  for (const flag of ['--help', '-h']) {
    const r = spawnSync('bash', ['./borrow-worktree.sh', flag], { cwd: main, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ {2}\.\/borrow-worktree\.sh {14}prints the worktree's path/);
    assert.match(r.stdout, /--give-back DIR\n/);
    assert.doesNotMatch(r.stdout, /^#/m);
  }
  for (const args of [['--hepl'], ['-x'], ['help'], [''], ['--give-back', 'a', 'b']]) {
    const r = spawnSync('bash', ['./borrow-worktree.sh', ...args], { cwd: main, encoding: 'utf8' });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, /^borrow-worktree\.sh: /);
    assert.match(r.stderr, /--give-back DIR/, 'with the usage');
    assert.equal(r.stdout, '');
  }
  assert.equal(worktrees(), before);
  assert.ok(!fs.existsSync(path.join(root, 'proj-threads')));
  assert.equal(sh(main, 'git branch --list "thread/borrow-*"'), '');
});

test('borrow-worktree.sh has no cap on slots: it takes the first free one past any number', () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const threads = path.join(root, 'proj-threads');
  for (let n = 1; n <= 52; n++) fs.mkdirSync(path.join(threads, `slot-${n}`), { recursive: true });
  assert.equal(borrow(main), path.join(threads, 'slot-53'));
});

test('a landed borrow whose thread is archived goes back as a spare; one whose thread is open stays', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const gone = borrow(main, 'THREADBEAR_THREAD_ID=archived-1');
  const open = borrow(main, 'THREADBEAR_THREAD_ID=open-1');
  const goneBranch = branchOf(gone);
  commit(gone, { 'runner/b.ts': '2\n' }, 'Landed');
  landIt(main, gone);
  write(gone, { 'node_modules/x.js': 'ignored files are fine\n' });
  const r = await sweepBorrows(main, opts({ thread: (id) => (id === 'archived-1' ? 'archived' : 'open') }));
  assert.deepEqual(r.reclaimed, [{ path: gone, branch: goneBranch, to: 'spare', why: 'the thread that borrowed it is archived', thread: 'archived-1' }]);
  assert.ok(isLocked(main, gone));
  assert.equal(sh(main, `git branch --list '${goneBranch}'`), '');
  assert.ok(!fs.existsSync(path.join(admin(gone), BORROW_FILE)));
  assert.ok(!isLocked(main, open));
  assert.match(branchOf(open), /^thread\/borrow-/);
  // The next borrow takes the spare.
  assert.equal(borrow(main), gone);
});

test('nothing with work in it is taken back: unlanded commits, changes, untracked files, a rebase half done, a process in it', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const t = 'archived-1';
  const unlanded = borrow(main, `THREADBEAR_THREAD_ID=${t}`);
  commit(unlanded, { 'runner/c.ts': '3\n' }, 'Not landed');
  const changed = borrow(main, `THREADBEAR_THREAD_ID=${t}`);
  write(changed, { 'README.md': 'edited\n' });
  const untracked = borrow(main, `THREADBEAR_THREAD_ID=${t}`);
  write(untracked, { 'new.txt': 'new\n' });
  const rebasing = borrow(main, `THREADBEAR_THREAD_ID=${t}`);
  fs.mkdirSync(path.join(admin(rebasing), 'rebase-merge'));
  const busy = borrow(main, `THREADBEAR_THREAD_ID=${t}`);
  const r = await sweepBorrows(main, opts({ thread: () => 'archived', cwds: async () => [path.join(fs.realpathSync(busy), 'runner')] }));
  assert.deepEqual(r.reclaimed, []);
  assert.deepEqual(
    Object.fromEntries(r.skipped.map((s) => [path.basename(s.path), s.why])),
    {
      [path.basename(unlanded)]: "it has commits that aren't on main",
      [path.basename(changed)]: 'it has changes or untracked files',
      [path.basename(untracked)]: 'it has changes or untracked files',
      [path.basename(rebasing)]: 'something is half done there (a rebase, a merge)',
      [path.basename(busy)]: 'a process is working in it',
    },
  );
  assert.equal(sh(unlanded, 'git log -1 --format=%s'), 'Not landed');
  assert.equal(fs.readFileSync(path.join(changed, 'README.md'), 'utf8'), 'edited\n');
  // And when the processes can't be read, nothing at all.
  const blind = await sweepBorrows(main, opts({ thread: () => 'archived', cwds: async () => undefined }));
  assert.deepEqual(blind, { reclaimed: [], branches: [], skipped: [] });
});

test("a borrow with no borrower recorded goes back after a quiet day, not before; a thread's worktree and an open thread's folder never", async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const old = borrow(main);
  fs.rmSync(path.join(admin(old), BORROW_FILE));
  const held = borrow(main);
  fs.rmSync(path.join(admin(held), BORROW_FILE));
  const soon = await sweepBorrows(main, opts());
  assert.deepEqual(soon.reclaimed, []);
  const later = await sweepBorrows(main, opts({ now: Date.now() + DAY + 60_000, held: new Set([path.join(fs.realpathSync(held), 'runner')]) }));
  assert.deepEqual(later.reclaimed.map((x) => [x.path, x.why]), [[old, 'unused for a day']]);
  assert.ok(!isLocked(main, held));
  // A thread/<id8> worktree, however old, isn't a borrow.
  sh(main, `git worktree add -q -b thread/abcd1234 ${path.join(path.dirname(main), 'proj-threads', 'abcd1234')} main`);
  const again = await sweepBorrows(main, opts({ now: Date.now() + 9 * DAY }));
  assert.ok(!again.reclaimed.some((x) => x.path.endsWith('abcd1234')));
});

test("sync-main's scratch borrow, its process killed mid-check, is reset and taken back; a live one isn't", async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_BORROW_PID=999999 THREADBEAR_BORROW_SCRATCH=1');
  // What a killed sync-main leaves: GitHub's commits under this Mac's, not on main.
  commit(wt, { 'runner/github.ts': 'theirs\n' }, 'From GitHub');
  write(wt, { 'check-output.txt': 'left by the check\n' });
  const live = await sweepBorrows(main, opts({ pidAlive: () => true }));
  assert.deepEqual(live.reclaimed, []);
  const r = await sweepBorrows(main, opts({ pidAlive: () => false }));
  assert.deepEqual(r.reclaimed.map((x) => [x.path, x.why, x.to]), [[wt, 'the script that borrowed it has ended', 'spare']]);
  assert.equal(sh(wt, 'git rev-parse HEAD'), sh(main, 'git rev-parse main'));
  assert.ok(!fs.existsSync(path.join(wt, 'check-output.txt')));
  assert.equal(sh(main, 'git log -1 --format=%s main'), 'scripts', "main isn't touched");
});

test("a borrow that isn't scratch keeps its unlanded work even once its process has gone", async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_BORROW_PID=999999');
  commit(wt, { 'runner/mine.ts': '1\n' }, 'Mine');
  const r = await sweepBorrows(main, opts());
  assert.deepEqual(r.reclaimed, []);
  assert.equal(sh(wt, 'git log -1 --format=%s'), 'Mine');
});

test('a group check still owns its detached borrow branch even if main already has its patches', async () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=busy');
  const branch = branchOf(wt);
  const own = sh(wt, 'git rev-parse HEAD');
  // While checking a group, tb land detaches at the combined tip. It
  // needs the original branch for the checkout after a failed check.
  commit(main, { 'runner/another.ts': '1\n' }, 'Another landing');
  const top = sh(main, 'git rev-parse HEAD');
  fs.writeFileSync(path.join(admin(wt), LANDING_MARKER), JSON.stringify({ branch, own, top }));
  sh(wt, `git checkout -q --detach ${top}`);

  const sweep = () => sweepBorrows(main, opts({ thread: () => 'open' }));
  assert.deepEqual((await sweep()).branches, []);
  fs.rmSync(path.join(admin(wt), BORROW_FILE));
  assert.deepEqual((await sweep()).branches, [], 'the landing marker alone keeps an older borrow');
  assert.equal(branchOf(wt), 'HEAD');
  const moved = path.join(root, 'moved');
  const duringMove = await sweepBorrows(main, opts(), {
    beforeOrphanCheck: () => sh(main, `git worktree move ${wt} ${moved}`),
  });
  assert.deepEqual(duringMove.branches, [], 'a move during cleanup keeps the marker in the git dir');
  sh(moved, `git checkout -q ${branch}`);
  assert.equal(sh(moved, 'git rev-parse HEAD'), own);
});

test('a stale group check marker in a reclaimed spare no longer reserves its branch', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=gone');
  const branch = branchOf(wt);
  const own = sh(wt, 'git rev-parse HEAD');
  fs.writeFileSync(path.join(admin(wt), LANDING_MARKER), JSON.stringify({ branch, own, top: own }));
  sh(wt, 'git checkout -q --detach');
  const sweep = await sweepBorrows(main, opts({ thread: () => 'archived', now: Date.now() + DAY + 60_000 }));
  assert.equal(sweep.reclaimed[0]?.to, 'spare');
  assert.deepEqual(sweep.branches, [branch]);
});

test('a malformed landing marker leaves the borrow record in force and allows unrelated cleanup', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=busy');
  fs.writeFileSync(path.join(admin(wt), LANDING_MARKER), '{');
  sh(wt, 'git checkout -q --detach');
  sh(main, 'git branch thread/borrow-leftover');
  const sweep = await sweepBorrows(main, opts({ thread: () => 'open' }));
  assert.deepEqual(sweep.branches, ['thread/borrow-leftover']);
});

test('past MAX_SPARES a borrow taken back is removed, and leftover borrow branches all on main are deleted', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wts = Array.from({ length: 7 }, () => borrow(main, 'THREADBEAR_THREAD_ID=gone'));
  sh(main, 'git branch thread/borrow-slot-99-20261101-000000 main');
  commit(main, { 'runner/z.ts': '1\n' }, 'Ahead');
  sh(main, 'git branch thread/borrow-slot-98-20261101-000000 main');
  sh(main, 'git reset -q --hard HEAD~1');
  const r = await sweepBorrows(main, opts({ thread: () => 'archived' }));
  assert.deepEqual(r.reclaimed.map((x) => x.to), ['spare', 'spare', 'spare', 'spare', 'spare', 'spare', 'removed']);
  assert.ok(!fs.existsSync(wts.at(-1)!));
  assert.deepEqual(r.branches, ['thread/borrow-slot-99-20261101-000000']);
  assert.notEqual(sh(main, 'git branch --list thread/borrow-slot-98-20261101-000000'), '', 'one with work not on main stays');
});

test("a live borrower keeps it however quiet, and a dev runner's thread's borrow is that runner's while its data dir is there", async () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const live = borrow(main, 'THREADBEAR_BORROW_PID=4242');
  const dev = path.join(root, 'dev-home');
  fs.mkdirSync(dev);
  const devs = borrow(main, `THREADBEAR_THREAD_ID=dev-1 THREADBEAR_RUNNER_HOME=${dev}`);
  const later = { now: Date.now() + 9 * DAY, home: path.join(root, 'real-home') };
  const r = await sweepBorrows(main, opts({ ...later, pidAlive: () => true }));
  assert.deepEqual(r.reclaimed, []);
  fs.rmSync(dev, { recursive: true });
  const gone = await sweepBorrows(main, opts({ ...later, pidAlive: () => true }));
  assert.deepEqual(gone.reclaimed.map((x) => x.path), [devs], 'its dev runner gone, it goes after a quiet day');
  assert.match(branchOf(live), /^thread\/borrow-/);
});

test("a commit made between the sweep's checks and its detach keeps the borrow and its branch", async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=gone');
  const branch = branchOf(wt);
  // The borrower commits after the sweep has found it clean and all on main.
  let sneaked = false;
  const r = await sweepBorrows(main, opts({ thread: () => 'archived' }), {
    beforeDetach: () => {
      commit(wt, { 'runner/late.ts': '1\n' }, 'Late');
      sneaked = true;
    },
  });
  assert.ok(sneaked);
  assert.deepEqual(r.reclaimed, []);
  assert.equal(branchOf(wt), branch, 'put back on its branch');
  assert.equal(sh(wt, 'git log -1 --format=%s'), 'Late');
  assert.ok(!isLocked(main, wt));
});

test('a borrow folder swapped for a link to main is never touched', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_BORROW_PID=999999 THREADBEAR_BORROW_SCRATCH=1');
  write(main, { 'mine.txt': 'main checkout work\n' });
  const r = await sweepBorrows(main, opts(), {
    afterPick: () => {
      fs.renameSync(wt, `${wt}.moved`);
      fs.symlinkSync(main, wt);
    },
  });
  assert.deepEqual(r.reclaimed, []);
  assert.equal(fs.readFileSync(path.join(main, 'mine.txt'), 'utf8'), 'main checkout work\n');
  assert.equal(sh(main, 'git rev-parse --abbrev-ref HEAD'), 'main');
});

test("a dead script's record left in a folder someone switched to their own branch never touches their rebase", async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_BORROW_PID=999999 THREADBEAR_BORROW_SCRATCH=1');
  sh(wt, 'git checkout -q -b feature');
  commit(wt, { 'README.md': 'feature\n' }, 'Feature');
  commit(main, { 'README.md': 'main\n' }, 'Main');
  sh(wt, 'git rebase -q main >/dev/null 2>&1 || true');
  assert.ok(fs.existsSync(path.join(admin(wt), 'rebase-merge')), 'a conflicted rebase in progress');
  const r = await sweepBorrows(main, opts({ now: Date.now() + 9 * DAY }));
  assert.deepEqual(r.reclaimed, []);
  assert.ok(fs.existsSync(path.join(admin(wt), 'rebase-merge')), 'their rebase is still there');
});

test('an orphan borrow branch whose work is only on its upstream, not main, is kept', async () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  sh(root, 'git init -q --bare -b main up.git');
  sh(main, `git remote add origin ${path.join(root, 'up.git')} && git push -q origin main`);
  sh(main, 'git checkout -q -b thread/borrow-slot-9-20261101-000000');
  commit(main, { 'runner/pushed.ts': '1\n' }, 'Pushed only');
  sh(main, 'git push -q -u origin thread/borrow-slot-9-20261101-000000 && git checkout -q main');
  const r = await sweepBorrows(main, opts());
  assert.deepEqual(r.branches, []);
  assert.notEqual(sh(main, 'git branch --list thread/borrow-slot-9-20261101-000000'), '');
});

test("borrow-worktree.sh passes over slots git still has registered after their folder went", () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const threads = path.join(root, 'proj-threads');
  for (let n = 1; n <= 6; n++) {
    sh(main, `git worktree add -q --detach ${path.join(threads, `slot-${n}`)} main`);
    fs.rmSync(path.join(threads, `slot-${n}`), { recursive: true });
  }
  assert.equal(borrow(main), path.join(threads, 'slot-7'));
});

test('a give-back stopped after its detach, record still there, goes back after a quiet day', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=gone');
  const branch = branchOf(wt);
  sh(wt, 'git checkout -q --detach');
  const early = await sweepBorrows(main, opts({ thread: () => 'archived' }));
  assert.deepEqual(early.reclaimed, []);
  assert.deepEqual(early.branches, [], 'still named by the borrow record');
  const later = await sweepBorrows(main, opts({ thread: () => 'archived', now: Date.now() + DAY + 60_000 }));
  assert.deepEqual(later.reclaimed.map((x) => x.path), [wt]);
  assert.deepEqual(later.branches, [branch], 'the record went with the borrow');
});

test('a thread brought back while the sweep works keeps its borrow', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-1');
  const branch = branchOf(wt);
  let state: 'archived' | 'open' = 'archived';
  const r = await sweepBorrows(main, opts({ thread: () => state }), { beforeDetach: () => void (state = 'open') });
  assert.deepEqual(r.reclaimed, []);
  assert.equal(branchOf(wt), branch);
});

test('a borrow landed under new commit ids (a group check rebased it) goes back too', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=gone');
  commit(wt, { 'runner/b.ts': '2\n' }, 'Landed by patch');
  commit(main, { 'runner/other.ts': '1\n' }, 'Someone else first');
  sh(main, `git cherry-pick $(git -C ${wt} rev-parse HEAD) >/dev/null`);
  const r = await sweepBorrows(main, opts({ thread: () => 'archived' }));
  assert.deepEqual(r.reclaimed.map((x) => x.path), [wt]);
});

test('borrow-worktree.sh passes over a spare with edits to tracked files, keeping them', () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-1');
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  write(wt, { 'README.md': 'someone is working here\n' });
  const next = borrow(main, 'THREADBEAR_THREAD_ID=t-2');
  assert.notEqual(next, wt);
  assert.equal(fs.readFileSync(path.join(wt, 'README.md'), 'utf8'), 'someone is working here\n');
});

// Codex's review, 21 Nov: between claiming a spare (its lock renamed away)
// and checking out its branch, the folder is detached and unlocked, which
// the sweep took for a spare claimed and never set up after a quiet day,
// and locked back into the pool under the thread setting it up.
test('a spare being set up after its claim is not taken back; one claimed and left is, after a quiet day', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-1');
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  const a = admin(wt);
  const later = Date.now() + 9 * DAY;
  const claim = path.join(a, `locked.claimed-4242-${Date.now()}`);
  fs.renameSync(path.join(a, 'locked'), claim);
  fs.utimesSync(claim, new Date(later), new Date(later));
  const mid = await sweepBorrows(main, opts({ now: later }));
  assert.deepEqual(mid.reclaimed, []);
  assert.ok(!isLocked(main, wt), 'left to its claimer');
  // Its claimer gone, the claim a day old: back in the pool.
  const after = await sweepBorrows(main, opts({ now: later + DAY + 60_000 }));
  assert.deepEqual(after.reclaimed.map((r) => r.to), ['spare']);
  assert.ok(isLocked(main, wt));
});

// 23 Nov 2026: the Canvas thread borrowed slot-32, moved itself there, and
// stayed after giving it back; the next borrow lent slot-32 to another
// thread, and the Canvas thread committed on that borrower's branch.
test('borrow-worktree.sh never lends a slot an open thread works in, nor makes one at a path its record names', () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const home = path.join(root, 'runner-home');
  const record = (id: string, cwd: string, extra: Record<string, unknown> = {}) => write(home, { [`threads/${id}/thread.json`]: JSON.stringify({ id, cwd, ...extra }, null, 1) });
  const env = `THREADBEAR_RUNNER_HOME='${home}'`;
  const wt = borrow(main, `${env} THREADBEAR_THREAD_ID=canvas-1`);
  record('canvas-1', path.join(wt, 'desktop'));
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  const next = borrow(main, `${env} THREADBEAR_THREAD_ID=other-1`);
  assert.notEqual(next, wt, 'not the slot the open thread is in');
  assert.ok(isLocked(main, wt), 'left a spare');
  // A slot number whose folder went, still an open thread's folder.
  const gone = path.join(root, 'proj-threads', 'slot-9');
  record('gone-1', gone);
  for (let n = 3; n <= 8; n++) fs.mkdirSync(path.join(root, 'proj-threads', `slot-${n}`), { recursive: true });
  assert.equal(borrow(main, `${env} THREADBEAR_THREAD_ID=other-2`), path.join(root, 'proj-threads', 'slot-10'));
  // Archived, the thread works nowhere: the slot goes to the next borrow.
  record('canvas-1', path.join(wt, 'desktop'), { archivedAt: new Date().toISOString() });
  assert.equal(borrow(main, `${env} THREADBEAR_THREAD_ID=other-3`), wt);
});

test("borrow-worktree.sh counts a thread whose folder is a link into the slot, and takes no spare when a record can't be read", () => {
  const { root, main } = makeRepo();
  addBorrowScript(main);
  const home = path.join(root, 'runner-home');
  const env = `THREADBEAR_RUNNER_HOME='${home}'`;
  const wt = borrow(main, `${env} THREADBEAR_THREAD_ID=canvas-1`);
  const link = path.join(root, 'canvas-link');
  fs.symlinkSync(wt, link);
  write(home, { 'threads/canvas-1/thread.json': JSON.stringify({ id: 'canvas-1', cwd: link }) });
  assert.match(sh(main, `./borrow-worktree.sh --give-back ${wt}`), /is a spare again/);
  assert.notEqual(borrow(main, `${env} THREADBEAR_THREAD_ID=other-1`), wt);
  write(home, { 'threads/canvas-1/thread.json': JSON.stringify({ id: 'canvas-1', cwd: link, archivedAt: 'x' }), 'threads/broken-1/thread.json': '{"id": "broken' });
  assert.notEqual(borrow(main, `${env} THREADBEAR_THREAD_ID=other-2`), wt, 'a record it can\'t read might be a thread in the spare');
  assert.ok(isLocked(main, wt));
  fs.rmSync(path.join(home, 'threads', 'broken-1'), { recursive: true });
  assert.equal(borrow(main, `${env} THREADBEAR_THREAD_ID=other-3`), wt);
});

test('when worktree remove fails after branch -D past MAX_SPARES, sweepBorrows restores both BORROW_FILE and the borrow branch', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  // Borrow wt FIRST, then fill all MAX_SPARES (6) slots so wt hits `worktree remove`.
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-fail');
  const extras: string[] = [];
  for (let i = 0; i < 6; i++) extras.push(borrow(main, `THREADBEAR_THREAD_ID=fill-${i}`));
  for (const e of extras) assert.match(sh(main, `./borrow-worktree.sh --give-back ${e}`), /is a spare again/);

  const branch = branchOf(wt);
  const a = admin(wt);
  const beforeRecord = fs.readFileSync(path.join(a, BORROW_FILE), 'utf8');

  // Drop an untracked file right before `worktree remove` (without --force) so
  // removal fails after BORROW_FILE and the branch were deleted.
  const r = await sweepBorrows(main, opts({ thread: () => 'archived' }), {
    beforeFinalize: () => write(wt, { 'late-untracked.txt': 'appeared mid-finalize\n' }),
  });
  assert.deepEqual(r.reclaimed, []);
  assert.ok(r.skipped.some((s) => s.path === wt && s.why === "git couldn't lock or remove it"));
  assert.equal(fs.readFileSync(path.join(a, BORROW_FILE), 'utf8'), beforeRecord, 'BORROW_FILE restored atomically');
  assert.equal(branchOf(wt), branch, 'deleted borrow branch restored and checked out');
});

test('when another sweeper locks the slot right before finalize, abortReclaim fails closed without rewriting BORROW_FILE or switching branch', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-race');
  const a = admin(wt);

  const r = await sweepBorrows(main, opts({ thread: () => 'archived' }), {
    beforeFinalize: () => {
      sh(main, `git worktree lock --reason 'threadbear spare' '${wt}'`);
    },
  });
  assert.deepEqual(r.reclaimed, []);
  assert.ok(isLocked(main, wt), 'stays locked as spare');
  assert.equal(fs.existsSync(path.join(a, BORROW_FILE)), false, 'must not write stale BORROW_FILE into locked spare');
  assert.equal(branchOf(wt), 'HEAD', 'stays detached as a locked spare');
});

test('a borrowing thread reopened after branch -D gets its borrow branch restored instead of staying detached', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-reopen');
  const branch = branchOf(wt);
  let state: 'archived' | 'open' = 'archived';

  const r = await sweepBorrows(main, opts({ thread: () => state }), {
    beforeFinalCheck: () => { state = 'open'; },
  });
  assert.deepEqual(r.reclaimed, []);
  assert.equal(branchOf(wt), branch, 'reopened thread gets its borrow branch back');
});

test('a borrowing thread that reopens and writes an edit right before detach keeps its branch checked out and alive', async () => {
  const { main } = makeRepo();
  addBorrowScript(main);
  const wt = borrow(main, 'THREADBEAR_THREAD_ID=t-reopen-edit');
  const branch = branchOf(wt);
  let calls = 0;

  const r = await sweepBorrows(main, opts({
    thread: () => {
      calls++;
      if (calls === 2) write(wt, { 'reopened-edit.txt': 'first edit after reopen\n' });
      return calls <= 2 ? 'archived' : 'open';
    },
  }));
  assert.deepEqual(r.reclaimed, []);
  assert.ok(r.skipped.some((s) => s.path === wt && s.why === 'it has changes or untracked files'));
  assert.equal(branchOf(wt), branch, 'branch restored instead of detached HEAD');
  assert.ok(sh(main, `git rev-parse --verify refs/heads/${branch}`), 'branch ref not deleted by orphan-branch pass');
  assert.equal(fs.readFileSync(path.join(wt, 'reopened-edit.txt'), 'utf8'), 'first edit after reopen\n');
});
