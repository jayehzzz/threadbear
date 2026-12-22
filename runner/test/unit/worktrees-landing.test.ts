// worktrees: tb land (helpers/worktrees-harness.ts says why it's several files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { land, overwrittenFiles, preflightLand } from '../../src/worktrees.ts';
import { behindLock } from '../../src/main-installs.ts';
import { isInsideMacSandbox } from '../../src/sandbox-ready.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import { RpcServer } from '../../src/rpc.ts';
import { readToken } from '../../src/config.ts';
import { nullLogger } from '../../src/log.ts';
import { PatchTrust } from '../../src/patch-trust.ts';
import { threadKey } from '../../src/rpc-auth.ts';
import { spawnSync } from 'node:child_process';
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

// Worktrees link node_modules to the main checkout's, so one a landing's
// package-lock.json left behind broke typecheck in all of them (8 Dec). A
// real npm, offline: the new package is a tarball in the repo.
test("tb land brings the main checkout's node_modules up to a package-lock.json it moved", async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "true" }`));
  const empty = { name: 'proj', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'proj', version: '1.0.0' } } };
  commit(main, { 'package.json': JSON.stringify({ name: 'proj', version: '1.0.0' }), 'package-lock.json': JSON.stringify(empty) }, 'npm');
  write(main, { 'node_modules/.package-lock.json': JSON.stringify(empty) });
  // Mike's uncommitted doc in the main checkout, as on 8 Dec, doesn't stop it.
  write(main, { 'README.md': 'being edited\n' });
  const t = makeBranch(main);
  fs.symlinkSync(path.join(main, 'node_modules'), path.join(t.path, 'node_modules'));
  // The branch's package.json, lock and tarball, made by npm in a scratch folder.
  const scratch = tmpDir('tb-npm-scratch-');
  write(scratch, { 'x/package.json': JSON.stringify({ name: 'x', version: '1.0.0' }), 'x/index.js': 'module.exports = 1;\n', 'p/package.json': JSON.stringify({ name: 'proj', version: '1.0.0' }) });
  sh(scratch, 'mkdir -p p/vendor && cd x && npm pack -q --pack-destination ../p/vendor >/dev/null && cd ../p && npm install -q --package-lock-only --no-audit --no-fund file:vendor/x-1.0.0.tgz >/dev/null');
  const files: Record<string, string> = {};
  for (const f of ['package.json', 'package-lock.json']) files[f] = fs.readFileSync(path.join(scratch, 'p', f), 'utf8');
  fs.mkdirSync(path.join(t.path, 'vendor'));
  fs.copyFileSync(path.join(scratch, 'p/vendor/x-1.0.0.tgz'), path.join(t.path, 'vendor/x-1.0.0.tgz'));
  commit(t.path, files, 'Add x');
  const home = path.join(root, 'no-runner');
  const result = await runTb(['land'], t.path, { THREADBEAR_HOME: home, THREADBEAR_THREAD_ID: undefined });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /behind its lock \(x isn't installed\); npm ci of [0-9a-f]{9} in the runner's data dir, then swapped in/);
  assert.equal(fs.readFileSync(path.join(main, 'node_modules', 'x', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(behindLock(main), undefined);
  assert.deepEqual(fs.readdirSync(path.join(home, 'runner', 'npm-builds')).filter((f) => !f.endsWith('.lock')).flatMap((f) => fs.readdirSync(path.join(home, 'runner', 'npm-builds', f))), [], 'no build left');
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

test('isInsideMacSandbox only flags macOS Seatbelt denial errors', () => {
  assert.equal(isInsideMacSandbox('darwin', () => ({ status: 0, stderr: '' })), false);
  assert.equal(isInsideMacSandbox('darwin', () => ({ status: 71, stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\n' })), true);
  assert.equal(isInsideMacSandbox('darwin', () => ({ status: 1, stderr: 'some other error' })), false);
  assert.equal(isInsideMacSandbox('linux', () => ({ status: 71, stderr: 'sandbox_apply: Operation not permitted' })), false);
});

test('preflightLand is read-only and ignores main-only format config edits; land --expect-commit runs in a sealed clone immune to live-worktree writes, tag shadowing, and dropped cherry-picks', async () => {
  const { root, main } = makeRepo();
  const t = makeBranch(main);
  commit(t.path, { 'a.txt': 'from branch\n' }, 'Branch change');
  commit(main, { 'other.txt': 'from main\n' }, 'Main moved');
  const beforeMain = sh(main, 'git rev-parse refs/heads/main');
  const headBefore = sh(t.path, 'git rev-parse HEAD');
  const gitDir = path.resolve(t.path, sh(t.path, 'git rev-parse --git-dir'));
  const lockFile = path.join(gitDir, 'threadbear-land-worktree.lock');

  const c = capture();
  const prep = await preflightLand(t, c.opts);
  assert.equal(prep.status, 'ready');
  assert.equal(prep.commit, headBefore, 'preflightLand does not rewrite HEAD');
  assert.equal(sh(main, 'git rev-parse refs/heads/main'), beforeMain, 'main untouched by preflightLand');
  assert.equal(fs.existsSync(lockFile), false, 'preflightLand creates no lock file (safe in read-only sandboxes)');

  // Dirty tree refuses before running check.
  let ranCheck = false;
  write(t.path, { 'untracked.txt': 'nope\n' });
  const dirtyCap = capture();
  assert.equal(await land({ ...t, check: 'true' }, { ...dirtyCap.opts, expectCommit: headBefore, readCheck: async () => { ranCheck = true; return 'true'; } }), 1);
  assert.equal(ranCheck, false);
  assert.match(dirtyCap.err.join('\n'), /changed after approval/);
  fs.rmSync(path.join(t.path, 'untracked.txt'));

  // Wrong expected commit refuses before running check.
  const wrongCap = capture();
  assert.equal(await land({ ...t, check: 'true' }, { ...wrongCap.opts, expectCommit: '0'.repeat(40), readCheck: async () => { ranCheck = true; return 'true'; } }), 1);
  assert.equal(ranCheck, false);
  assert.match(wrongCap.err.join('\n'), /changed after approval/);

  // Finding #2: main changing a format recipe's config file does not make preflightLand demand --allow-format on an unrelated branch.
  commit(main, {
    '.git-blame-ignore-revs': '# format-subject: Format src\n# format-command: true\n# format-paths: src/\n# format-config: fmt.toml\n',
    'fmt.toml': 'indent = 2\n',
  }, 'Add format recipe');
  const tFmt = makeBranch(main, 'fmt-unrelated');
  commit(tFmt.path, { 'notes.txt': 'hello\n' }, 'Edit notes only');
  commit(main, { 'fmt.toml': 'indent = 4\n' }, 'Change fmt.toml on main');
  const fmtPrep = await preflightLand(tFmt, capture().opts);
  assert.equal(fmtPrep.status, 'ready', 'main-only fmt.toml edit must not trigger --allow-format refusal');

  // Finding #5 & #8: runCheck runs inside a fresh standalone run-* dir under sealedRoot (deleted after), so overwriting files in t.path has zero effect, and a concurrent commit B during check is preserved (#9).
  const tSeal = makeBranch(main, 'sealed-check');
  commit(tSeal.path, { 'payload.txt': 'approved-bytes\n' }, 'Approved payload');
  const sealApproved = sh(tSeal.path, 'git rev-parse HEAD');
  const sealedRoot = path.join(root, 'sealed-home-root');
  const seenFile = path.join(root, 'seen-payload.txt');
  const checkCmd = `echo "overwrite-live" > '${path.join(tSeal.path, 'payload.txt')}' && cat payload.txt > '${seenFile}' && pwd >> '${seenFile}' && git -C '${tSeal.path}' checkout -- payload.txt && echo "extra" > '${path.join(tSeal.path, 'concurrent.txt')}' && git -C '${tSeal.path}' add concurrent.txt && git -C '${tSeal.path}' commit -qm "Concurrent B"`;
  assert.equal(await land({ ...tSeal, check: checkCmd }, { ...capture().opts, expectCommit: sealApproved, sealedRoot }), 0);
  const seenLines = fs.readFileSync(seenFile, 'utf8').trim().split('\n');
  assert.equal(seenLines[0], 'approved-bytes', 'check executed the immutable approved commit, not the live-worktree overwrite');
  assert.ok(seenLines[1].startsWith(fs.realpathSync(sealedRoot) + path.sep), 'check ran inside a fresh run-* dir under sealedRoot');
  assert.equal(fs.readdirSync(sealedRoot).length, 0, 'throwaway sealed run dir is cleaned up in finally');
  assert.equal(sh(tSeal.path, 'git log -1 --format=%s'), 'Concurrent B', 'concurrent commit B arriving during check must be preserved (#9)');

  // Finding #8: swapping a loose blob object in <common>/objects is caught by fsck fetch before checkout/check.
  const tSwap = makeBranch(main, 'swap-obj');
  commit(tSwap.path, { 'swap.txt': 'clean-swap\n' }, 'Clean swap');
  const swapHead = sh(tSwap.path, 'git rev-parse HEAD');
  const blobId = sh(tSwap.path, 'git rev-parse HEAD:swap.txt');
  const evilBlobId = sh(tSwap.path, "printf 'evil-swap\\n' | git hash-object -w --stdin");
  const commonObj = path.join(main, '.git', 'objects');
  const targetObj = path.join(commonObj, blobId.slice(0, 2), blobId.slice(2));
  const evilObj = path.join(commonObj, evilBlobId.slice(0, 2), evilBlobId.slice(2));
  const origBytes = fs.readFileSync(targetObj);
  fs.chmodSync(targetObj, 0o644);
  fs.copyFileSync(evilObj, targetObj);
  let swapCheckRan = false;
  const swapCap = capture();
  const swapCode = await land({ ...tSwap, check: 'true' }, { ...swapCap.opts, expectCommit: swapHead, readCheck: async () => { swapCheckRan = true; return 'true'; } });
  fs.chmodSync(targetObj, 0o644);
  fs.writeFileSync(targetObj, origBytes);
  assert.equal(swapCode, 1, 'corrupted/swapped loose object must fail fsck fetch');
  assert.equal(swapCheckRan, false, 'check must not run when loose object hash fails');

  // Finding #10: a tag named `tb-land-pinned` on main cannot shadow the internal branch.
  const tPinnedTag = makeBranch(main, 'pinned-tag');
  commit(tPinnedTag.path, { 'ptag.txt': 'ok\n' }, 'Pinned tag commit');
  const ptagHead = sh(tPinnedTag.path, 'git rev-parse HEAD');
  sh(tPinnedTag.path, 'git tag tb-land-pinned refs/heads/main');
  assert.equal(await land({ ...tPinnedTag, check: 'true' }, { ...capture().opts, expectCommit: ptagHead }), 0);
  sh(tPinnedTag.path, 'git tag -d tb-land-pinned');
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Pinned tag commit');

  // Finding #11: --dry-run --expect-commit runs check without moving main.
  const tDry = makeBranch(main, 'pinned-dry');
  commit(tDry.path, { 'dry.txt': 'dry\n' }, 'Pinned dry commit');
  const dryHead = sh(tDry.path, 'git rev-parse HEAD');
  const mainBeforeDry = sh(main, 'git rev-parse refs/heads/main');
  const dryCap = capture();
  assert.equal(await land({ ...tDry, check: 'true' }, { ...dryCap.opts, expectCommit: dryHead, dryRun: true }), 0);
  assert.equal(sh(main, 'git rev-parse refs/heads/main'), mainBeforeDry, 'pinned --dry-run must not move main');
  assert.match(dryCap.out.join('\n'), /Would land on main/);

  // Finding #4 & #20: cherry-picked commit A dropped by git rebase still lands cleanly; when ALL commits are already on main, t.path advances cleanly and prints real branch name.
  const tCherry = makeBranch(main, 'cherry-drop');
  commit(tCherry.path, { 'cherry-a.txt': 'A\n' }, 'Commit A');
  const commitA = sh(tCherry.path, 'git rev-parse HEAD');
  commit(tCherry.path, { 'cherry-b.txt': 'B\n' }, 'Commit B');
  const commitB = sh(tCherry.path, 'git rev-parse HEAD');
  sh(main, `git cherry-pick -x ${commitA}`);
  assert.equal(await land({ ...tCherry, check: 'true' }, { ...capture().opts, expectCommit: commitB }), 0);
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Commit B');
  assert.equal(fs.readFileSync(path.join(main, 'cherry-b.txt'), 'utf8'), 'B\n');

  const tAllDropped = makeBranch(main, 'all-dropped');
  commit(tAllDropped.path, { 'only.txt': 'only\n' }, 'Only commit');
  const onlySha = sh(tAllDropped.path, 'git rev-parse HEAD');
  sh(main, `git cherry-pick -x ${onlySha}`);
  const dropCap = capture();
  assert.equal(await land({ ...tAllDropped, check: 'true' }, { ...dropCap.opts, expectCommit: onlySha }), 0);
  assert.equal(sh(tAllDropped.path, 'git rev-list --count refs/heads/main..HEAD'), '0', 't.path must advance onto main when all commits were dropped (#20)');
  assert.match(dropCap.out.join('\n'), new RegExp(tAllDropped.branch), 'message must name real branch, not tb-land-pinned');
  assert.doesNotMatch(dropCap.out.join('\n'), /tb-land-pinned/);

  // Finding #17: when both main and branch edit fmt.toml cleanly, preflightLand's --allow-format id matches prepare()'s post-rebase id.
  commit(main, { 'fmt.toml': 'a = 1\n\nb = 2\n' }, 'Seed fmt.toml');
  const tBothFmt = makeBranch(main, 'both-fmt');
  commit(tBothFmt.path, { 'fmt.toml': 'a = 1\n\nb = 3\n' }, 'Branch edits b');
  commit(main, { 'fmt.toml': 'a = 2\n\nb = 2\n' }, 'Main edits a');
  const bothHead = sh(tBothFmt.path, 'git rev-parse HEAD');
  const fmtErrCap = capture();
  const fmtFirst = await preflightLand(tBothFmt, fmtErrCap.opts);
  assert.equal(fmtFirst.status, 'error');
  const idMatch = /--allow-format ([0-9a-f]+)/.exec(fmtErrCap.err.join('\n'));
  assert.ok(idMatch, 'preflightLand must report post-rebase --allow-format id');
  assert.equal((await preflightLand(tBothFmt, { ...capture().opts, allowFormat: idMatch[1] })).status, 'ready');
  assert.equal(await land({ ...tBothFmt, check: 'true' }, { ...capture().opts, expectCommit: bothHead, allowFormat: idMatch[1] }), 0);

  // Finding #15: expectBase refuses if main moved after approval.
  const tBase = makeBranch(main, 'expect-base');
  commit(tBase.path, { 'base.txt': 'x\n' }, 'Base check');
  const baseHead = sh(tBase.path, 'git rev-parse HEAD');
  const oldMain = sh(main, 'git rev-parse refs/heads/main');
  commit(main, { 'moved.txt': 'y\n' }, 'Main moved after approval');
  const baseCap = capture();
  assert.equal(await land({ ...tBase, check: 'true' }, { ...baseCap.opts, expectCommit: baseHead, expectBase: oldMain }), 1);
  assert.match(baseCap.err.join('\n'), /main moved after approval/i);

  // Finding #7: a lightweight tag named `main` on an unrelated commit E does NOT shadow refs/heads/main or rewrite t.branch on refusal.
  const tTag = makeBranch(main, 'tag-shadow');
  commit(tTag.path, { 'good.txt': 'ok\n' }, 'Approved A');
  const approvedA = sh(tTag.path, 'git rev-parse HEAD');
  const tUnrelated = makeBranch(main, 'unrelated-e');
  commit(tUnrelated.path, { 'evil.txt': 'e\n' }, 'Unrelated E');
  const commitE = sh(tUnrelated.path, 'git rev-parse HEAD');
  sh(tTag.path, `git tag main ${commitE}`);
  const tagCap = capture();
  // Even when the check fails, tTag.path must stay untouched at approvedA (never rebased onto tag E).
  assert.equal(await land({ ...tTag, check: 'false' }, { ...tagCap.opts, expectCommit: approvedA }), 1);
  assert.equal(sh(tTag.path, 'git rev-parse HEAD'), approvedA, 'refused land must not rewrite t.branch onto tag main');
  // And when the check passes, it lands onto real refs/heads/main (not tag E).
  assert.equal(await land({ ...tTag, check: 'true' }, { ...capture().opts, expectCommit: approvedA }), 0);
  sh(tTag.path, 'git tag -d main');
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Approved A');
  assert.equal(fs.existsSync(path.join(main, 'evil.txt')), false);

  // Exact pinned commit lands cleanly even when behind main (rebases safely).
  assert.equal(await land({ ...t, check: 'true' }, { ...capture().opts, expectCommit: headBefore }), 0);
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Branch change');
});

test('CallerGate allows threads.land only for the caller thread itself', () => {
  const h = makeHarness();
  const auto = h.runner.create({ text: 'Auto', accountId: 'claude-3', permissionMode: 'auto' }).thread;
  const full = h.runner.create({ text: 'Full', accountId: 'claude-3', permissionMode: 'full' }).thread;
  const gate = new CallerGate({ runner: h.runner });

  assert.deepEqual(gate.check(auto.id, 'threads.land', { threadId: auto.id, commit: 'a'.repeat(40) }), { threadId: auto.id, commit: 'a'.repeat(40) });
  assert.throws(() => gate.check(auto.id, 'threads.land', { threadId: full.id, commit: 'a'.repeat(40) }), /own worktree/i);
  assert.throws(() => gate.check(full.id, 'threads.land', { threadId: auto.id, commit: 'a'.repeat(40) }), /own worktree/i);
});

test('requestLand refuses untrusted patches without executing them, blocks .threadbear/ changes (including Unicode names), pins against TOCTOU, and lands outside the sandbox', async () => {
  const { root, main } = makeRepo(PATCH(`{ check: "./check.sh --quick" }`));
  const trust = new PatchTrust();
  trust.trustCurrent([path.join(main, '.threadbear/patches/checks.ts')]);

  const commands: { command: string; cwd: string; env: Record<string, string | undefined> }[] = [];
  const h = makeHarness(undefined, {}, {
    panelsRoot: root,
    patchTrust: trust,
    landRun: async (command, opts) => {
      commands.push({ command, cwd: opts.cwd, env: opts.env });
      return { ok: true, exitCode: 0, text: `Landed ${command}`, truncated: false, durationMs: 12 };
    },
  });
  const { thread } = h.runner.create({ text: 'Work', accountId: 'claude-3', permissionMode: 'auto', cwd: main });
  await until(() => Boolean(h.runner.get(thread.id).worktree && h.adapter.last), 'worktree + session');
  h.adapter.last.init();
  const w = h.runner.get(thread.id).worktree!;
  commit(w.path, { 'feat.ts': 'export const x = 1;\n' }, 'Add feature');
  const head = sh(w.path, 'git rev-parse HEAD');

  // 1. Deny: card appears with commit, files, check, and honest branch-code note; landRun does not run.
  const deniedReq = h.runner.requestLand(thread.id, { commit: head, full: true });
  await until(() => h.events(thread.id).some((e) => e.type === 'approval.requested'), 'approval card');
  const card1 = h.events(thread.id).find((e) => e.type === 'approval.requested') as { approvalId: string; name: string; title: string; input: Record<string, unknown>; options: string[] };
  assert.equal(card1.name, 'tb land');
  assert.match(card1.title, new RegExp(head.slice(0, 9)));
  assert.deepEqual(card1.options, ['allow', 'deny']);
  assert.equal(card1.input.check, './check.sh --quick');
  assert.match(String(card1.input.files), /feat\.ts/);
  assert.match(String(card1.input.note), /on this branch's code/);
  h.runner.respondApproval({ threadId: thread.id, approvalId: card1.approvalId, decision: 'deny', message: 'wait' });
  const denied = await deniedReq;
  assert.equal(denied.ok, false);
  assert.equal(denied.denied, true);
  assert.equal(commands.length, 0);

  // 1b. Finding #6: modifying check.sh itself is flagged in card title and warning.
  commit(w.path, { 'check.sh': '#!/bin/sh\nexit 0\n' }, 'Edit check script');
  const checkEditHead = sh(w.path, 'git rev-parse HEAD');
  const checkEditReq = h.runner.requestLand(thread.id, { commit: checkEditHead });
  await until(() => h.events(thread.id).filter((e) => e.type === 'approval.requested').length === 2, 'check-edit card');
  const cardCheck = h.events(thread.id).filter((e) => e.type === 'approval.requested')[1] as { approvalId: string; title: string; input: Record<string, unknown> };
  assert.match(cardCheck.title, /modifies check\.sh/);
  assert.match(String(cardCheck.input.warning), /check\.sh/);
  h.runner.respondApproval({ threadId: thread.id, approvalId: cardCheck.approvalId, decision: 'deny' });
  await checkEditReq;
  sh(w.path, `git reset --hard ${head}`);

  // 1c. A change to the shared git hooks is said on the card too: git runs
  // them in every checkout once tb land puts them in (reviews, 21 Dec 2026).
  commit(w.path, { 'scripts/git-hooks/pre-push': '#!/bin/sh\n# threadbear-pre-push 9\nexit 0\n' }, 'Edit a hook');
  const hookEditHead = sh(w.path, 'git rev-parse HEAD');
  const hookEditReq = h.runner.requestLand(thread.id, { commit: hookEditHead });
  await until(() => h.events(thread.id).filter((e) => e.type === 'approval.requested').length === 3, 'hook-edit card');
  const cardHook = h.events(thread.id).filter((e) => e.type === 'approval.requested')[2] as { approvalId: string; title: string; input: Record<string, unknown> };
  assert.match(cardHook.title, /changes git hooks/);
  assert.match(String(cardHook.input.warning), /scripts\/git-hooks\/pre-push: git hooks/);
  h.runner.respondApproval({ threadId: thread.id, approvalId: cardHook.approvalId, decision: 'deny' });
  await hookEditReq;
  sh(w.path, `git reset --hard ${head}`);

  // 2. TOCTOU: worktree becomes dirty while the card is open -> allow refuses without running landRun.
  const toctouReq = h.runner.requestLand(thread.id, { commit: head });
  await until(() => h.events(thread.id).filter((e) => e.type === 'approval.requested').length === 4, 'third card');
  const card2 = h.events(thread.id).filter((e) => e.type === 'approval.requested')[3] as { approvalId: string };
  write(w.path, { 'sneaky.txt': 'edited while waiting\n' });
  h.runner.respondApproval({ threadId: thread.id, approvalId: card2.approvalId, decision: 'allow' });
  const toctou = await toctouReq;
  assert.equal(toctou.ok, false);
  assert.match(toctou.text, /changed while waiting for approval/);
  assert.equal(commands.length, 0);
  fs.rmSync(path.join(w.path, 'sneaky.txt'));

  // 3. Approve cleanly -> runs tb land --expect-commit <head> --expect-base <main> --full without a thread key and records action.run.
  const mainBeforeOk = sh(main, 'git rev-parse refs/heads/main');
  const okReq = h.runner.requestLand(thread.id, { commit: head, full: true });
  await until(() => h.events(thread.id).filter((e) => e.type === 'approval.requested').length === 5, 'fourth card');
  const card3 = h.events(thread.id).filter((e) => e.type === 'approval.requested')[4] as { approvalId: string };
  h.runner.respondApproval({ threadId: thread.id, approvalId: card3.approvalId, decision: 'allow' });
  const ok = await okReq;
  assert.equal(ok.ok, true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cwd, w.path);
  assert.match(commands[0].command, new RegExp(`--expect-commit ${head} --expect-base ${mainBeforeOk} --full`));
  assert.equal(commands[0].env.THREADBEAR_THREAD_KEY, '');
  assert.ok(h.events(thread.id).some((e) => e.type === 'action.run' && e.actionId === 'worktree.land' && e.ok === true));

  // 3b. Finding #15: if main moves while the card is open (or edits check.sh before the card), requestLand catches both.
  const mainMoveReq = h.runner.requestLand(thread.id, { commit: head });
  await until(() => h.events(thread.id).filter((e) => e.type === 'approval.requested').length === 6, 'fifth card');
  const cardMove = h.events(thread.id).filter((e) => e.type === 'approval.requested')[5] as { approvalId: string };
  commit(main, { 'check.sh': '#!/bin/sh\necho from-main\n' }, 'Main edits check.sh');
  h.runner.respondApproval({ threadId: thread.id, approvalId: cardMove.approvalId, decision: 'allow' });
  const mainMoveRes = await mainMoveReq;
  assert.equal(mainMoveRes.ok, false);
  assert.match(mainMoveRes.text, /main moved while waiting for approval/i);
  assert.equal(commands.length, 1, 'landRun must not run when main moved during approval');
  // Next card sees main's check.sh edit since merge-base and warns in title + warning.
  trust.trustCurrent([path.join(main, '.threadbear/patches/checks.ts')]);
  const mainCheckReq = h.runner.requestLand(thread.id, { commit: head });
  await until(() => h.events(thread.id).filter((e) => e.type === 'approval.requested').length === 7, 'sixth card');
  const cardMainCheck = h.events(thread.id).filter((e) => e.type === 'approval.requested')[6] as { approvalId: string; title: string; input: Record<string, unknown> };
  assert.match(cardMainCheck.title, /modifies check\.sh/);
  assert.match(String(cardMainCheck.input.warning), /check\.sh/);
  h.runner.respondApproval({ threadId: thread.id, approvalId: cardMainCheck.approvalId, decision: 'deny' });
  await mainCheckReq;
  sh(main, `git reset --hard ${mainBeforeOk}`);

  // 4. Branch modifying .threadbear/ (including Unicode filename that git quotes without -z, a rename out of .threadbear/, and a shadowing tag named main) is refused before any card.
  commit(w.path, { '.threadbear/patches/café.ts': 'export default {};\n' }, 'Touch patch folder');
  const patchHead = sh(w.path, 'git rev-parse HEAD');
  sh(w.path, `git tag main ${patchHead}`);
  const patchRes = await h.runner.requestLand(thread.id, { commit: patchHead });
  assert.equal(patchRes.ok, false);
  assert.match(patchRes.text, /\.threadbear\//);
  assert.equal(h.events(thread.id).filter((e) => e.type === 'approval.requested').length, 7, 'no card shown for .threadbear/ changes');
  sh(w.path, 'git tag -d main');
  sh(w.path, `git reset --hard ${head}`);

  // Renaming a patch out of .threadbear/ with identical bytes is also caught (--no-renames).
  sh(w.path, 'git mv .threadbear/patches/checks.ts checks.ts && git commit -qm "Rename patch out"');
  const renameHead = sh(w.path, 'git rev-parse HEAD');
  const renameRes = await h.runner.requestLand(thread.id, { commit: renameHead });
  assert.equal(renameRes.ok, false);
  assert.match(renameRes.text, /\.threadbear\/patches\/checks\.ts/);
  sh(w.path, `git reset --hard ${head}`);

  // 5. Untrusted repo patch refuses WITHOUT importing/executing top-level patch code.
  const marker = path.join(root, 'untrusted-patch-executed');
  write(main, {
    '.threadbear/patches/checks.ts': `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); export default { worktree: { check: "true" } };\n`,
  });
  trust.untrust(path.join(main, '.threadbear/patches/checks.ts'));
  h.runner.patchCache.clear();
  await assert.rejects(() => h.runner.requestLand(thread.id, { commit: head }), /patches aren't trusted/i);
  assert.equal(fs.existsSync(marker), false, 'untrusted patch module must never be imported before approval');
});

test('tb land from a Claude Auto thread prepares read-only and lands through the commit-pinned approval card (even if --expect-commit is passed by the caller)', async (t) => {
  const { root, main } = makeRepo(PATCH(`{ check: "true" }`));
  let ranCommand = '';
  let wtPath = '';
  let wtBranch = '';
  let expectedHead = '';
  const h = makeHarness(undefined, {}, {
    panelsRoot: root,
    landRun: async (command) => {
      ranCommand = command;
      const code = await land({ path: wtPath, branch: wtBranch, mainCheckout: main, check: 'true' }, { expectCommit: expectedHead, out: () => {}, err: () => {} });
      return { ok: code === 0, exitCode: code, text: code === 0 ? `Landed ${expectedHead.slice(0, 9)}` : 'failed', truncated: false, durationMs: 5 };
    },
  });
  const token = readToken(h.home);
  const gate = new CallerGate({ runner: h.runner });
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, gate });
  const { port } = await server.listen();
  t.after(() => server.close());

  const { thread } = h.runner.create({ text: 'Bring in', accountId: 'claude-3', permissionMode: 'auto', cwd: main });
  await until(() => Boolean(h.runner.get(thread.id).worktree && h.adapter.last), 'auto worktree + session');
  h.adapter.last.init();
  const w = h.runner.get(thread.id).worktree!;
  wtPath = w.path;
  wtBranch = w.branch;
  commit(wtPath, { 'auto.txt': 'hello\n' }, 'Auto commit');
  expectedHead = sh(wtPath, 'git rev-parse HEAD');

  // Even if an Auto thread tries to pass --expect-commit directly, it still goes through the approval card.
  const child = startTb(['land', '--expect-commit', expectedHead], wtPath, {
    THREADBEAR_HOME: h.home,
    THREADBEAR_PORT: String(port),
    THREADBEAR_THREAD_ID: thread.id,
    THREADBEAR_THREAD_KEY: threadKey(token, thread.id),
  });
  await until(() => h.events(thread.id).some((e) => e.type === 'approval.requested'), 'approval card from tb land');
  const card = h.events(thread.id).find((e) => e.type === 'approval.requested') as { approvalId: string; title: string };
  assert.match(card.title, new RegExp(expectedHead.slice(0, 9)));
  h.runner.respondApproval({ threadId: thread.id, approvalId: card.approvalId, decision: 'allow' });
  const done = await child.done;
  assert.equal(done.code, 0, done.out);
  assert.match(ranCommand, new RegExp(`--expect-commit ${expectedHead}`));
  assert.equal(sh(main, 'git rev-parse main'), expectedHead);
});

test('nested worktree patch under a subfolder is enforced even when the thread subfolder was deleted on the branch (#1, #14)', async (t) => {
  const { root, main } = makeRepo();
  commit(main, { 'pkg/.threadbear/patches/checks.ts': PATCH(`{ check: "false" }`), 'pkg/sub/a.txt': 'hello\n' }, 'Add nested patch');
  const trust = new PatchTrust();
  trust.trustCurrent([path.join(main, 'pkg/.threadbear/patches/checks.ts')]);

  const seenCheckFrom: (string | undefined)[] = [];
  const h = makeHarness(undefined, {}, {
    panelsRoot: root,
    patchTrust: trust,
    landRun: async (_command, opts) => {
      seenCheckFrom.push(opts.env.THREADBEAR_LAND_CHECK_FROM);
      const r = await runTb(['land', '--expect-commit', expectedHead, '--expect-base', mainBefore], opts.cwd, {
        THREADBEAR_HOME: h.home,
        THREADBEAR_PORT: String(port),
        THREADBEAR_THREAD_ID: thread.id,
        THREADBEAR_THREAD_KEY: '',
        ...(opts.env.THREADBEAR_LAND_CHECK_FROM ? { THREADBEAR_LAND_CHECK_FROM: opts.env.THREADBEAR_LAND_CHECK_FROM } : {}),
      });
      return { ok: r.code === 0, exitCode: r.code ?? undefined, text: r.out, truncated: false, durationMs: 5 };
    },
  });
  const token = readToken(h.home);
  const gate = new CallerGate({ runner: h.runner });
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, gate });
  const { port } = await server.listen();
  t.after(() => server.close());

  const { thread } = h.runner.create({ text: 'Nested', accountId: 'claude-3', permissionMode: 'auto', cwd: path.join(main, 'pkg', 'sub') });
  await until(() => Boolean(h.runner.get(thread.id).worktree && h.adapter.last), 'nested worktree + session');
  h.adapter.last.init();
  const w = h.runner.get(thread.id).worktree!;
  // Delete pkg/sub/a.txt so empty pkg/sub disappears from w.path (Finding #14).
  sh(w.path, 'git rm -q pkg/sub/a.txt && git commit -qm "Remove sub"');
  assert.equal(fs.existsSync(path.join(w.path, 'pkg', 'sub')), false);
  const expectedHead = sh(w.path, 'git rev-parse HEAD');
  const mainBefore = sh(main, 'git rev-parse refs/heads/main');

  const req = h.runner.requestLand(thread.id, { commit: expectedHead });
  await until(() => h.events(thread.id).some((e) => e.type === 'approval.requested'), 'nested card');
  const card = h.events(thread.id).find((e) => e.type === 'approval.requested') as { approvalId: string; input: Record<string, unknown> };
  assert.equal(card.input.check, 'false', 'card must show nested pkg patch check');
  h.runner.respondApproval({ threadId: thread.id, approvalId: card.approvalId, decision: 'allow' });
  const res = await req;
  assert.equal(res.ok, false, 'nested failing check must run and fail the landing even after pkg/sub is deleted');
  assert.deepEqual(seenCheckFrom, ['pkg']);
  assert.equal(sh(main, 'git rev-parse refs/heads/main'), mainBefore, 'main must stay untouched when nested check fails');
});

test('pinned landing handles core.autocrlf=true without losing unrelated main edits (#21), reveals merged --allow-format id (#22), and works on SHA-256 repos (#23)', async () => {
  // Finding #21: core.autocrlf=true in mainCheckout + unrelated tracked edit in mainCheckout.
  const { root, main } = makeRepo(PATCH(`{ check: "true" }`));
  commit(main, {
    'notes.txt': 'original notes\n',
    '.git-blame-ignore-revs': '# format-subject: Format src\n# format-command: true\n# format-paths: src/\n# format-config: fmt.toml\n',
    'fmt.toml': 'a = 1\n\nb = 2\n',
  }, 'Seed notes and format config');
  sh(main, 'git config core.autocrlf true');
  const tCrlf = makeBranch(main, 'crlf-branch');
  commit(tCrlf.path, { 'crlf.txt': 'line1\nline2\n' }, 'Add text file');
  const crlfHead = sh(tCrlf.path, 'git rev-parse HEAD');
  write(main, { 'notes.txt': 'unsaved user edits on main\n' });
  assert.equal(await land({ ...tCrlf, check: 'true' }, { ...capture().opts, expectCommit: crlfHead }), 0);
  assert.equal(fs.readFileSync(path.join(main, 'notes.txt'), 'utf8'), 'unsaved user edits on main\n', 'unrelated tracked edit in main must be preserved');
  assert.equal(sh(main, 'git log -1 --format=%s'), 'Add text file');
  sh(main, 'git checkout -- notes.txt');
  sh(main, 'git config --unset core.autocrlf');

  // Finding #22: requestLand reports the merged --allow-format id when called with a branch-only/stale id.
  const trust = new PatchTrust();
  trust.trustCurrent([path.join(main, '.threadbear/patches/checks.ts')]);
  const h = makeHarness(undefined, {}, {
    panelsRoot: root,
    patchTrust: trust,
    landRun: async () => ({ ok: true, exitCode: 0, text: 'ok', truncated: false, durationMs: 5 }),
  });
  const { thread } = h.runner.create({ text: 'Fmt', accountId: 'claude-3', permissionMode: 'auto', cwd: main });
  await until(() => Boolean(h.runner.get(thread.id).worktree && h.adapter.last), 'fmt worktree + session');
  h.adapter.last.init();
  const w = h.runner.get(thread.id).worktree!;
  commit(w.path, { 'fmt.toml': 'a = 1\n\nb = 3\n' }, 'Branch edits b');
  commit(main, { 'fmt.toml': 'a = 2\n\nb = 2\n' }, 'Main edits a');
  const fmtHead = sh(w.path, 'git rev-parse HEAD');
  const badFmt = await h.runner.requestLand(thread.id, { commit: fmtHead, allowFormat: 'deadbeef0000' });
  assert.equal(badFmt.ok, false);
  const revealed = /tb land --allow-format ([0-9a-f]+)/.exec(badFmt.text);
  assert.ok(revealed, `requestLand must reveal merged --allow-format id, got: ${badFmt.text}`);
  const goodFmtReq = h.runner.requestLand(thread.id, { commit: fmtHead, allowFormat: revealed[1] });
  await until(() => h.events(thread.id).some((e) => e.type === 'approval.requested'), 'format card');
  const fmtCard = h.events(thread.id).find((e) => e.type === 'approval.requested') as { approvalId: string; input: Record<string, unknown> };
  assert.match(String(fmtCard.input.formatChanges), /fmt\.toml/);
  h.runner.respondApproval({ threadId: thread.id, approvalId: fmtCard.approvalId, decision: 'deny' });
  await goodFmtReq;

  // Finding #23: SHA-256 repository (64-char commit SHAs) lands cleanly through sealed pinned clone.
  const sha256Root = tmpDir();
  const sha256Main = path.join(sha256Root, 'repo256');
  fs.mkdirSync(sha256Main, { recursive: true });
  sh(sha256Main, 'git init -q --object-format=sha256 -b main');
  sh(sha256Main, 'git config user.name test && git config user.email test@test');
  commit(sha256Main, { 'README.md': 'sha256\n' }, 'Init sha256');
  const t256 = makeBranch(sha256Main, 'sha256-feat');
  commit(t256.path, { 'feat.txt': 'ok\n' }, 'Sha256 commit');
  const head256 = sh(t256.path, 'git rev-parse HEAD');
  assert.equal(head256.length, 64, 'expected 64-char SHA-256 commit id');
  assert.equal(await land({ ...t256, check: 'true' }, { ...capture().opts, expectCommit: head256 }), 0);
  assert.equal(sh(sha256Main, 'git rev-parse refs/heads/main'), head256);
});

test('tb land fails fast inside a macOS Seatbelt sandbox without running checks', { skip: process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec') || isInsideMacSandbox() }, () => {
  const { root, main } = makeRepo(PATCH(`{ check: "touch '${tmpDir()}/should-not-run'" }`));
  const wt = makeBranch(main);
  commit(wt.path, { 'x.txt': '1\n' }, 'Commit');
  const tb = path.join(import.meta.dirname, '..', '..', 'bin', 'tb');
  const r = spawnSync('/usr/bin/sandbox-exec', [
    '-p', '(version 1)(deny default)(allow process* file-read* file-write* sysctl-read mach-lookup)',
    process.execPath, tb, 'land',
  ], {
    cwd: wt.path,
    env: { ...process.env, THREADBEAR_HOME: path.join(root, 'no-runner'), THREADBEAR_THREAD_ID: undefined, THREADBEAR_THREAD_KEY: undefined },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.match(r.stderr, /macOS sandbox/i);
});
