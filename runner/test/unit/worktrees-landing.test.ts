// worktrees: tb land (helpers/worktrees-harness.ts says why it's several files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { land, overwrittenFiles } from '../../src/worktrees.ts';
import { PATCH, capture, commit, holdUntil, makeBranch, makeRepo, runTb, sh, startTb, until, write } from '../helpers/worktrees-harness.ts';

// --------------------------------------------------------------- landing

test('the Land chip can wait beyond the ordinary command timeout', async () => {
  const h = makeHarness(undefined, {}, { actionShell: ['/bin/sh', '-c'], actionTimeoutMs: 20 });
  const { thread } = h.runner.create({ text: 'Go', accountId: 'claude-3', cwd: tmpDir() });
  const action = { id: 'worktree.land', title: 'Land', kind: 'command' as const, patch: 'worktree', command: 'sleep 0.1; echo checked' };
  h.runner.worktreeAction = () => action;
  assert.equal((await h.runner.runAction(thread.id, action.id)).ok, true);
  // A project action cannot opt into the built-in landing's longer limit.
  h.runner.worktreeAction = () => ({ ...action, patch: 'project' });
  assert.equal((await h.runner.runAction(thread.id, action.id)).ok, false);
});

test("a thread moved out of its worktree still lands it from the Land chip", async () => {
  const h = makeHarness();
  const w = { repo: 'proj', mainCheckout: '/r/proj', path: '/r/proj-threads/slot-1', branch: 'thread/abcd1234', base: 'x', patchFile: 'p.ts' };
  // Even from a folder inside it, which may be a sub-agent's checkout.
  assert.equal(h.runner.worktreeAction({ cwd: '/r/proj-threads/slot-1/.claude/worktrees/agent-1', worktree: w } as never)?.folder, w.path);
  assert.equal(h.runner.worktreeAction({ cwd: '/elsewhere', worktree: w } as never)?.folder, w.path);
});

test('land serializes separate CLIs before rebasing, so each checks the commit it lands once', async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "./check.sh" }`));
  commit(main, { 'check.sh': `#!/bin/sh
echo checked >> '${root}/checks'
if test -f first.txt && ! test -f second.txt; then
  touch '${root}/checking'
  ${holdUntil(`${root}/release`)}
fi
if test -f second.txt; then test -f first.txt && test "$1" = --latest; fi
` }, 'Add check');
  sh(main, 'chmod +x check.sh && git add check.sh && git commit -qm executable');
  const a = makeBranch(main, 'first');
  const b = makeBranch(main, 'second');
  commit(a.path, { 'first.txt': 'first\n', '.threadbear/patches/checks.ts': PATCH(`{ check: "./check.sh --latest" }`) }, 'First');
  commit(b.path, { 'second.txt': 'second\n' }, 'Second');
  const env = { THREADBEAR_HOME: path.join(root, 'no-runner'), THREADBEAR_THREAD_ID: undefined };
  const first = runTb(['land'], a.path, env);
  let second: ReturnType<typeof startTb> | undefined;
  // Released however the waits end, so neither CLI is left holding.
  try {
    await until(() => fs.existsSync(path.join(root, 'checking')), 'first check');
    second = startTb(['land'], b.path, env);
    await until(() => second!.output().includes('Waiting for another landing'), 'second CLI waiting for landing');
  } finally {
    write(root, { release: '' });
  }
  const [one, two] = await Promise.all([first, second.done]);
  assert.equal(one.code, 0, one.out);
  assert.equal(two.code, 0, two.out);
  assert.match(two.out, /Waiting for another landing/);
  assert.equal(fs.readFileSync(path.join(root, 'checks'), 'utf8'), 'checked\nchecked\n');
  assert.equal(sh(main, 'git rev-parse main'), sh(b.path, 'git rev-parse HEAD'));
  assert.ok(fs.existsSync(path.join(main, 'first.txt')));
  assert.ok(fs.existsSync(path.join(main, 'second.txt')));
});

test('land refuses a branch changed by the check instead of merging an unchecked commit', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'first.txt': 'first\n' }, 'First');
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land({ ...t, check: 'echo unchecked > extra.txt && git add extra.txt && git commit -qm unchecked' }, c.opts), 1);
  assert.match(c.err.join('\n'), /changed while the check ran/);
  assert.equal(sh(main, 'git rev-parse main'), before);
});

// The landing runs in a process of its own (land-detach.ts): on 18 Nov an
// agent's two-hour limit killed a holder a few minutes into a group check of
// nine, and all nine were lost. Killing the tb that was run, and everything in
// its process group, now leaves the check to finish and land, then the lock
// goes.
test('a CLI killed during its check still lands, and the lock goes once it has', async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "touch ../checking; ${holdUntil('../release')}" }`));
  const t = makeBranch(main);
  commit(t.path, { 'first.txt': 'first\n' }, 'First');
  const env = { THREADBEAR_HOME: path.join(root, 'no-runner'), THREADBEAR_THREAD_ID: undefined };
  const first = startTb(['land'], t.path, env);
  let next: Promise<number> | undefined;
  try {
    await until(() => fs.existsSync(path.join(t.path, '../checking')), 'CLI checking');
    // As a tool's time limit does: a signal first, then the whole group.
    first.child.kill('SIGTERM');
    const { code, out } = await first.done;
    assert.equal(code, 143, out);
    assert.match(out, /stopped \(SIGTERM\) during its check, which carries on in a process of its own/);
    try { process.kill(-first.child.pid!, 'SIGKILL'); } catch { /* gone */ }
    // Waits for it, then has nothing left to land.
    const c = capture();
    next = land(t, c.opts);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!fs.existsSync(path.join(main, 'first.txt')), 'not landed before its check passes');
  } finally {
    write(path.dirname(t.path), { release: '' });
  }
  assert.equal(await next, 0);
  assert.ok(fs.existsSync(path.join(main, 'first.txt')), 'landed by the check the killed tb started');
  assert.equal(sh(main, 'git rev-parse main'), sh(t.path, 'git rev-parse HEAD'));
});

test('land refuses tracked edits made by the check, and releases the lock on failure', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'first.txt': 'first\n' }, 'First');
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land({ ...t, check: 'echo edited > first.txt' }, c.opts), 1);
  assert.match(c.err.join('\n'), /changed while the check ran/);
  assert.equal(sh(main, 'git rev-parse main'), before);
  sh(t.path, 'git restore first.txt');
  assert.equal(await land(t, capture().opts), 0);
});

// A release collects Important: with git's trailer parser, which only reads
// a message's last paragraph (9 Nov: seven security fixes went out unflagged).
test('land refuses an Important: line git does not read as a trailer, and lands one it does', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  write(t.path, { 'first.txt': 'first\n' });
  sh(t.path, `git add -A && git commit -q -m "Fix one" -m "Body." -m "Important: something a fork should hear" -m "Co-Authored-By: A <a@example.com>"`);
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land(t, c.opts), 1);
  assert.match(c.err.join('\n'), /Fix one/);
  assert.match(c.err.join('\n'), /same last paragraph as Co-Authored-By/);
  assert.equal(sh(main, 'git rev-parse main'), before);
  // Fixed: Important: beside Co-Authored-By in the last paragraph.
  sh(t.path, `git commit -q --amend -m "Fix one" -m "Body." -m "Important: something a fork should hear
Co-Authored-By: A <a@example.com>"`);
  assert.equal(sh(t.path, `git log -1 --format='%(trailers:key=Important,valueonly)'`), 'something a fork should hear');
  const ok = capture();
  assert.equal(await land(t, ok.opts), 0, ok.err.join('\n'));
});

test('land ignores commits with no Important: line and ones already on main', async () => {
  const { main } = makeRepo();
  sh(main, `git commit -q --allow-empty -m "Old" -m "Important: old and misplaced" -m "Co-Authored-By: A <a@example.com>"`);
  const t = makeBranch(main);
  commit(t.path, { 'first.txt': 'first\n' }, 'First');
  const c = capture();
  assert.equal(await land(t, c.opts), 0, c.err.join('\n'));
});

test('tb land refuses a check patch that cannot load after rebasing', async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "true" }`));
  const t = makeBranch(main);
  commit(t.path, { 'first.txt': 'first\n' }, 'First');
  commit(main, { '.threadbear/patches/checks.ts': 'export default { worktree: { check: ' }, 'Broken check');
  const before = sh(main, 'git rev-parse main');
  const result = await runTb(['land'], t.path, { THREADBEAR_HOME: path.join(root, 'no-runner'), THREADBEAR_THREAD_ID: undefined });
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /Couldn't read the repo's patches for its check/);
  assert.equal(sh(main, 'git rev-parse main'), before);
});

test('land refuses untracked inputs created during validation', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'first.txt': 'first\n' }, 'First');
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land({ ...t, check: 'echo extra > extra.txt' }, c.opts), 1);
  assert.match(c.err.join('\n'), /changed while the check ran/);
  assert.equal(sh(main, 'git rev-parse main'), before);
});

test('land: rebases on main, runs the check in the worktree, fast-forwards main and says what landed', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'runner/b.ts': 'export const b = 2;\n' }, 'Add b');
  // main moved on meanwhile, in another file.
  commit(main, { 'other.txt': 'x\n' }, 'Other work');
  const c = capture();
  const code = await land({ ...t, check: 'test -f runner/b.ts && test -f other.txt && echo checked' }, c.opts);
  assert.equal(code, 0, c.err.join('\n'));
  assert.deepEqual(c.err, []);
  assert.equal(c.out[0], 'Running the check: test -f runner/b.ts && test -f other.txt && echo checked');
  assert.match(c.out[1], /^The check passed \(\d+ s\)\.$/);
  assert.equal(c.out[2], `Landed on main in ${main}:`);
  assert.match(c.out[3], /^[0-9a-f]+ Add b$/);
  assert.equal(c.out.length, 4, 'only what landed, not main\'s own commit');
  assert.equal(sh(main, 'git log -1 --format=%s main'), 'Add b');
  assert.ok(fs.existsSync(path.join(main, 'runner/b.ts')), "main's working tree has it");
  assert.equal(sh(main, 'git rev-parse main'), sh(t.path, 'git rev-parse HEAD'));

  // The thread carries on: the next land lands only what's new.
  const again = capture();
  assert.equal(await land(t, again.opts), 0);
  assert.deepEqual(again.out, [`Nothing to land: ${t.branch} has no commits that aren't on main.`]);
  commit(t.path, { 'runner/c.ts': '3\n' }, 'Add c');
  const third = capture();
  assert.equal(await land(t, third.opts), 0);
  assert.equal(third.out.length, 2);
  assert.match(third.out[1], /Add c$/);
});

test('land refuses with uncommitted changes in the worktree, and says which files', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'runner/b.ts': '2\n' }, 'Add b');
  write(t.path, { 'README.md': 'changed\n', 'new.txt': 'untracked\n' });
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land({ ...t, check: 'touch ran-check' }, c.opts), 1);
  const text = c.err.join('\n');
  assert.match(text, new RegExp(`^There are uncommitted changes in ${t.path}, so nothing landed:\n  M README.md\n  \\?\\? new.txt\nCommit them`));
  assert.equal(sh(main, 'git rev-parse main'), before);
  assert.ok(!fs.existsSync(path.join(t.path, 'ran-check')), 'the check never ran');
});

test('land: a rebase conflict is undone and names the files', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'README.md': 'one\nTWO from the thread\nthree\n' }, 'Thread edit');
  commit(main, { 'README.md': 'one\nTWO on main\nthree\n' }, 'Main edit');
  const branchBefore = sh(t.path, 'git rev-parse HEAD');
  const mainBefore = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land(t, c.opts), 1);
  const text = c.err.join('\n');
  assert.match(text, /^Rebasing thread\/abcd1234 on main ran into conflicts in:\n  README.md\nThe rebase was undone/);
  assert.match(text, /run tb land again\.$/);
  assert.equal(sh(t.path, 'git rev-parse HEAD'), branchBefore, 'the branch is as it was');
  assert.equal(sh(t.path, 'git status --porcelain'), '', 'no rebase left in progress');
  assert.equal(sh(main, 'git rev-parse main'), mainBefore);
});

test("land never rebases a branch with a merge on it (Mike's release), so his commits keep their ids", async () => {
  const { main } = makeRepo();
  // Mike's release: a commit of his that main doesn't have.
  sh(main, 'git checkout -q -b alex && echo his > his.txt && git add his.txt && git commit -qm "Alex\'s change" && git checkout -q main');
  const his = sh(main, 'git rev-parse alex');
  const t = makeBranch(main);
  sh(t.path, 'git merge -q --no-ff --no-edit alex');
  const c = capture();
  assert.equal(await land(t, c.opts), 0, c.err.join('\n'));
  sh(main, `git merge-base --is-ancestor ${his} main`);
  assert.equal(c.out.length, 2, 'what landed is the merge, not each of his commits');
  assert.match(c.out[1], /Merge branch 'alex'/);

  // Main moved meanwhile: main is merged in, still no rebase.
  sh(main, 'git checkout -q alex && echo more > more.txt && git add more.txt && git commit -qm "More of his" && git checkout -q main');
  const more = sh(main, 'git rev-parse alex');
  sh(t.path, 'git merge -q --no-ff --no-edit alex');
  commit(main, { 'other.txt': 'x\n' }, 'Other work');
  const again = capture();
  assert.equal(await land(t, again.opts), 0, again.err.join('\n'));
  sh(main, `git merge-base --is-ancestor ${more} main`);
  assert.ok(fs.existsSync(path.join(main, 'other.txt')) && fs.existsSync(path.join(main, 'more.txt')));
});

test('land: a commit that changes no file lands without running the check', async () => {
  // Ville's fork, 21 Nov: an empty commit (a trailer only) waited for a full
  // check that couldn't find anything.
  const { main } = makeRepo();
  const t = makeBranch(main);
  sh(t.path, 'git commit -q --allow-empty -m "Ports: nothing changes"');
  const c = capture();
  assert.equal(await land({ ...t, check: 'echo ran > ../check-ran; exit 1' }, c.opts), 0, c.err.join('\n'));
  assert.equal(c.out[0], 'No file changes from main, so it lands without the check.');
  assert.equal(c.out[1], `Landed on main in ${main}:`);
  assert.ok(!fs.existsSync(path.join(t.path, '..', 'check-ran')), 'the check never ran');
  assert.equal(sh(main, 'git log -1 --format=%s main'), 'Ports: nothing changes');

  // A commit that changes something still runs it.
  commit(t.path, { 'runner/b.ts': '2\n' }, 'Add b');
  const again = capture();
  assert.equal(await land({ ...t, check: 'exit 3' }, again.opts), 1);
  assert.match(again.err.join('\n'), /The check failed \(exit 3\)/);
});

test('land: a failing check stops it with the last lines of output, and main stays put', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'runner/b.ts': '2\n' }, 'Add b');
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  const check = 'for i in $(seq 1 60); do echo line $i; done; echo "1 test failed" >&2; exit 3';
  assert.equal(await land({ ...t, check }, c.opts), 1);
  const text = c.err.join('\n');
  assert.match(text, /^The check failed \(exit 3\), so main wasn't touched\. The last lines of its output:\n\n/);
  assert.match(text, /line 60\n1 test failed\n\nFix it, commit, and run tb land again\.$/);
  assert.doesNotMatch(text, /line 1\n/, 'only the end of a long output');
  assert.equal(sh(main, 'git rev-parse main'), before);
});

test("land refuses when main's checkout has uncommitted changes in files it would change, and leaves them", async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'README.md': 'one\ntwo\nthree\nfour\n' }, 'Thread edit');
  write(main, { 'README.md': 'someone else is editing\n' });
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land(t, c.opts), 1);
  assert.equal(
    c.err.join('\n'),
    `The main checkout at ${main} has uncommitted changes in files this would change, so nothing landed:\n  README.md\n` +
      'Commit or move those changes there (someone else may be working on them), then run tb land again.',
  );
  assert.equal(sh(main, 'git rev-parse main'), before);
  assert.equal(fs.readFileSync(path.join(main, 'README.md'), 'utf8'), 'someone else is editing\n');
  // Changes elsewhere in main's checkout don't stand in the way.
  write(main, { 'README.md': 'one\ntwo\nthree\n', 'scratch.txt': 'mine\n' });
  sh(main, 'git checkout -- README.md');
  assert.equal(await land(t, capture().opts), 0);
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Thread edit');
});

test('land --dry-run does the checks and says what would land, without moving main', async () => {
  const { main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'runner/b.ts': '2\n' }, 'Add b');
  const before = sh(main, 'git rev-parse main');
  const c = capture();
  assert.equal(await land({ ...t, check: 'true' }, { ...c.opts, dryRun: true }), 0);
  assert.equal(c.out.at(-2), `Would land on main in ${main}:`);
  assert.match(c.out.at(-1)!, /Add b$/);
  assert.equal(sh(main, 'git rev-parse main'), before);
});

test('overwrittenFiles reads both of git\'s refusals', () => {
  const text =
    'error: Your local changes to the following files would be overwritten by merge:\n\tREADME.md\n\tsrc/a.ts\nPlease commit your changes or stash them before you merge.\n' +
    'error: The following untracked working tree files would be overwritten by merge:\n\tnew.txt\nPlease move or remove them before you merge.\nAborting\n';
  assert.deepEqual(overwrittenFiles(text), ['README.md', 'src/a.ts', 'new.txt']);
});
